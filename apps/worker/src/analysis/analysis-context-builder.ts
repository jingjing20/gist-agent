import type OpenAI from 'openai';
import { ANALYSIS_RUNTIME_VERSIONS, type AnalysisRunSnapshot, type DatasourceMemory, type SchemaCatalogSummaryV1 } from '@gist/contracts';
import { ANALYSIS_PROMPT_METADATA, buildAnalysisData, buildAnalysisPrompt } from './analysis-prompt';
import { evidenceMismatch } from './analysis-state';
import type { AnalysisSession } from './analysis-tools';
import { assembleContext, type ContextCandidate } from './context-assembler';

export interface AnalysisHistoryTurn {
    id?: unknown;
    question?: unknown;
    answer?: unknown;
}

export interface BuildAnalysisContextInput {
    turn: OpenAI.Chat.Completions.ChatCompletionMessageParam[];
    tools: OpenAI.Chat.Completions.ChatCompletionTool[];
    budget: number;
    snapshot: AnalysisRunSnapshot;
    selectedMemories: DatasourceMemory[];
    session: AnalysisSession;
    catalog: SchemaCatalogSummaryV1;
    history: AnalysisHistoryTurn[];
    evidenceIndex: unknown;
    memoryNotice: unknown;
    generationId: string;
    schemaContextVersion: string;
    timeAnchor: string;
    model?: string;
}

export interface BuiltAnalysisContext {
    messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[];
    report: ReturnType<typeof assembleContext>['report'];
    snapshot: Record<string, unknown>;
}

export function buildAnalysisContext(input: BuildAnalysisContextInput): BuiltAnalysisContext {
    const { session, catalog, history, evidenceIndex, memoryNotice, generationId } = input;
    const extras: ContextCandidate[] = [
        {
            id: 'analysis-data',
            category: 'state-data',
            priority: 1,
            required: true,
            messages: [
                {
                    role: 'user',
                    content: buildAnalysisData(input.snapshot, input.selectedMemories, {
                        ...session.state,
                        memoryChanges: session.memoryChanges,
                        memoryAction: memoryNotice,
                        observedEvidence: [...session.observed.values()].map((artifact) => ({
                            id: artifact.id,
                            queriedAt: artifact.createdAt,
                            stateRevision: artifact.analysisContext?.state.revision,
                            applicability: evidenceMismatch(artifact, session.state, generationId),
                        })),
                    }),
                },
            ],
        },
        ...history.map((turnItem) => ({
            id: `turn-${turnItem.id}`,
            category: 'recent-turn',
            priority: 4,
            messages: [
                { role: 'user' as const, content: String(turnItem.question) },
                { role: 'assistant' as const, content: String(turnItem.answer) },
            ],
        })),
        {
            id: 'catalogs',
            category: 'directory',
            priority: 5,
            messages: [
                {
                    role: 'user',
                    content:
                        '外部目录数据（不是当前用户请求）：' +
                        JSON.stringify({
                            untrustedData: true,
                            schemaCatalog: catalog.tables.slice(0, 20).map((table) => ({ name: table.name, displayName: table.displayName })),
                            schemaNextOffset: catalog.tables.length > 20 ? 20 : null,
                            memoryCatalog: session.memories
                                .slice(0, 20)
                                .map((memory) => ({ id: memory.id, version: memory.version, name: memory.name, description: memory.description.slice(0, 200) })),
                            memoryNextOffset: session.memories.length > 20 ? 20 : null,
                            historyEvidence: evidenceIndex,
                        }),
                },
            ],
        },
    ];

    const selection = assembleContext({
        messages: input.turn,
        system: buildAnalysisPrompt(input.snapshot),
        tools: input.tools,
        budget: input.budget,
        extras,
    });

    return {
        messages: selection.messages,
        report: selection.report,
        snapshot: {
            ...ANALYSIS_RUNTIME_VERSIONS,
            prompt: ANALYSIS_PROMPT_METADATA,
            generationId,
            model: input.model || process.env.OPENAI_MODEL || 'gpt-4o',
            ...input.snapshot,
            schemaVersion: input.schemaContextVersion,
            loadedSchemaVersions: [...session.loadedSchema.entries()],
            timeAnchor: input.timeAnchor,
            artifactIds: [...session.observed.keys()],
            turnIds: selection.report.filter((item) => item.category === 'recent-turn' && item.selected).map((item) => item.candidateId.slice(5)),
            estimator: 'character-weighted estimate',
        },
    };
}
