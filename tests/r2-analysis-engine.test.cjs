const { test } = require('node:test');
const assert = require('node:assert/strict');
const { AnalysisAgent } = require('../apps/worker/dist/analysis/analysis-agent.js');
const { newAnalysisState } = require('../apps/worker/dist/analysis/analysis-state.js');
const { AnalysisStateRepository } = require('../apps/worker/dist/analysis/analysis-state.repository.js');
const { reduceBlockEvent } = require('../apps/worker/dist/analysis/event-block-reducer.js');
const { buildAnalysisContext } = require('../apps/worker/dist/analysis/analysis-context-builder.js');
const { SqlExecutor } = require('../apps/worker/dist/chat/tools/sql-executor.js');
const { assessResultQuality } = require('../apps/worker/dist/chat/result-quality.js');

function makeStreamRounds(rounds) {
    let index = 0;
    return async () => {
        const round = rounds[index++];
        assert.ok(round, `Unexpected model call #${index}`);
        return (async function* () {
            for (const delta of round) {
                yield { choices: [{ delta }] };
            }
        })();
    };
}

function makeToolCallDelta(index, id, name, args) {
    return {
        tool_calls: [
            {
                index,
                id,
                type: 'function',
                function: { name, arguments: JSON.stringify(args) },
            },
        ],
    };
}

function makeAgentDeps(overrides = {}) {
    const events = [];
    const metrics = { llmCallCount: 0, toolCallCount: 0, sqlCallCount: 0, inputTokensEstimated: 0, outputTokensEstimated: 0 };
    const messages = [
        { role: 'system', content: 'sys' },
        { role: 'user', content: '查看订单总销售额' },
    ];
    const turnMessages = [];
    const context = {
        emitter: { send: (e) => events.push(e) },
        signal: new AbortController().signal,
        assertWritable: async () => {},
        userId: 1,
        datasourceId: 1,
        generationId: 'gen-1',
        conversationId: 'conv-1',
        schemaContextVersion: 'v1',
        writerToken: 'wt-1',
        analysisContext: { state: newAnalysisState('conv-1', 1, '查看订单总销售额', 1), memories: [] },
    };
    return {
        events,
        metrics,
        messages,
        turnMessages,
        context,
        capability: { contextWindow: 128000, responseReserve: 4096 },
        onEvent: (e) => events.push(e),
        checkpoint: async () => {},
        onFirstDelta: async () => {},
        onContext: () => {},
        ...overrides,
    };
}

function makeSimpleTool(name, propNames, execute) {
    const properties = Object.fromEntries(propNames.map((k) => [k, {}]));
    return {
        name,
        definition: { type: 'function', function: { name, description: name, parameters: { type: 'object', properties } } },
        parseArguments: (v) => v,
        execute,
    };
}

test('R2: AnalysisAgent allows direct execute_sql_query without prior update_analysis_state and streams text directly without narrative injection', async () => {
    let sqlExecuted = 0;
    const sqlTool = makeSimpleTool('execute_sql_query', ['title', 'sql', 'plan'], async () => {
        sqlExecuted++;
        return {
            succeeded: true,
            blocks: [],
            toolResult: JSON.stringify({ queryArtifactId: 'qa-1', returnedRowCount: 1, columns: [{ name: 'total', type: 'number' }], data: [{ total: 100 }] }),
        };
    });
    const deps = makeAgentDeps({
        tools: [sqlTool],
        stream: makeStreamRounds([
            [makeToolCallDelta(0, 'call-1', 'execute_sql_query', { title: '总销售额', sql: 'SELECT SUM(amount) AS total FROM orders', plan: { purpose: 'sum', expectedGrain: 'total', expectedShape: 'scalar' } })],
            [{ content: 'Total revenue ' }, { content: 'is 100.' }, makeToolCallDelta(0, 'call-2', 'finish_analysis', { status: 'complete', reason: null, missingItems: [] })],
        ]),
    });

    const outcome = await new AnalysisAgent().run(deps);
    assert.equal(outcome.status, 'complete');
    assert.equal(sqlExecuted, 1);
    const textChunks = deps.events.filter((e) => e.type === 'text_chunk').map((e) => e.content);
    // Streamed immediately per chunk, no English buffering and no mechanical narrative on silent tool round.
    assert.deepEqual(textChunks, ['Total revenue ', 'is 100.']);
});

test('R2: AnalysisAgent executes same-batch update_analysis_state before execute_sql_query and skips dependent tools if state update fails', async () => {
    const order = [];
    const seenRevisions = [];
    const state = newAnalysisState('conv-1', 1, '查看 App 销售额', 1);
    const stateTool = makeSimpleTool('update_analysis_state', ['expectedRevision', 'patch', 'reason'], async (args, ctx) => {
        order.push('update_analysis_state');
        if (args.expectedRevision !== state.revision) {
            return { succeeded: false, blocks: [], toolResult: JSON.stringify({ error: '状态版本冲突' }) };
        }
        state.revision += 1;
        state.filters = args.patch.filters ?? [];
        ctx.analysisContext = { state: structuredClone(state), memories: [] };
        return { succeeded: true, blocks: [], toolResult: JSON.stringify({ state }) };
    });
    const sqlTool = makeSimpleTool('execute_sql_query', ['title', 'sql', 'plan'], async (_args, ctx) => {
        order.push('execute_sql_query');
        seenRevisions.push(ctx.analysisContext.state.revision);
        return { succeeded: true, blocks: [], toolResult: JSON.stringify({ queryArtifactId: 'qa-2', returnedRowCount: 1, columns: [], data: [] }) };
    });

    // Case 1: Model places execute_sql_query at index 0 and update_analysis_state at index 1.
    const depsSuccess = makeAgentDeps({
        tools: [stateTool, sqlTool],
        stream: makeStreamRounds([
            [
                makeToolCallDelta(0, 'call-sql', 'execute_sql_query', { title: '查询', sql: 'SELECT 1', plan: { purpose: 'p', expectedGrain: 'g', expectedShape: 'scalar' } }),
                makeToolCallDelta(1, 'call-state', 'update_analysis_state', { expectedRevision: 1, reason: '加筛选', patch: { filters: [{ field: 'orders.channel', operator: 'eq', value: 'app' }] } }),
            ],
            [{ content: '完成。' }, makeToolCallDelta(0, 'call-fin', 'finish_analysis', { status: 'complete', reason: null, missingItems: [] })],
        ]),
    });
    const okOutcome = await new AnalysisAgent().run(depsSuccess);
    assert.equal(okOutcome.status, 'complete');
    assert.deepEqual(order, ['update_analysis_state', 'execute_sql_query']);
    assert.deepEqual(seenRevisions, [2]);
    // Tool responses are still appended in the original assistant tool_calls order.
    const firstBatchToolMsgs = depsSuccess.turnMessages.filter((m) => m.role === 'tool').slice(0, 2);
    assert.deepEqual(
        firstBatchToolMsgs.map((m) => m.tool_call_id),
        ['call-sql', 'call-state']
    );

    // Case 2: update_analysis_state fails -> same-batch execute_sql_query is skipped.
    order.length = 0;
    const depsFail = makeAgentDeps({
        tools: [stateTool, sqlTool],
        stream: makeStreamRounds([
            [
                makeToolCallDelta(0, 'call-state-bad', 'update_analysis_state', { expectedRevision: 999, reason: '错版本', patch: {} }),
                makeToolCallDelta(1, 'call-sql-skip', 'execute_sql_query', { title: '查询', sql: 'SELECT 1', plan: { purpose: 'p', expectedGrain: 'g', expectedShape: 'scalar' } }),
            ],
            [{ content: '已修正并完成。' }, makeToolCallDelta(0, 'call-fin-2', 'finish_analysis', { status: 'complete', reason: null, missingItems: [] })],
        ]),
    });
    const skipOutcome = await new AnalysisAgent().run(depsFail);
    assert.equal(skipOutcome.status, 'complete');
    assert.deepEqual(order, ['update_analysis_state']);
    const skippedMsg = depsFail.turnMessages.find((m) => m.role === 'tool' && m.tool_call_id === 'call-sql-skip');
    assert.deepEqual(JSON.parse(skippedMsg.content), { skipped: true, reason: 'STATE_UPDATE_FAILED' });

    // Case 3: More than 1 update_analysis_state in same batch is rejected without running either.
    order.length = 0;
    const depsDouble = makeAgentDeps({
        tools: [stateTool],
        stream: makeStreamRounds([
            [
                makeToolCallDelta(0, 'call-s1', 'update_analysis_state', { expectedRevision: 2, reason: 'r1', patch: {} }),
                makeToolCallDelta(1, 'call-s2', 'update_analysis_state', { expectedRevision: 3, reason: 'r2', patch: {} }),
            ],
            [{ content: '已说明。' }, makeToolCallDelta(0, 'call-fin-3', 'finish_analysis', { status: 'complete', reason: null, missingItems: [] })],
        ]),
    });
    await new AnalysisAgent().run(depsDouble);
    assert.deepEqual(order, []);
    const rejectedMsg = depsDouble.turnMessages.find((m) => m.role === 'tool' && m.tool_call_id === 'call-s1');
    assert.equal(JSON.parse(rejectedMsg.content).errorCode, 'INVALID_TOOL_ARGUMENTS');
});

test('R2: finish_analysis accepts chart-only delivery and rejects empty delivery', async () => {
    const sqlTool = makeSimpleTool('execute_sql_query', ['title', 'sql', 'plan'], async () => ({
        succeeded: true,
        blocks: [],
        toolResult: JSON.stringify({ queryArtifactId: 'qa-chart', returnedRowCount: 2, columns: [], data: [] }),
    }));
    const chartTool = makeSimpleTool('generate_chart', ['queryArtifactId', 'chartType', 'title', 'xField', 'yFields'], async () => ({
        succeeded: true,
        blocks: [],
        toolResult: JSON.stringify({ chartArtifactId: 'ca-1' }),
    }));

    // Chart delivered with zero prose -> finish_analysis succeeds directly without awaitingConclusion bounce.
    const depsChartOnly = makeAgentDeps({
        tools: [sqlTool, chartTool],
        stream: makeStreamRounds([
            [makeToolCallDelta(0, 'c1', 'execute_sql_query', { title: '趋势', sql: 'SELECT 1', plan: { purpose: 'p', expectedGrain: 'g', expectedShape: 'timeseries' } })],
            [makeToolCallDelta(0, 'c2', 'generate_chart', { queryArtifactId: 'qa-chart', chartType: 'line', title: '趋势图', xField: 'd', yFields: [{ field: 'v', label: '值' }] })],
            [makeToolCallDelta(0, 'c3', 'finish_analysis', { status: 'complete', reason: null, missingItems: [] })],
        ]),
    });
    const chartOutcome = await new AnalysisAgent().run(depsChartOnly);
    assert.equal(chartOutcome.status, 'complete');
    assert.equal(depsChartOnly.metrics.llmCallCount, 3);

    // Neither prose nor chart/table delivered -> finish_analysis rejected first, then accepted after prose.
    const depsEmpty = makeAgentDeps({
        tools: [],
        stream: makeStreamRounds([
            [makeToolCallDelta(0, 'e1', 'finish_analysis', { status: 'complete', reason: null, missingItems: [] })],
            [{ content: '已补充回答。' }, makeToolCallDelta(0, 'e2', 'finish_analysis', { status: 'complete', reason: null, missingItems: [] })],
        ]),
    });
    const emptyOutcome = await new AnalysisAgent().run(depsEmpty);
    assert.equal(emptyOutcome.status, 'complete');
    const firstFinishToolMsg = depsEmpty.turnMessages.find((m) => m.role === 'tool' && m.tool_call_id === 'e1');
    assert.equal(JSON.parse(firstFinishToolMsg.content).errorCode, 'INVALID_TOOL_ARGUMENTS');
});

test('R2: AST predicate summary detects STATE_FILTER_UNAPPLIED and STATE_TIME_RANGE_UNAPPLIED across aliases, CTEs, and FILTER clauses', () => {
    const executor = new SqlExecutor({}, {});
    const plan = { purpose: '总销售额', expectedGrain: 'total', expectedShape: 'scalar' };
    const columns = [{ name: 'total', type: 'number' }];
    const rows = [{ total: 100 }];

    const filterState = {
        filters: [{ field: 'orders.channel', operator: 'eq', value: 'app' }],
        timeRange: null,
    };

    // Missing filter -> warning emitted.
    const missing = executor.validate('SELECT SUM(amount) AS total FROM orders', ['orders']);
    const missingQuality = assessResultQuality({ plan, sql: 'SELECT SUM(amount) AS total FROM orders', columns, rows, isLimited: false, predicateSummary: missing.predicateSummary, analysisState: filterState });
    const filterWarning = missingQuality.warnings.find((w) => w.code === 'STATE_FILTER_UNAPPLIED');
    assert.ok(filterWarning);
    assert.equal(filterWarning.severity, 'warning');

    // Aliased WHERE clause -> satisfied.
    const aliased = executor.validate("SELECT SUM(o.amount) AS total FROM orders o WHERE o.channel = 'app'", ['orders']);
    const aliasedQuality = assessResultQuality({ plan, sql: '', columns, rows, isLimited: false, predicateSummary: aliased.predicateSummary, analysisState: filterState });
    assert.equal(aliasedQuality.warnings.some((w) => w.code === 'STATE_FILTER_UNAPPLIED'), false);

    // Unqualified WHERE clause on target table -> satisfied.
    const unqualified = executor.validate("SELECT SUM(amount) AS total FROM orders WHERE channel = 'app'", ['orders']);
    const unqualifiedQuality = assessResultQuality({ plan, sql: '', columns, rows, isLimited: false, predicateSummary: unqualified.predicateSummary, analysisState: filterState });
    assert.equal(unqualifiedQuality.warnings.some((w) => w.code === 'STATE_FILTER_UNAPPLIED'), false);

    // Aggregate FILTER (WHERE ...) -> satisfied.
    const filterClause = executor.validate("SELECT SUM(amount) FILTER (WHERE channel = 'app') AS total FROM orders", ['orders']);
    const filterClauseQuality = assessResultQuality({ plan, sql: '', columns, rows, isLimited: false, predicateSummary: filterClause.predicateSummary, analysisState: filterState });
    assert.equal(filterClauseQuality.warnings.some((w) => w.code === 'STATE_FILTER_UNAPPLIED'), false);

    // CTE with alias -> satisfied.
    const cteSql = "WITH base AS (SELECT channel, amount FROM orders) SELECT SUM(amount) AS total FROM base b WHERE b.channel = 'app'";
    const cteValidated = executor.validate(cteSql, ['orders']);
    const cteQuality = assessResultQuality({ plan, sql: cteSql, columns, rows, isLimited: false, predicateSummary: cteValidated.predicateSummary, analysisState: filterState });
    assert.equal(cteQuality.warnings.some((w) => w.code === 'STATE_FILTER_UNAPPLIED'), false);

    // Different table having same column name -> still warns because orders is not queried.
    const otherTable = executor.validate("SELECT COUNT(*) AS total FROM regions WHERE channel = 'app'", ['orders', 'regions']);
    const otherTableQuality = assessResultQuality({ plan, sql: '', columns, rows, isLimited: false, predicateSummary: otherTable.predicateSummary, analysisState: filterState });
    assert.equal(otherTableQuality.warnings.some((w) => w.code === 'STATE_FILTER_UNAPPLIED'), true);

    // timeRange declared with no predicate clause -> STATE_TIME_RANGE_UNAPPLIED.
    const timeState = {
        filters: [],
        timeRange: { start: '2026-01-01T00:00:00.000Z', endExclusive: '2026-02-01T00:00:00.000Z', timezone: 'Asia/Shanghai' },
    };
    const noWhere = executor.validate('SELECT SUM(amount) AS total FROM orders', ['orders']);
    const noWhereQuality = assessResultQuality({ plan, sql: '', columns, rows, isLimited: false, predicateSummary: noWhere.predicateSummary, analysisState: timeState });
    const timeWarning = noWhereQuality.warnings.find((w) => w.code === 'STATE_TIME_RANGE_UNAPPLIED');
    assert.ok(timeWarning);
    assert.equal(timeWarning.severity, 'warning');

    // CTE containing WHERE clause satisfies timeRange predicate presence.
    const cteTime = executor.validate("WITH recent AS (SELECT amount FROM orders WHERE order_date >= '2026-01-01') SELECT SUM(amount) AS total FROM recent", ['orders']);
    const cteTimeQuality = assessResultQuality({ plan, sql: '', columns, rows, isLimited: false, predicateSummary: cteTime.predicateSummary, analysisState: timeState });
    assert.equal(cteTimeQuality.warnings.some((w) => w.code === 'STATE_TIME_RANGE_UNAPPLIED'), false);
});

test('R2: reduceBlockEvent, buildAnalysisContext, and legacy hypotheses stripping work deterministically', async () => {
    // 1. reduceBlockEvent
    const blocks = [];
    reduceBlockEvent(blocks, { type: 'table', title: 'hidden internal table' });
    assert.equal(blocks.length, 0);
    reduceBlockEvent(blocks, { type: 'text_chunk', content: '第一句。' });
    reduceBlockEvent(blocks, { type: 'text_chunk', content: '第二句。' });
    assert.deepEqual(blocks, [{ type: 'text', content: '第一句。第二句。' }]);
    reduceBlockEvent(blocks, { type: 'analysis_activity', activity: { id: 'act-1', status: 'running' } });
    reduceBlockEvent(blocks, { type: 'analysis_activity', activity: { id: 'act-1', status: 'completed' } });
    assert.equal(blocks.length, 2);
    assert.equal(blocks[1].activity.status, 'completed');
    reduceBlockEvent(blocks, { type: 'analysis_activity_remove', activityId: 'act-1' });
    assert.equal(blocks.length, 1);
    reduceBlockEvent(blocks, { type: 'log', title: '分析步骤 1', content: '正在评估下一步行动...' });
    reduceBlockEvent(blocks, { type: 'log_update', title: '分析步骤 1', content: '已完成：查询数据。' });
    assert.equal(blocks[1].content, '已完成：查询数据。');

    // 2. buildAnalysisContext
    const state = newAnalysisState('conv-1', 1, '总销售额', 1);
    const session = { state, memories: [], observed: new Map(), loadedSchema: new Map([['orders', 'hash1']]), memoryChanges: [] };
    const built = buildAnalysisContext({
        turn: [
            { role: 'system', content: '' },
            { role: 'user', content: '总销售额' },
        ],
        tools: [],
        budget: 50000,
        snapshot: {
            taskId: state.taskId,
            datasourceId: 1,
            stateRevision: 1,
            requestMessageId: 'msg-1',
            question: '总销售额',
            timeAnchor: '2026-02-01T00:00:00.000Z',
            memoryRefs: [],
            schemaTables: ['orders'],
        },
        selectedMemories: [],
        session,
        catalog: { datasourceId: 1, tables: [{ schema: 'public', name: 'orders', displayName: '订单表' }] },
        history: [{ id: 't1', question: '上轮问题', answer: '上轮结论' }],
        evidenceIndex: { items: [], nextOffset: null },
        memoryNotice: null,
        generationId: 'gen-1',
        schemaContextVersion: 'v1',
        timeAnchor: '2026-02-01T00:00:00.000Z',
        model: 'test-model',
    });
    assert.equal(built.snapshot.promptPolicy, 'analysis-core-v4');
    assert.equal(built.snapshot.toolset, 'analysis-tools-v5');
    assert.deepEqual(built.snapshot.turnIds, ['t1']);
    assert.ok(built.messages.some((m) => m.role === 'user' && String(m.content).includes('<untrusted-analysis-data>')));

    // 3. AnalysisStateRepository.begin strips legacy persisted hypotheses
    const legacyRow = { ...newAnalysisState('conv-1', 1, '旧问题', 2), hypotheses: [{ id: 'h1', statement: 'legacy', status: 'open', evidenceIds: [] }] };
    const inserted = [];
    const repo = new AnalysisStateRepository({
        async withTransaction(fn) {
            return fn({
                async query(sql) {
                    if (sql.includes('FROM generation')) return [[{ id: 'gen-2' }]];
                    if (sql.includes('FROM analysis_state_draft')) return [[]];
                    if (sql.includes('FROM analysis_state')) return [[{ revision: 2, state: legacyRow }]];
                    return [[]];
                },
                async execute(_sql, params) {
                    inserted.push(params);
                    return [{ rowCount: 1 }];
                },
            });
        },
    });
    const begun = await repo.begin(
        { id: 'gen-2', userId: 1, conversationId: 'conv-1', writerToken: 'wt-2', datasourceId: 1, requestMessageId: 'm2', schemaContextVersion: 'v1', contextUpperBound: new Date(), reasoningEnabled: false },
        1,
        '新追问',
        []
    );
    assert.equal('hypotheses' in begun.state, false);
    assert.equal(begun.state.revision, 3);
    assert.equal(inserted.length, 1);
    assert.equal(JSON.parse(inserted[0][4]).hypotheses, undefined);
});
