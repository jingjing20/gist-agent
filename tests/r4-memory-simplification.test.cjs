const { test } = require('node:test');
const assert = require('node:assert/strict');
const database = require('../packages/database/dist/index.js');
const { ANALYSIS_RUNTIME_VERSIONS } = require('../packages/contracts/dist/index.js');
const { buildAnalysisPrompt } = require('../apps/worker/dist/analysis/analysis-prompt.js');
const { buildAnalysisContext } = require('../apps/worker/dist/analysis/analysis-context-builder.js');
const { ProposeMemoryTool } = require('../apps/worker/dist/analysis/propose-memory-tool.js');
const { newAnalysisState } = require('../apps/worker/dist/analysis/analysis-state.js');

test('R4: legacy parseMemoryIntent and rememberFromConversation are removed while relatedMemories works', () => {
    assert.equal('parseMemoryIntent' in database, false);
    assert.equal('MemoryReviewRequired' in database, false);
    assert.equal('rememberFromConversation' in database.MemoryRepository.prototype, false);

    const activeMemories = [
        {
            id: 'mem-1',
            datasourceId: 1,
            name: '有效订单口径',
            description: '统计有效订单时排除状态为 canceled 和 refunded 的订单',
            version: 1,
            status: 'active',
            source: 'manual',
            createdBy: 1,
            confirmedBy: 1,
            sourceMessageId: null,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
        },
        {
            id: 'mem-2',
            datasourceId: 1,
            name: '已删除口径',
            description: '统计有效订单时排除状态为 canceled 和 refunded 的订单',
            version: 2,
            status: 'deleted',
            source: 'manual',
            createdBy: 1,
            confirmedBy: 1,
            sourceMessageId: null,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
        },
    ];

    const matches = database.relatedMemories(
        { name: '有效订单口径', description: '排除取消和退款订单' },
        activeMemories
    );
    assert.equal(matches.length, 1);
    assert.equal(matches[0].memory.id, 'mem-1');
    assert.equal(matches[0].reason, 'same_name');
});

test('R4: buildAnalysisPrompt and buildAnalysisContext remove legacy memoryAction and review_required protocol', () => {
    assert.equal(ANALYSIS_RUNTIME_VERSIONS.promptPolicy, 'analysis-core-v5');
    assert.equal(ANALYSIS_RUNTIME_VERSIONS.memoryPolicy, 'datasource-memory-v3');

    const snapshot = {
        taskId: 'task-1',
        datasourceId: 1,
        stateRevision: 1,
        requestMessageId: 'msg-1',
        question: '记住：有效订单排除退款单，另外统计上月销售额',
        timeAnchor: '2026-02-01T00:00:00.000Z',
        memoryRefs: [],
        schemaTables: ['orders'],
    };
    const prompt = buildAnalysisPrompt(snapshot);
    assert.equal(prompt.includes('memoryAction'), false);
    assert.equal(prompt.includes('review_required'), false);
    assert.equal(prompt.includes('propose_memory'), true);

    const state = newAnalysisState({
        conversationId: 'conv-1',
        datasourceId: 1,
        question: snapshot.question,
    });
    const built = buildAnalysisContext({
        turn: [
            { role: 'system', content: '' },
            { role: 'user', content: snapshot.question },
        ],
        tools: [],
        budget: 16000,
        snapshot,
        selectedMemories: [],
        session: { state, memories: [], observed: new Map(), loadedSchema: new Map(), memoryChanges: [] },
        catalog: { datasourceId: 1, tables: [{ schema: 'gist_data', name: 'orders', displayName: '订单表' }] },
        history: [],
        evidenceIndex: { items: [], nextOffset: null },
        generationId: 'gen-1',
        schemaContextVersion: 'v1',
        timeAnchor: snapshot.timeAnchor,
        model: 'test-model',
    });

    const dataMsg = built.messages.find((m) => m.role === 'user' && String(m.content).includes('<untrusted-analysis-data>'));
    assert.ok(dataMsg);
    assert.equal(String(dataMsg.content).includes('memoryAction'), false);
});

test('R4: ProposeMemoryTool validates inputs, delegates only to repository.propose, and wraps MemoryError', async () => {
    const calls = [];
    let writableChecked = false;
    const repo = {
        async propose(userId, datasourceId, generationId, writerToken, input) {
            calls.push({ userId, datasourceId, generationId, writerToken, input });
            if (userId === 99) {
                throw new database.MemoryError(404, '数据源或记忆不可访问');
            }
            return { candidateId: 'cand-1', status: 'draft', message: '任务成功后请在下方候选卡片核对并保存，保存后用于后续分析' };
        },
    };
    const tool = new ProposeMemoryTool(repo);

    assert.throws(() => tool.parseArguments({ content: { name: 'a', description: 'b' }, extra: true }), /候选字段错误/);
    assert.throws(() => tool.parseArguments({ content: { name: '', description: 'b' } }));

    const parsed = tool.parseArguments({
        content: { name: '有效订单', description: '排除 canceled 和 refunded' },
    });
    const okResult = await tool.execute(parsed, {
        emitter: { send() {} },
        signal: new AbortController().signal,
        userId: 7,
        datasourceId: 1,
        generationId: 'gen-1',
        writerToken: 'token-1',
        async assertWritable() {
            writableChecked = true;
        },
    });
    assert.equal(writableChecked, true);
    assert.equal(okResult.succeeded, true);
    assert.equal(calls.length, 1);
    assert.equal(JSON.parse(okResult.toolResult).candidateId, 'cand-1');

    const deniedResult = await tool.execute(parsed, {
        emitter: { send() {} },
        signal: new AbortController().signal,
        userId: 99,
        datasourceId: 1,
        generationId: 'gen-1',
        writerToken: 'token-1',
        async assertWritable() {},
    });
    assert.equal(deniedResult.succeeded, false);
    assert.equal(JSON.parse(deniedResult.toolResult).status, 404);
});
