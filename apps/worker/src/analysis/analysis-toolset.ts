import { createHash } from 'crypto';
import type { DatasourceMemory } from '@gist/contracts';
import type { MemoryRepository } from '@gist/database';
import { ArtifactRepository, stableStringify } from '../chat/artifact.repository';
import { GenerationExecutionError } from '../chat/generation-errors';
import type { GenerationIdentity } from '../chat/generation.service';
import { requireNonEmptyString, type SSEEvent, type Tool } from '../chat/tools/base-tool';
import type { GenerateChartTool } from '../chat/tools/generate-chart.tool';
import type { SqlQueryTool } from '../chat/tools/sql-query.tool';
import type { SchemaService } from '../database/schema.service';
import { evidenceMismatch } from './analysis-state';
import type { AnalysisStateRepository } from './analysis-state.repository';
import { analysisTools, type AnalysisSession } from './analysis-tools';
import { ProposeMemoryTool } from './propose-memory-tool';
import { record } from './tool-arguments';

export interface CreateAnalysisToolsetInput {
    datasourceId: number;
    generation: GenerationIdentity;
    session: AnalysisSession;
    schema: SchemaService;
    sql: SqlQueryTool;
    chart: GenerateChartTool;
    artifacts: ArtifactRepository;
    states: AnalysisStateRepository;
    memoriesRepository: MemoryRepository;
    selectedMemories(): DatasourceMemory[];
    assertAccess(): Promise<void>;
    emit(event: SSEEvent): void;
}

export function createAnalysisToolset(input: CreateAnalysisToolsetInput): Tool[] {
    const { datasourceId, generation: g, session, schema, artifacts, states, memoriesRepository, selectedMemories, assertAccess, emit } = input;

    const accessFingerprint = async () =>
        createHash('sha256')
            .update(
                stableStringify({
                    tables: (await schema.getAllowedTableNames(datasourceId, g.userId)).sort(),
                    policies: (await schema.getColumnPolicies(datasourceId, g.userId)).sort((a, b) =>
                        `${a.tableName}.${a.columnName}`.localeCompare(`${b.tableName}.${b.columnName}`)
                    ),
                })
            )
            .digest('hex');

    const readEvidence = async (id: string) => {
        await assertAccess();
        const { artifact } = await artifacts.readQueryArtifact(id, g.userId, g.conversationId, 0);
        await artifacts.assertUsableInGeneration(artifact, g.id);
        if (artifact.datasourceId !== datasourceId) throw new GenerationExecutionError('ARTIFACT_ACCESS_DENIED', '证据属于其他数据源');
        if (artifact.analysisContext && artifact.analysisContext.accessFingerprint !== (await accessFingerprint())) {
            throw new GenerationExecutionError('ARTIFACT_ACCESS_DENIED', 'Schema 目录或字段权限已变化，请重新查询');
        }
        return artifact;
    };

    const sql: Tool = {
        name: input.sql.name,
        definition: input.sql.definition,
        parseArguments: (value) => input.sql.parseArguments(value),
        execute: async (args, ctx) => {
            await assertAccess();
            ctx.analysisContext = { state: structuredClone(session.state), memories: selectedMemories(), accessFingerprint: await accessFingerprint() };
            const output = await input.sql.execute(args, ctx);
            if (output.succeeded !== false) {
                const data = JSON.parse(output.toolResult);
                session.observed.set(data.queryArtifactId, await readEvidence(data.queryArtifactId));
            }
            return output;
        },
    };

    const chart: Tool = {
        name: input.chart.name,
        definition: input.chart.definition,
        parseArguments: (value) => input.chart.parseArguments(value),
        execute: async (args, ctx) => {
            const artifact = await readEvidence(String(args.queryArtifactId));
            const mismatch = evidenceMismatch(artifact, session.state, g.id);
            if (artifact.isLimited || artifact.resultQuality?.warnings.some((warning) => warning.severity === 'blocking')) {
                return { succeeded: false, blocks: [], toolResult: JSON.stringify({ error: '图表数据存在截断或阻断性质量问题，请重新查询合适范围或聚合结果' }) };
            }
            if (mismatch) return { succeeded: false, blocks: [], toolResult: JSON.stringify({ error: mismatch }) };
            return input.chart.execute(args, ctx);
        },
    };

    const displayTable: Tool = {
        name: 'display_query_table',
        definition: {
            type: 'function',
            function: {
                name: 'display_query_table',
                description: '按需展示已查询或回读的真实数据表格。查询用于分析时无需展示；受限结果会标明范围，不代表完整总体。',
                parameters: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                        queryArtifactId: { type: 'string' },
                        title: { type: 'string' },
                    },
                    required: ['queryArtifactId'],
                },
            },
        },
        parseArguments: (value) => {
            const args = record(value);
            return {
                queryArtifactId: requireNonEmptyString(args.queryArtifactId, 'queryArtifactId'),
                ...(args.title === undefined ? {} : { title: requireNonEmptyString(args.title, 'title') }),
            };
        },
        execute: async (args) => {
            const id = String(args.queryArtifactId);
            if (!session.observed.has(id)) throw new Error('表格必须引用本轮已查询或回读的结果');
            const artifact = await readEvidence(id);
            const mismatch = evidenceMismatch(artifact, session.state, g.id);
            if (mismatch) throw new Error(mismatch);
            const event: SSEEvent = { type: 'table', display: true, queryArtifactId: id, conversationId: g.conversationId, title: args.title || '查询结果' };
            emit(event);
            return { succeeded: true, blocks: [event], toolResult: JSON.stringify({ displayed: true, queryArtifactId: id, isLimited: artifact.isLimited }) };
        },
    };

    return [
        sql,
        chart,
        displayTable,
        ...analysisTools({ session, schema, artifacts, states, generation: g, readEvidence }),
        new ProposeMemoryTool(memoriesRepository),
    ];
}
