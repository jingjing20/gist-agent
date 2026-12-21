import { AsyncLocalStorage } from 'node:async_hooks';
import { langfuseConfig, type LangfuseConfig } from '@gist/config';
import { LangfuseSpanProcessor } from '@langfuse/otel';
import {
    getActiveTraceId,
    propagateAttributes,
    startActiveObservation,
    startObservation,
    type LangfuseAgent,
    type LangfuseChain,
    type LangfuseGeneration,
    type LangfuseGenerationAttributes,
    type LangfuseTool,
    type PropagateAttributesParams,
} from '@langfuse/tracing';
import { NodeSDK } from '@opentelemetry/sdk-node';

const MAX_PROPAGATED_VALUE_LENGTH = 200;
const MAX_ENVIRONMENT_LENGTH = 40;

export interface LangfuseTraceContext {
    userId?: string;
    sessionId?: string;
    tags?: string[];
    metadata?: Record<string, unknown>;
}

interface LangfuseRuntime {
    sdk: NodeSDK;
    processor: LangfuseSpanProcessor;
    includeUsage: boolean;
}

const contextStorage = new AsyncLocalStorage<LangfuseTraceContext>();
let runtime: LangfuseRuntime | null = null;

export function runWithLangfuseContext<T>(patch: LangfuseTraceContext, fn: () => T): T {
    const current = contextStorage.getStore();
    return contextStorage.run(mergeContext(current, patch), fn);
}

export function getLangfuseContext(): LangfuseTraceContext {
    return contextStorage.getStore() ?? {};
}

export function isLangfuseEnabled(): boolean {
    return runtime !== null;
}

export function shouldIncludeLangfuseStreamUsage(): boolean {
    return runtime !== null && runtime.includeUsage;
}

export function getCurrentLangfuseTraceId(): string | undefined {
    return getActiveTraceId();
}

export function initLangfuse(options: { serviceName?: string; config?: LangfuseConfig } = {}): boolean {
    if (runtime) {
        return true;
    }
    const config = options.config ?? langfuseConfig();
    if (!config.enabled || process.env.NODE_ENV === 'test') {
        return false;
    }
    if (!config.publicKey || !config.secretKey) {
        console.warn('[Langfuse] LANGFUSE_ENABLED=true but LANGFUSE_PUBLIC_KEY or LANGFUSE_SECRET_KEY is missing; tracing remains disabled');
        return false;
    }

    const environment = sanitizeEnvironment(config.environment);
    const serviceName = options.serviceName?.trim() || 'gist-agent';
    const processor = new LangfuseSpanProcessor({
        publicKey: config.publicKey,
        secretKey: config.secretKey,
        baseUrl: config.baseUrl,
        environment,
    });
    const sdk = new NodeSDK({
        serviceName,
        autoDetectResources: false,
        spanProcessors: [processor],
    });
    sdk.start();

    runtime = {
        sdk,
        processor,
        includeUsage: config.includeUsage,
    };
    console.log(`[Langfuse] Tracing initialized (service=${serviceName}, baseUrl=${config.baseUrl}, env=${environment})`);
    return true;
}

export async function flushLangfuse(): Promise<void> {
    if (!runtime) return;
    await runtime.processor.forceFlush();
}

export async function shutdownLangfuse(): Promise<void> {
    if (!runtime) return;
    const active = runtime;
    runtime = null;
    try {
        await active.processor.forceFlush();
    } finally {
        await active.sdk.shutdown();
    }
}

export interface ObserveScopeOptions {
    userId?: string;
    sessionId?: string;
    tags?: string[];
    metadata?: Record<string, unknown>;
    input?: unknown;
}

export function observeLangfuseAgent<T>(
    name: string,
    options: ObserveScopeOptions,
    fn: (span: LangfuseAgent) => Promise<T>
): Promise<T> {
    return runInPropagatedScope(name, options, () =>
        startActiveObservation(
            name,
            async (span) => {
                span.update({
                    ...(options.input !== undefined ? { input: options.input } : {}),
                    ...(options.metadata ? { metadata: options.metadata } : {}),
                });
                try {
                    return await fn(span);
                } catch (error) {
                    span.update({
                        level: 'ERROR',
                        statusMessage: error instanceof Error ? error.message : String(error),
                    });
                    throw error;
                }
            },
            { asType: 'agent' }
        )
    );
}

export function observeLangfuseChain<T>(
    name: string,
    options: ObserveScopeOptions,
    fn: (span: LangfuseChain) => Promise<T>
): Promise<T> {
    return runInPropagatedScope(name, options, () =>
        startActiveObservation(
            name,
            async (span) => {
                span.update({
                    ...(options.input !== undefined ? { input: options.input } : {}),
                    ...(options.metadata ? { metadata: options.metadata } : {}),
                });
                try {
                    const result = await fn(span);
                    span.update({ output: result });
                    return result;
                } catch (error) {
                    span.update({
                        level: 'ERROR',
                        statusMessage: error instanceof Error ? error.message : String(error),
                    });
                    throw error;
                }
            },
            { asType: 'chain' }
        )
    );
}

export function observeLangfuseTool<T>(
    name: string,
    options: { input?: unknown; metadata?: Record<string, unknown> },
    fn: (span: LangfuseTool) => Promise<T>
): Promise<T> {
    return startActiveObservation(
        name,
        async (span) => {
            span.update({
                ...(options.input !== undefined ? { input: options.input } : {}),
                ...(options.metadata ? { metadata: options.metadata } : {}),
            });
            try {
                return await fn(span);
            } catch (error) {
                span.update({
                    level: 'ERROR',
                    statusMessage: error instanceof Error ? error.message : String(error),
                });
                throw error;
            }
        },
        { asType: 'tool' }
    );
}

export function startLangfuseGeneration(
    name: string,
    attributes: LangfuseGenerationAttributes
): LangfuseGeneration {
    return startObservation(name, attributes, { asType: 'generation' });
}

export function runActiveLangfuseGeneration<T>(
    name: string,
    fn: (generation: LangfuseGeneration) => Promise<T>
): Promise<T> {
    return startActiveObservation(name, fn, { asType: 'generation' });
}

function runInPropagatedScope<T>(name: string, options: ObserveScopeOptions, fn: () => T): T {
    const merged = mergeContext(getLangfuseContext(), {
        userId: options.userId,
        sessionId: options.sessionId,
        tags: options.tags,
        metadata: options.metadata,
    });
    const params = buildPropagateParams(name, merged);
    return runWithLangfuseContext(merged, () => (Object.keys(params).length ? propagateAttributes(params, fn) : fn()));
}

function buildPropagateParams(traceName: string, ctx: LangfuseTraceContext): PropagateAttributesParams {
    const params: PropagateAttributesParams = {
        traceName: truncate(traceName, MAX_PROPAGATED_VALUE_LENGTH),
    };
    if (ctx.userId) {
        params.userId = truncate(ctx.userId, MAX_PROPAGATED_VALUE_LENGTH);
    }
    if (ctx.sessionId) {
        params.sessionId = truncate(ctx.sessionId, MAX_PROPAGATED_VALUE_LENGTH);
    }
    if (ctx.tags?.length) {
        params.tags = ctx.tags;
    }
    if (ctx.metadata) {
        const sanitized = sanitizePropagatedMetadata(ctx.metadata);
        if (Object.keys(sanitized).length > 0) {
            params.metadata = sanitized;
        }
    }
    return params;
}

function mergeContext(current: LangfuseTraceContext | undefined, patch: LangfuseTraceContext): LangfuseTraceContext {
    return {
        userId: patch.userId ?? current?.userId,
        sessionId: patch.sessionId ?? current?.sessionId,
        tags: mergeTags(current?.tags, patch.tags),
        metadata:
            current?.metadata || patch.metadata
                ? { ...(current?.metadata ?? {}), ...(patch.metadata ?? {}) }
                : undefined,
    };
}

function mergeTags(a?: string[], b?: string[]): string[] {
    const set = new Set<string>();
    for (const tag of a ?? []) {
        if (tag) set.add(tag);
    }
    for (const tag of b ?? []) {
        if (tag) set.add(tag);
    }
    return [...set];
}

function sanitizePropagatedMetadata(raw: Record<string, unknown>): Record<string, string | number | boolean> {
    const result: Record<string, string | number | boolean> = {};
    for (const [key, value] of Object.entries(raw)) {
        if (value === undefined || value === null) continue;
        if (typeof value === 'boolean' || typeof value === 'number') {
            result[key] = value;
            continue;
        }
        const text = typeof value === 'string' ? value : JSON.stringify(value);
        if (!text) continue;
        result[key] = truncate(text, MAX_PROPAGATED_VALUE_LENGTH - 2);
    }
    return result;
}

function sanitizeEnvironment(raw: string): string {
    const cleaned = raw
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/g, '-')
        .slice(0, MAX_ENVIRONMENT_LENGTH);
    if (!cleaned || cleaned.startsWith('langfuse')) {
        return 'development';
    }
    return cleaned;
}

function truncate(value: string, maxLength: number): string {
    return value.length <= maxLength ? value : value.slice(0, maxLength);
}
