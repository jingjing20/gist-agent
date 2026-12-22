const { test } = require('node:test');
const assert = require('node:assert/strict');
const { conditionSignature, evidenceMismatch, newAnalysisState, patchAnalysisState } = require('../apps/worker/dist/analysis/analysis-state.js');

const ACTIVE_MEMORY = {
    id: 'mem-1',
    datasourceId: 1,
    name: '有效订单',
    description: '排除 canceled 和 refunded',
    status: 'active',
    version: 2,
    createdBy: 1,
    updatedBy: 1,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
};

function makeDeps(overrides = {}) {
    return {
        memories: [ACTIVE_MEMORY],
        sourceMessageId: 'msg-user-1',
        async fieldAllowed(field) {
            return ['orders.channel', 'orders.status', 'orders.city'].includes(field);
        },
        async validateEvidence() {},
        ...overrides,
    };
}

function makeArtifact(state, overrides = {}) {
    return {
        version: 1,
        id: 'art-1',
        conversationId: state.conversationId,
        generationId: 'gen-1',
        datasourceId: state.datasourceId,
        executedSql: 'SELECT COUNT(*) FROM orders',
        columns: [{ name: 'count', type: 'number' }],
        returnedRowCount: 1,
        isLimited: false,
        sourceTables: ['orders'],
        sourceFields: ['orders.order_id'],
        createdAt: '2026-01-02T00:00:00.000Z',
        analysisContext: { state: structuredClone(state), memories: [] },
        ...overrides,
    };
}

test('patchAnalysisState enforces optimistic locking on expectedRevision', async () => {
    const current = newAnalysisState('conv-1', 1, '总销售额是多少？', 3);
    await assert.rejects(
        patchAnalysisState(
            current,
            { expectedRevision: 2, reason: '更新条件', patch: { grain: 'day' } },
            makeDeps()
        ),
        /状态版本冲突/
    );
});

test('patchAnalysisState start_new_task creates new taskId and resets prior conditions', async () => {
    const base = newAnalysisState('conv-1', 1, '旧问题', 2);
    base.grain = 'month';
    base.filters = [{ field: 'orders.status', operator: 'eq', value: 'paid' }];
    base.hypotheses = [{ id: 'h1', statement: '华东占比最高', status: 'supported', evidenceIds: ['art-1'] }];

    const next = await patchAnalysisState(
        base,
        {
            expectedRevision: 2,
            mode: 'start_new_task',
            reason: '开启新分析任务',
            patch: { question: '新问题' },
        },
        makeDeps()
    );

    assert.notEqual(next.taskId, base.taskId);
    assert.equal(next.revision, 3);
    assert.equal(next.question, '新问题');
    assert.equal(next.grain, null);
    assert.deepEqual(next.filters, []);
    assert.deepEqual(next.hypotheses, []);
});

test('patchAnalysisState validates timezone-aware half-open time ranges', async () => {
    const current = newAnalysisState('conv-1', 1, '一月销售额', 1);

    const valid = await patchAnalysisState(
        current,
        {
            expectedRevision: 1,
            reason: '设置一月时间范围',
            patch: {
                timeRange: {
                    start: '2026-01-01T00:00:00+08:00',
                    endExclusive: '2026-02-01T00:00:00+08:00',
                    timezone: 'Asia/Shanghai',
                },
            },
        },
        makeDeps()
    );
    assert.deepEqual(valid.timeRange, {
        start: '2025-12-31T16:00:00.000Z',
        endExclusive: '2026-01-31T16:00:00.000Z',
        timezone: 'Asia/Shanghai',
    });

    await assert.rejects(
        patchAnalysisState(
            current,
            {
                expectedRevision: 1,
                reason: '缺少时区偏移',
                patch: { timeRange: { start: '2026-01-01T00:00:00', endExclusive: '2026-02-01T00:00:00Z', timezone: 'UTC' } },
            },
            makeDeps()
        ),
        /半开区间/
    );

    await assert.rejects(
        patchAnalysisState(
            current,
            {
                expectedRevision: 1,
                reason: '起止倒挂',
                patch: { timeRange: { start: '2026-02-01T00:00:00Z', endExclusive: '2026-02-01T00:00:00Z', timezone: 'UTC' } },
            },
            makeDeps()
        ),
        /半开区间/
    );

    await assert.rejects(
        patchAnalysisState(
            current,
            {
                expectedRevision: 1,
                reason: '非法时区',
                patch: { timeRange: { start: '2026-01-01T00:00:00Z', endExclusive: '2026-02-01T00:00:00Z', timezone: 'Mars/Olympus' } },
            },
            makeDeps()
        ),
        /时区无效/
    );
});

test('patchAnalysisState clears hypotheses when analysis conditions change and preserves them otherwise', async () => {
    const current = newAnalysisState('conv-1', 1, '各渠道销售额', 1);
    current.hypotheses = [{ id: 'h1', statement: 'App 渠道最高', status: 'supported', evidenceIds: ['art-1'] }];

    const untouched = await patchAnalysisState(
        current,
        {
            expectedRevision: 1,
            reason: '补充待确认问题',
            patch: { openQuestions: ['是否包含退款？'] },
        },
        makeDeps()
    );
    assert.equal(untouched.hypotheses.length, 1);

    const changed = await patchAnalysisState(
        untouched,
        {
            expectedRevision: 2,
            reason: '增加渠道筛选',
            patch: { filters: [{ field: 'orders.channel', operator: 'eq', value: 'app' }] },
        },
        makeDeps()
    );
    assert.deepEqual(changed.hypotheses, []);
});

test('patchAnalysisState validates memoryRefs, filters, and hypothesis evidence', async () => {
    const current = newAnalysisState('conv-1', 1, '有效订单统计', 1);

    await assert.rejects(
        patchAnalysisState(
            current,
            { expectedRevision: 1, reason: '引用过期版本', patch: { memoryRefs: [{ id: 'mem-1', version: 1 }] } },
            makeDeps()
        ),
        /定义不存在/
    );

    await assert.rejects(
        patchAnalysisState(
            current,
            { expectedRevision: 1, reason: '未授权字段', patch: { filters: [{ field: 'orders.secret', operator: 'eq', value: 'x' }] } },
            makeDeps()
        ),
        /筛选字段未获授权/
    );

    await assert.rejects(
        patchAnalysisState(
            current,
            {
                expectedRevision: 1,
                reason: '无证据确认假设',
                patch: { hypotheses: [{ id: 'h1', statement: '增长 20%', status: 'supported', evidenceIds: [] }] },
            },
            makeDeps()
        ),
        /已判断假设需要证据/
    );

    const validatedIds = [];
    const next = await patchAnalysisState(
        current,
        {
            expectedRevision: 1,
            reason: '绑定有效口径与假设',
            patch: {
                memoryRefs: [{ id: 'mem-1', version: 2 }],
                hypotheses: [{ id: 'h1', statement: '增长 20%', status: 'supported', evidenceIds: ['art-1'] }],
            },
        },
        makeDeps({
            async validateEvidence(id) {
                validatedIds.push(id);
            },
        })
    );
    assert.deepEqual(validatedIds, ['art-1']);
    assert.equal(next.memoryRefs.length, 1);
});

test('evidenceMismatch checks datasource, analysisContext, taskId, freshness, and condition signature', () => {
    const state = newAnalysisState('conv-1', 1, '销售额', 2);
    state.memoryRefs = [
        { id: 'mem-b', version: 1 },
        { id: 'mem-a', version: 2 },
    ];
    const reordered = structuredClone(state);
    reordered.memoryRefs = [
        { id: 'mem-a', version: 2 },
        { id: 'mem-b', version: 1 },
    ];
    assert.equal(conditionSignature(state), conditionSignature(reordered));

    const matched = makeArtifact(reordered);
    assert.equal(evidenceMismatch(matched, state, 'gen-2'), null);

    assert.match(evidenceMismatch(makeArtifact(state, { datasourceId: 2 }), state, 'gen-1'), /其他数据源/);
    assert.match(evidenceMismatch(makeArtifact(state, { analysisContext: undefined }), state, 'gen-1'), /缺少必要分析条件/);

    const otherTask = newAnalysisState('conv-1', 1, '销售额', 2);
    assert.match(evidenceMismatch(makeArtifact(otherTask), state, 'gen-1'), /其他分析任务/);

    const freshState = { ...state, freshness: 'current_generation' };
    assert.match(evidenceMismatch(makeArtifact(freshState, { generationId: 'gen-old' }), freshState, 'gen-new'), /本轮要求最新数据/);
    assert.equal(evidenceMismatch(makeArtifact(freshState, { generationId: 'gen-new' }), freshState, 'gen-new'), null);

    const changedGrain = { ...state, grain: 'week' };
    assert.match(evidenceMismatch(makeArtifact(state), changedGrain, 'gen-1'), /定义、时间、筛选或粒度已变化/);
});
