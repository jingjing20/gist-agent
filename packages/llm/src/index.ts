import { loadWorkspaceEnv } from '@gist/config';
import OpenAI from 'openai';
import { wrapOpenAI } from 'langsmith/wrappers';
import { wrapOpenAI as wrapAgentScopeOpenAI } from '@agent-scope/sdk';
import {
    runActiveLangfuseGeneration,
    shouldIncludeLangfuseStreamUsage,
    startLangfuseGeneration,
} from './langfuse';

export interface LlmTraceOptions {
    name?: string;
    metadata?: Record<string, unknown>;
}

interface RawUsage {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_cache_hit_tokens?: number;
    prompt_tokens_details?: {
        cached_tokens?: number;
    };
}

export class LlmClient {
    private readonly client: OpenAI;
    private readonly baseURL: string;
    private readonly model: string;
    private readonly supportsThinkingControl: boolean;

    constructor() {
        loadWorkspaceEnv();
        this.baseURL = process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1';
        this.client = wrapAgentScopeOpenAI(
            wrapOpenAI(
                new OpenAI({
                    apiKey: process.env.OPENAI_API_KEY,
                    baseURL: this.baseURL,
                })
            )
        );
        this.model = process.env.OPENAI_MODEL || 'gpt-4o';
        const thinkingControl = process.env.LLM_THINKING_CONTROL || 'auto';
        this.supportsThinkingControl =
            thinkingControl === 'deepseek' ||
            (thinkingControl !== 'none' && (this.baseURL.includes('deepseek.com') || this.model.toLowerCase().includes('deepseek')));
    }

    async chat(systemPrompt: string, userPrompt: string, temperature = 0, trace?: LlmTraceOptions): Promise<string> {
        const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userPrompt },
        ];

        return runActiveLangfuseGeneration(trace?.name ?? 'llm-chat', async (generation) => {
            generation.update({
                model: this.model,
                modelParameters: { temperature },
                input: messages,
                metadata: {
                    baseUrl: this.baseURL,
                    ...(trace?.metadata ?? {}),
                },
            });

            try {
                const response = await this.client.chat.completions.create({
                    model: this.model,
                    temperature,
                    messages,
                });
                const content = response.choices[0]?.message?.content?.trim();
                if (!content) throw new Error('LLM returned empty response');

                const usageDetails = buildUsageDetails(response.usage as RawUsage | undefined);
                generation.update({
                    model: response.model || this.model,
                    output: { role: 'assistant', content },
                    ...(usageDetails ? { usageDetails } : {}),
                });
                return content;
            } catch (error) {
                generation.update({
                    level: 'ERROR',
                    statusMessage: error instanceof Error ? error.message : String(error),
                });
                throw error;
            }
        });
    }

    isReasoningActive(requested: boolean): boolean {
        return requested && this.supportsThinkingControl;
    }

    async streamWithTools(
        messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[],
        tools: OpenAI.Chat.Completions.ChatCompletionTool[],
        options: {
            signal?: AbortSignal;
            reasoningEnabled?: boolean;
            traceName?: string;
            traceMetadata?: Record<string, unknown>;
        } = {}
    ): Promise<AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>> {
        const reasoningEnabled = options.reasoningEnabled === true;
        const reasoningEffort = process.env.LLM_REASONING_EFFORT;
        const includeUsage = shouldIncludeLangfuseStreamUsage();
        const payload = createStreamRequest({
            model: this.model,
            messages,
            tools,
            reasoningEnabled,
            supportsThinkingControl: this.supportsThinkingControl,
            reasoningEffort,
            includeUsage,
        });

        const generation = startLangfuseGeneration(options.traceName ?? 'llm-stream-with-tools', {
            model: this.model,
            modelParameters: {
                stream: 'true',
                reasoningEnabled: String(reasoningEnabled),
                ...(reasoningEnabled && reasoningEffort ? { reasoningEffort } : {}),
                toolCount: tools.length,
            },
            input: messages,
            metadata: {
                baseUrl: this.baseURL,
                ...(options.traceMetadata ?? {}),
            },
        });

        let rawStream: AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>;
        try {
            rawStream = (await this.client.chat.completions.create(
                payload as unknown as OpenAI.Chat.Completions.ChatCompletionCreateParamsStreaming,
                options.signal ? { signal: options.signal } : undefined
            )) as unknown as AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>;
        } catch (error) {
            generation.update({
                level: 'ERROR',
                statusMessage: error instanceof Error ? error.message : String(error),
            });
            generation.end();
            throw error;
        }

        return wrapTracedStream(rawStream, generation, this.model, options.signal);
    }
}

export function createStreamRequest(input: {
    model: string;
    messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[];
    tools: OpenAI.Chat.Completions.ChatCompletionTool[];
    reasoningEnabled: boolean;
    supportsThinkingControl: boolean;
    reasoningEffort?: string;
    includeUsage?: boolean;
}): Record<string, unknown> {
    const payload: Record<string, unknown> = {
        model: input.model,
        messages: input.messages,
        tools: input.tools,
        stream: true,
    };
    if (input.includeUsage) {
        payload.stream_options = { include_usage: true };
    }
    if (input.supportsThinkingControl) {
        payload.thinking = { type: input.reasoningEnabled ? 'enabled' : 'disabled' };
        if (input.reasoningEnabled && input.reasoningEffort) {
            payload.reasoning_effort = input.reasoningEffort;
        }
    }
    return payload;
}

async function* wrapTracedStream(
    stream: AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk>,
    generation: ReturnType<typeof startLangfuseGeneration>,
    fallbackModel: string,
    signal?: AbortSignal
): AsyncIterable<OpenAI.Chat.Completions.ChatCompletionChunk> {
    let resolvedModel = fallbackModel;
    let completionStartTime: Date | undefined;
    let content = '';
    let reasoning = '';
    let usage: RawUsage | undefined;
    const toolCalls = new Map<number, { id: string; type: 'function'; function: { name: string; arguments: string } }>();
    let failed: unknown = null;

    try {
        for await (const chunk of stream) {
            if (chunk.model) {
                resolvedModel = chunk.model;
            }
            if (chunk.usage) {
                usage = chunk.usage as RawUsage;
            }
            const delta = chunk.choices[0]?.delta as
                | (OpenAI.Chat.Completions.ChatCompletionChunk.Choice.Delta & { reasoning_content?: string })
                | undefined;
            if (delta) {
                if (!completionStartTime && (delta.content || delta.reasoning_content || delta.tool_calls?.length)) {
                    completionStartTime = new Date();
                }
                if (delta.content) content += delta.content;
                if (delta.reasoning_content) reasoning += delta.reasoning_content;
                for (const part of delta.tool_calls ?? []) {
                    const existing = toolCalls.get(part.index) ?? {
                        id: '',
                        type: 'function' as const,
                        function: { name: '', arguments: '' },
                    };
                    if (part.id) existing.id = part.id;
                    if (part.function?.name) existing.function.name += part.function.name;
                    if (part.function?.arguments) existing.function.arguments += part.function.arguments;
                    toolCalls.set(part.index, existing);
                }
            }
            yield chunk;
        }
    } catch (error) {
        failed = error;
        throw error;
    } finally {
        const outputMessage: Record<string, unknown> = {
            role: 'assistant',
            content,
            ...(reasoning ? { reasoning_content: reasoning } : {}),
            ...(toolCalls.size > 0
                ? { tool_calls: [...toolCalls.entries()].sort((a, b) => a[0] - b[0]).map(([, call]) => call) }
                : {}),
        };
        const usageDetails = buildUsageDetails(usage);
        generation.update({
            model: resolvedModel,
            ...(completionStartTime ? { completionStartTime } : {}),
            output: outputMessage,
            ...(usageDetails ? { usageDetails } : {}),
            ...(failed
                ? {
                      level: 'ERROR',
                      statusMessage: failed instanceof Error ? failed.message : String(failed),
                  }
                : signal?.aborted
                  ? {
                        level: 'WARNING',
                        statusMessage: 'Stream aborted before completion',
                    }
                  : {}),
        });
        generation.end();
    }
}

function buildUsageDetails(usage?: RawUsage): Record<string, number> | undefined {
    if (!usage) return undefined;
    const details: Record<string, number> = {};
    if (typeof usage.prompt_tokens === 'number' && Number.isFinite(usage.prompt_tokens)) {
        details.input = usage.prompt_tokens;
    }
    if (typeof usage.completion_tokens === 'number' && Number.isFinite(usage.completion_tokens)) {
        details.output = usage.completion_tokens;
    }
    if (typeof usage.total_tokens === 'number' && Number.isFinite(usage.total_tokens)) {
        details.total = usage.total_tokens;
    } else if (details.input !== undefined && details.output !== undefined) {
        details.total = details.input + details.output;
    }
    const cached = usage.prompt_tokens_details?.cached_tokens ?? usage.prompt_cache_hit_tokens;
    if (typeof cached === 'number' && Number.isFinite(cached) && cached > 0) {
        details.input_cached_tokens = cached;
    }
    return Object.keys(details).length > 0 ? details : undefined;
}

export type { OpenAI };

export * from './langfuse';
export * from './prompts';
