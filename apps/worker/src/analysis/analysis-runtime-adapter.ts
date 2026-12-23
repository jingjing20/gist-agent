import { Injectable, Logger } from '@nestjs/common';
import type OpenAI from 'openai';
import { ANALYSIS_RUNTIME_VERSIONS, type AnalysisOutcome, type AnalysisRunSnapshot } from '@gist/contracts';
import { MemoryRepository } from '@gist/database';
import { PROMPT_METADATA } from '@gist/llm';
import { ArtifactRepository } from '../chat/artifact.repository';
import { GenerationExecutionError } from '../chat/generation-errors';
import type { GenerationExecutionMetrics, GenerationIdentity } from '../chat/generation.service';
import { resolveModelCapability } from '../chat/model-capabilities';
import type { SSEEmitter, SSEEvent, ToolContext } from '../chat/tools/base-tool';
import { GenerateChartTool } from '../chat/tools/generate-chart.tool';
import { SqlQueryTool } from '../chat/tools/sql-query.tool';
import { DatabaseService } from '../database/database.service';
import { SchemaService } from '../database/schema.service';
import { LlmService } from '../llm/llm.service';
import { AnalysisAgent } from './analysis-agent';
import { buildAnalysisContext } from './analysis-context-builder';
import { AnalysisStateRepository } from './analysis-state.repository';
import type { AnalysisSession } from './analysis-tools';
import { createAnalysisToolset } from './analysis-toolset';
import { reduceBlockEvent, shouldEmitBlockEvent } from './event-block-reducer';
import { buildFollowUpContext, generateSuggestions, type SuggestionDiagnostic } from './follow-up-suggestions';
import { prepareConversationMemory } from './prepare-conversation-memory';

@Injectable()
export class AnalysisRuntimeAdapter {
    private readonly logger = new Logger(AnalysisRuntimeAdapter.name);

    constructor(
        private readonly schema: SchemaService,
        private readonly llm: LlmService,
        private readonly sql: SqlQueryTool,
        private readonly chart: GenerateChartTool,
        private readonly artifacts: ArtifactRepository,
        private readonly db: DatabaseService
    ) {}

    async run(input: {
        generation: GenerationIdentity;
        message: string;
        signal: AbortSignal;
        emitter: SSEEmitter;
        blocks: SSEEvent[];
        turnMessages: OpenAI.Chat.Completions.ChatCompletionMessageParam[];
        metrics: GenerationExecutionMetrics;
        assertWritable(): Promise<void>;
        checkpoint(): Promise<void>;
        onFirstDelta(): Promise<void>;
    }): Promise<void> {
        const { generation: g, signal } = input;
        if (!g.writerToken) throw new GenerationExecutionError('WRITER_OWNERSHIP_LOST', '新核心缺少任务写入凭证');

        const assertAccess = async () => {
            if (signal.aborted) throw signal.reason ?? new GenerationExecutionError('CANCELLED', '已取消');
            await input.assertWritable();
            try {
                await this.schema.assertDatasourceAccess(g.datasourceId, g.userId);
            } catch (error) {
                if (error instanceof Error && error.message.startsWith('DATASOURCE_ACCESS_CHANGED:')) {
                    throw new GenerationExecutionError('DATASOURCE_ACCESS_CHANGED', '当前数据源不可访问');
                }
                throw error;
            }
        };

        const emit = (event: SSEEvent) => {
            if (!shouldEmitBlockEvent(event)) return;
            if (signal.aborted) throw signal.reason ?? new GenerationExecutionError('CANCELLED', '已取消');
            input.emitter.send(event);
            reduceBlockEvent(input.blocks, event);
        };

        await assertAccess();
        const catalog = await this.schema.getSchemaCatalogSummary(g.datasourceId, g.userId);
        const memoriesRepository = new MemoryRepository(this.db);
        const states = new AnalysisStateRepository(this.db);

        const memoryNotice = await prepareConversationMemory(memoriesRepository, {
            userId: g.userId,
            datasourceId: catalog.datasourceId,
            generationId: g.id,
            writerToken: g.writerToken,
            requestMessageId: g.requestMessageId,
            message: input.message,
        });
        if (memoryNotice) {
            emit({ type: 'memory_notice', memoryNotice });
            await input.checkpoint();
        }

        const draft = await states.begin(g, catalog.datasourceId, input.message, await memoriesRepository.snapshot(g.userId, catalog.datasourceId));
        const session: AnalysisSession = { ...draft, observed: new Map(), loadedSchema: new Map() };
        const history = await states.history(g, catalog.datasourceId);
        const evidenceIndex = await this.artifacts.listAnalysisEvidence(g.userId, g.conversationId, catalog.datasourceId);
        const anchor = new Date(g.contextUpperBound).toISOString();

        const snapshot = (): AnalysisRunSnapshot => ({
            taskId: session.state.taskId,
            datasourceId: catalog.datasourceId,
            stateRevision: session.state.revision,
            requestMessageId: g.requestMessageId,
            question: input.message,
            timeAnchor: anchor,
            memoryRefs: session.state.memoryRefs,
            schemaTables: [...session.loadedSchema.keys()].sort(),
        });
        const selectedMemories = () => session.memories.filter((d) => session.state.memoryRefs.some((r) => r.id === d.id && r.version === d.version));

        const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = [
            { role: 'system', content: '' },
            { role: 'user', content: input.message },
        ];
        const reports: unknown[] = [];
        const context: ToolContext = {
            emitter: { send: emit },
            signal,
            assertWritable: input.assertWritable,
            userId: g.userId,
            datasourceId: catalog.datasourceId,
            generationId: g.id,
            conversationId: g.conversationId,
            schemaContextVersion: g.schemaContextVersion,
            writerToken: g.writerToken,
            analysisContext: { state: session.state, memories: selectedMemories() },
        };

        const tools = createAnalysisToolset({
            datasourceId: catalog.datasourceId,
            generation: g,
            session,
            schema: this.schema,
            sql: this.sql,
            chart: this.chart,
            artifacts: this.artifacts,
            states,
            memoriesRepository,
            selectedMemories,
            assertAccess,
            emit,
        });

        const outcome = await new AnalysisAgent().run({
            messages,
            turnMessages: input.turnMessages,
            tools,
            context,
            metrics: input.metrics,
            capability: resolveModelCapability(),
            stream: (turnHistory, toolDefs) => this.llm.streamWithTools(turnHistory, toolDefs, { signal, reasoningEnabled: this.llm.isReasoningActive(g.reasoningEnabled) }),
            onEvent: emit,
            checkpoint: input.checkpoint,
            onFirstDelta: input.onFirstDelta,
            prepareContext: async (turn, toolDefs, budget) => {
                await assertAccess();
                return buildAnalysisContext({
                    turn,
                    tools: toolDefs,
                    budget,
                    snapshot: snapshot(),
                    selectedMemories: selectedMemories(),
                    session,
                    catalog,
                    history,
                    evidenceIndex,
                    memoryNotice,
                    generationId: g.id,
                    schemaContextVersion: g.schemaContextVersion,
                    timeAnchor: anchor,
                });
            },
            onContext: async (report) => {
                reports.push(report);
                await states.report(g, report);
            },
        });

        await assertAccess();
        const finalState = {
            ...session.state,
            revision: session.state.revision + 1,
            status: outcome.status,
            openQuestions: outcome.missingItems.length ? outcome.missingItems : session.state.openQuestions,
        };
        await states.save(g, session.state.revision, finalState);
        session.state = finalState;

        // Keep state and memory actions for history, without replaying streamed
        // prose or moving already-delivered tables/charts into a second report.
        emit({
            type: 'text',
            content: '',
            analysis: {
                version: ANALYSIS_RUNTIME_VERSIONS.promptPolicy,
                snapshot: snapshot(),
                state: session.state,
                memories: selectedMemories(),
                outcome: { ...outcome, blocks: [] },
                contextReports: reports,
                evidenceContexts: [...session.observed.values()].map((a) => ({ artifactId: a.id, queriedAt: a.createdAt, context: a.analysisContext })),
            },
        });
        await input.checkpoint();

        if (outcome.status === 'complete' || outcome.status === 'partial') {
            await this.emitFollowUpSuggestions({ generation: g, message: input.message, signal, blocks: input.blocks, metrics: input.metrics, session, outcome, assertWritable: input.assertWritable, checkpoint: input.checkpoint, emit });
        }
    }

    private async emitFollowUpSuggestions(input: {
        generation: GenerationIdentity;
        message: string;
        signal: AbortSignal;
        blocks: SSEEvent[];
        metrics: GenerationExecutionMetrics;
        session: AnalysisSession;
        outcome: Pick<AnalysisOutcome, 'status' | 'reason' | 'missingItems'>;
        assertWritable(): Promise<void>;
        checkpoint(): Promise<void>;
        emit(event: SSEEvent): void;
    }): Promise<void> {
        const { generation: g, signal, session } = input;
        const startedAt = Date.now();
        let diagnostic: SuggestionDiagnostic | undefined;
        let failure: string | undefined;
        try {
            const details = [];
            for (const table of [...session.loadedSchema.keys()].slice(0, 6)) {
                if (signal.aborted) throw signal.reason ?? new Error('推荐生成已取消');
                const detail = await this.schema.getSchemaDetail(g.datasourceId, g.userId, table);
                if (detail) details.push(detail);
            }
            const items = await generateSuggestions({
                llm: this.llm,
                question: input.message,
                context: buildFollowUpContext({ state: session.state, outcome: input.outcome, schema: details, blocks: input.blocks }),
                signal,
                metrics: input.metrics,
                onDiagnostic: (result) => {
                    diagnostic = result;
                },
            });
            if (items.length && !signal.aborted) {
                await input.assertWritable();
                input.emit({ type: 'suggestions', version: 1, items, prompt: PROMPT_METADATA.followUp });
                await input.checkpoint();
            }
        } catch (error) {
            failure = signal.aborted ? 'cancelled' : error instanceof Error ? error.message.slice(0, 300) : 'unknown error';
            this.logger.warn(`Recommendations skipped for generation ${g.id}: ${failure}`);
        } finally {
            try {
                await this.db.execute(`INSERT INTO generation_trace_span(generation_id,name,status,duration_ms,metadata) VALUES (?,?,?,?,?::jsonb)`, [
                    g.id,
                    'follow_up_suggestions',
                    failure ? 'error' : 'ok',
                    Math.max(0, Date.now() - startedAt),
                    JSON.stringify({ ...diagnostic, ...(failure ? { status: 'error', error: failure } : {}), prompt: PROMPT_METADATA.followUp }),
                ]);
            } catch {
                this.logger.warn(`Could not persist recommendation diagnostic for generation ${g.id}`);
            }
        }
    }
}
