const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const ts = require('../apps/web/node_modules/typescript');
const { ConversationService } = require('../apps/api/dist/conversation/conversation.service.js');
const { GenerationService } = require('../apps/worker/dist/chat/generation.service.js');
const { ChatService } = require('../apps/worker/dist/chat/chat.service.js');
const { GenerationExecutionError } = require('../apps/worker/dist/chat/generation-errors.js');

function loadWebReconcile() {
    const filename = path.resolve(__dirname, '../apps/web/src/lib/chat-stream-reconcile.ts');
    const compiled = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
    });
    const loaded = new Module(filename, module);
    loaded.filename = filename;
    loaded.paths = Module._nodeModulePaths(path.dirname(filename));
    loaded._compile(compiled.outputText, filename);
    return loaded.exports;
}

test('ConversationService.getMessages explicitly projects columns and never queries llm_messages', async () => {
    const queries = [];
    const db = {
        async query(sql, params) {
            queries.push({ sql, params });
            if (sql.includes('FROM conversation')) {
                return [{ id: 'conv-1', title: '测试', datasource_id: 1, created_at: '2026-01-01', updated_at: '2026-01-01' }];
            }
            return [
                {
                    id: 'msg-1',
                    conversation_id: 'conv-1',
                    role: 'assistant',
                    content: '结果是 42',
                    blocks: [{ type: 'text', content: '结果是 42' }],
                    created_at: '2026-01-01T00:00:00.000Z',
                    generation_id: 'gen-1',
                    generation_status: 'completed',
                    generation_sequence: 3,
                },
            ];
        },
    };
    const service = new ConversationService(db);
    const messages = await service.getMessages('conv-1', 7);

    assert.equal(messages.length, 1);
    assert.equal('llm_messages' in messages[0], false);
    const messageSql = queries.find((q) => q.sql.includes('FROM message m'))?.sql ?? '';
    assert.equal(messageSql.includes('m.*'), false);
    assert.equal(messageSql.includes('llm_messages'), false);
    assert.match(messageSql, /m\.id,m\.conversation_id,m\.role,m\.content,m\.blocks,m\.created_at/);
});

test('GenerationService.assertWritable maps cancel_requested and cancelled to CANCELLED and preserves WRITER_OWNERSHIP_LOST', async () => {
    const identity = {
        id: 'gen-1',
        conversationId: 'conv-1',
        requestMessageId: 'msg-u',
        messageId: 'msg-a',
        userId: 7,
        datasourceId: 1,
        contextUpperBound: '2026-01-01T00:00:00.000Z',
        parentMessageId: null,
        reasoningEnabled: false,
        schemaContextVersion: 'v1',
        writerToken: 'tok-owner',
    };

    const makeService = (rows) => new GenerationService({ async query() { return rows; } });

    await assert.doesNotReject(makeService([{ status: 'running', writer_token: 'tok-owner' }]).assertWritable(identity));

    await assert.rejects(
        makeService([{ status: 'cancel_requested', writer_token: 'tok-owner' }]).assertWritable(identity),
        (err) => err.code === 'CANCELLED'
    );
    await assert.rejects(
        makeService([{ status: 'cancelled', writer_token: null }]).assertWritable(identity),
        (err) => err.code === 'CANCELLED'
    );
    await assert.rejects(
        makeService([{ status: 'cancel_requested', writer_token: 'tok-other' }]).assertWritable(identity),
        (err) => err.code === 'WRITER_OWNERSHIP_LOST'
    );
    await assert.rejects(
        makeService([{ status: 'running', writer_token: 'tok-other' }]).assertWritable(identity),
        (err) => err.code === 'WRITER_OWNERSHIP_LOST'
    );
    await assert.rejects(
        makeService([]).assertWritable(identity),
        (err) => err.code === 'WRITER_OWNERSHIP_LOST'
    );
});

test('ChatService converges WRITER_OWNERSHIP_LOST to cancelled when cancel_requested raced with write fence or drain', async () => {
    function createChatHarness({ runImpl, drainImpl, cancelRequested }) {
        const finalized = [];
        const generations = {
            async candidate() {
                return {
                    id: 'gen-1',
                    userId: 7,
                    status: 'pending',
                    conversationId: 'conv-1',
                    requestMessageId: 'msg-u',
                    messageId: 'msg-a',
                    datasourceId: 1,
                    contextUpperBound: '2026-01-01T00:00:00.000Z',
                    parentMessageId: null,
                    reasoningEnabled: false,
                    schemaContextVersion: 'v1',
                };
            },
            async claim(id, writerToken) {
                return { ...(await this.candidate()), writerToken };
            },
            async heartbeat() {
                return true;
            },
            async isCancelRequested() {
                return cancelRequested;
            },
            async assertWritable() {},
            async checkpointMessage() {},
            async markFirstDelta() {},
            emitter() {
                return { send() {} };
            },
            async recordSpan() {},
            async recordExecutionMetrics() {},
            async drain() {
                if (drainImpl) await drainImpl();
            },
            async finalize(_identity, status, error, errorCode, terminal) {
                finalized.push({ status, error, errorCode, terminal });
                return true;
            },
        };
        const conversationService = {
            async getMessage() {
                return { content: '测试问题' };
            },
        };
        const reliability = {
            async acquire() {
                return { key: 'permit-1' };
            },
            async renew() {
                return true;
            },
            async release() {},
        };
        const analysisRuntime = {
            async run() {
                await runImpl();
            },
        };
        return { service: new ChatService(conversationService, generations, reliability, analysisRuntime), finalized };
    }

    const racedCancel = createChatHarness({
        cancelRequested: true,
        async runImpl() {
            throw new GenerationExecutionError('WRITER_OWNERSHIP_LOST', '任务已停止，不能更新分析草稿');
        },
    });
    await racedCancel.service.executeGeneration('gen-1');
    assert.equal(racedCancel.finalized.length, 1);
    assert.equal(racedCancel.finalized[0].status, 'cancelled');
    assert.equal(racedCancel.finalized[0].errorCode, 'CANCELLED');
    assert.equal(racedCancel.finalized[0].terminal.status, 'cancelled');

    const genuineOwnershipLoss = createChatHarness({
        cancelRequested: false,
        async runImpl() {
            throw new GenerationExecutionError('WRITER_OWNERSHIP_LOST', '生成任务写入权已丢失');
        },
    });
    await genuineOwnershipLoss.service.executeGeneration('gen-1');
    assert.equal(genuineOwnershipLoss.finalized.length, 1);
    assert.equal(genuineOwnershipLoss.finalized[0].status, 'failed');
    assert.equal(genuineOwnershipLoss.finalized[0].errorCode, 'WRITER_OWNERSHIP_LOST');

    const drainCancelRace = createChatHarness({
        cancelRequested: true,
        async runImpl() {},
        async drainImpl() {
            throw new GenerationExecutionError('WRITER_OWNERSHIP_LOST', '生成任务写入权已丢失');
        },
    });
    await drainCancelRace.service.executeGeneration('gen-1');
    assert.equal(drainCancelRace.finalized.length, 1);
    assert.equal(drainCancelRace.finalized[0].status, 'cancelled');
    assert.equal(drainCancelRace.finalized[0].errorCode, 'CANCELLED');
});

test('reconcileIncomingEvent resyncs unknown generation gap from sequence 0 in both events and snapshot modes', async () => {
    const { reconcileIncomingEvent } = loadWebReconcile();
    const applyBlock = (message, event) => {
        if (event.type === 'text_chunk') {
            const last = message.blocks.at(-1);
            if (last?.type === 'text') last.content += event.content;
            else message.blocks.push({ type: 'text', content: event.content });
        }
    };

    const fetchedEventsCalls = [];
    const ctxEvents = {
        generations: {},
        conversations: [{ id: 'conv-1', title: '对话', datasource_id: 1, messages: [], createdAt: 1, updatedAt: 1 }],
        applyBlock,
        async fetchHistory(generationId, afterSequence) {
            fetchedEventsCalls.push({ generationId, afterSequence });
            return {
                mode: 'events',
                events: [
                    { eventId: 'e1', streamId: '1-0', generationId, conversationId: 'conv-1', messageId: 'msg-1', sequence: 1, type: 'text_chunk', content: '第一段' },
                    { eventId: 'e2', streamId: '2-0', generationId, conversationId: 'conv-1', messageId: 'msg-1', sequence: 2, type: 'text_chunk', content: '第二段' },
                ],
            };
        },
        now: () => 1000,
    };

    const result1 = await reconcileIncomingEvent(ctxEvents, {
        eventId: 'e3',
        streamId: '3-0',
        generationId: 'gen-remote',
        conversationId: 'conv-1',
        messageId: 'msg-1',
        sequence: 3,
        type: 'text_chunk',
        content: '第三段',
    });
    assert.equal(result1, 'applied');
    assert.deepEqual(fetchedEventsCalls, [{ generationId: 'gen-remote', afterSequence: 0 }]);
    assert.equal(ctxEvents.generations['gen-remote'].sequence, 3);
    assert.equal(ctxEvents.conversations[0].messages.length, 1);
    assert.equal(ctxEvents.conversations[0].messages[0].blocks[0].content, '第一段第二段第三段');

    const fetchedSnapshotCalls = [];
    const ctxSnapshot = {
        generations: {},
        conversations: [{ id: 'conv-2', title: '对话2', datasource_id: 1, messages: [], createdAt: 1, updatedAt: 1 }],
        applyBlock,
        async fetchHistory(generationId, afterSequence) {
            fetchedSnapshotCalls.push({ generationId, afterSequence });
            return {
                mode: 'snapshot',
                snapshot: {
                    content: '完整快照回答',
                    blocks: [{ type: 'text', content: '完整快照回答' }],
                    sequence: 4,
                    status: 'completed',
                },
            };
        },
        now: () => 2000,
    };

    const result2 = await reconcileIncomingEvent(ctxSnapshot, {
        eventId: 'e4',
        streamId: '4-0',
        generationId: 'gen-snap',
        conversationId: 'conv-2',
        messageId: 'msg-snap',
        sequence: 4,
        type: 'done',
        status: 'completed',
    });
    assert.equal(result2, 'duplicate');
    assert.deepEqual(fetchedSnapshotCalls, [{ generationId: 'gen-snap', afterSequence: 0 }]);
    assert.equal(ctxSnapshot.generations['gen-snap'].sequence, 4);
    assert.equal(ctxSnapshot.generations['gen-snap'].status, 'completed');
    assert.equal(ctxSnapshot.conversations[0].messages.length, 1);
    assert.equal(ctxSnapshot.conversations[0].messages[0].content, '完整快照回答');
    assert.equal(ctxSnapshot.conversations[0].messages[0].blocks[0].content, '完整快照回答');
});
