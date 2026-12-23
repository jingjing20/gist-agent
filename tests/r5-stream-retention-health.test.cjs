const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const Module = require('node:module');
const path = require('node:path');
const ts = require('../apps/web/node_modules/typescript');
const { probeProcessHealth } = require('../packages/contracts/dist/index.js');
const { workerConfig } = require('../packages/config/dist/index.js');
const { GenerationService: WorkerGenerationService } = require('../apps/worker/dist/chat/generation.service.js');
const { RetentionCleanupService, RETENTION_CLEANUP_LOCK_KEY } = require('../apps/worker/dist/chat/retention-cleanup.service.js');
const { HealthController: WorkerHealthController } = require('../apps/worker/dist/health.controller.js');
const { GenerationService: ApiGenerationService } = require('../apps/api/dist/chat/generation.service.js');
const { HealthController: ApiHealthController } = require('../apps/api/dist/health.controller.js');
const { IS_PUBLIC_KEY } = require('../apps/api/dist/auth/public.decorator.js');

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

const IDENTITY = {
    id: 'gen-r5',
    conversationId: 'conv-r5',
    requestMessageId: 'msg-u',
    messageId: 'msg-a',
    userId: 42,
    datasourceId: 1,
    contextUpperBound: '2026-01-01T00:00:00.000Z',
    parentMessageId: null,
    reasoningEnabled: false,
    schemaContextVersion: 'v1',
    writerToken: 'writer-tok-1',
};

test('Worker GenerationService pushes text_chunk directly to Redis with zero PG writes while preserving causal order with durable events', async () => {
    let pgTxCount = 0;
    let sequence = 0;
    const pgInsertedEvents = [];
    const redisTimeline = [];

    const db = {
        async withTransaction(fn) {
            pgTxCount += 1;
            const tx = {
                async query(sql) {
                    if (sql.includes('FOR UPDATE')) return [[{ ok: 1 }]];
                    if (sql.includes('RETURNING last_sequence')) {
                        sequence += 1;
                        return [[{ last_sequence: sequence }]];
                    }
                    return [[]];
                },
                async execute(sql, params) {
                    if (sql.includes('INSERT INTO generation_event')) {
                        pgInsertedEvents.push({ sequence: params[4], eventType: params[5] });
                    }
                    return [{ rowCount: 1, rows: [] }];
                },
            };
            return fn(tx);
        },
    };

    const reliability = {
        async publishDurableEvent(userId, payload) {
            redisTimeline.push({ kind: 'durable', userId, type: payload.type, sequence: payload.sequence, ephemeral: payload.ephemeral });
        },
        async publishEphemeralEvent(userId, payload) {
            redisTimeline.push({
                kind: 'ephemeral',
                userId,
                type: payload.type,
                sequence: payload.sequence,
                ephemeral: payload.ephemeral,
                content: payload.content,
            });
        },
    };

    const service = new WorkerGenerationService(db, reliability);
    const emitter = service.emitter(IDENTITY);

    emitter.send({ type: 'analysis_activity', activity: { id: 'act-1' } });
    for (let i = 0; i < 10; i++) emitter.send({ type: 'text_chunk', content: `A${i}` });
    emitter.send({ type: 'chart', chartData: { type: 'bar' } });
    for (let i = 0; i < 10; i++) emitter.send({ type: 'text_chunk', content: `B${i}` });

    await service.drain(IDENTITY);

    assert.equal(pgTxCount, 2, 'only durable events open PG transactions');
    assert.deepEqual(pgInsertedEvents, [
        { sequence: 1, eventType: 'analysis_activity' },
        { sequence: 2, eventType: 'chart' },
    ]);

    assert.equal(redisTimeline.length, 4);
    assert.equal(redisTimeline[0].kind, 'durable');
    assert.equal(redisTimeline[0].type, 'analysis_activity');
    assert.equal(redisTimeline[0].sequence, 1);
    assert.equal(redisTimeline[1].kind, 'ephemeral');
    assert.equal(redisTimeline[1].type, 'text_chunk');
    assert.equal(redisTimeline[1].ephemeral, true);
    assert.equal(redisTimeline[1].sequence, 0);
    assert.equal(redisTimeline[1].content, 'A0A1A2A3A4A5A6A7A8A9');
    assert.equal(redisTimeline[2].kind, 'durable');
    assert.equal(redisTimeline[2].type, 'chart');
    assert.equal(redisTimeline[2].sequence, 2);
    assert.equal(redisTimeline[3].kind, 'ephemeral');
    assert.equal(redisTimeline[3].type, 'text_chunk');
    assert.equal(redisTimeline[3].ephemeral, true);
    assert.equal(redisTimeline[3].sequence, 0);
    assert.equal(redisTimeline[3].content, 'B0B1B2B3B4B5B6B7B8B9');
});

test('Worker GenerationService tolerates Redis failures during ephemeral and fast-path durable pushes without aborting generation', async () => {
    let sequence = 0;
    const db = {
        async withTransaction(fn) {
            const tx = {
                async query(sql) {
                    if (sql.includes('FOR UPDATE')) return [[{ ok: 1 }]];
                    if (sql.includes('RETURNING last_sequence')) {
                        sequence += 1;
                        return [[{ last_sequence: sequence }]];
                    }
                    return [[]];
                },
                async execute() {
                    return [{ rowCount: 1, rows: [] }];
                },
            };
            return fn(tx);
        },
    };
    const reliability = {
        async publishDurableEvent() {
            throw new Error('ECONNREFUSED redis://127.0.0.1:6379');
        },
        async publishEphemeralEvent() {
            throw new Error('ECONNREFUSED redis://127.0.0.1:6379');
        },
    };

    const service = new WorkerGenerationService(db, reliability);
    const emitter = service.emitter(IDENTITY);
    emitter.send({ type: 'sql', content: 'SELECT 1' });
    emitter.send({ type: 'text_chunk', content: '流式正文' });

    await assert.doesNotReject(service.drain(IDENTITY));
    assert.equal(sequence, 1);
});

test('Frontend stream reconciler applies ephemeral text_chunk without sequence gaps and ignores late chunks after terminal', async () => {
    const { applyGenerationEvent, reconcileIncomingEvent } = loadWebReconcile();
    let historyCalls = 0;
    const ctx = {
        generations: {},
        conversations: [{ id: 'conv-1', title: '测试', datasource_id: 1, messages: [], createdAt: 1, updatedAt: 1 }],
        applyBlock(message, event) {
            if (event.type === 'text_chunk') {
                const last = message.blocks.at(-1);
                if (last?.type === 'text') last.content += event.content;
                else message.blocks.push({ type: 'text', content: event.content });
                return;
            }
            if (event.type === 'sql') message.blocks.push({ type: 'sql', content: event.content });
        },
        async fetchHistory() {
            historyCalls += 1;
            return null;
        },
        now: () => 5000,
    };

    assert.equal(
        await reconcileIncomingEvent(ctx, {
            eventId: 'e1',
            streamId: '1-0',
            generationId: 'gen-1',
            conversationId: 'conv-1',
            messageId: 'msg-1',
            sequence: 1,
            type: 'sql',
            content: 'SELECT 1',
        }),
        'applied'
    );
    assert.equal(ctx.generations['gen-1'].sequence, 1);

    for (const part of ['第一句，', '第二句。']) {
        assert.equal(
            await reconcileIncomingEvent(ctx, {
                eventId: `ep-${part}`,
                streamId: '2-0',
                generationId: 'gen-1',
                conversationId: 'conv-1',
                messageId: 'msg-1',
                sequence: 0,
                ephemeral: true,
                type: 'text_chunk',
                content: part,
            }),
            'applied'
        );
    }
    assert.equal(ctx.generations['gen-1'].sequence, 1);
    assert.equal(historyCalls, 0);

    assert.equal(
        await reconcileIncomingEvent(ctx, {
            eventId: 'e2',
            streamId: '3-0',
            generationId: 'gen-1',
            conversationId: 'conv-1',
            messageId: 'msg-1',
            sequence: 2,
            type: 'done',
            status: 'completed',
        }),
        'applied'
    );
    assert.equal(ctx.generations['gen-1'].sequence, 2);
    assert.equal(ctx.generations['gen-1'].status, 'completed');
    assert.equal(historyCalls, 0);

    const lateResult = applyGenerationEvent(ctx, {
        eventId: 'ep-late',
        streamId: '4-0',
        generationId: 'gen-1',
        conversationId: 'conv-1',
        messageId: 'msg-1',
        sequence: 0,
        ephemeral: true,
        type: 'text_chunk',
        content: '不应被追加',
    });
    assert.equal(lateResult, 'duplicate');
    assert.equal(ctx.conversations[0].messages[0].blocks[1].content, '第一句，第二句。');
});

test('API GenerationService.history switches to snapshot mode once prose blocks exist and keeps events mode for pre-text phases', async () => {
    function makeApiService(generationRow, persistedEvents) {
        const service = Object.create(ApiGenerationService.prototype);
        service.db = {
            async query(sql) {
                if (sql.includes('FROM generation g JOIN message m')) return [generationRow];
                if (sql.includes('FROM generation_event')) return persistedEvents.map((payload) => ({ payload }));
                return [];
            },
        };
        return service;
    }

    const preText = makeApiService(
        {
            id: 'gen-1',
            status: 'running',
            last_sequence: 2,
            content: '',
            blocks: [{ type: 'sql', content: 'SELECT 1' }],
            error: null,
            error_code: null,
        },
        [
            { sequence: 1, type: 'sql', content: 'SELECT 1' },
            { sequence: 2, type: 'table', rows: [] },
        ]
    );
    const eventsResult = await preText.history(7, 'gen-1', 0);
    assert.equal(eventsResult.mode, 'events');
    assert.equal(eventsResult.events.length, 2);

    const withProse = makeApiService(
        {
            id: 'gen-1',
            status: 'running',
            last_sequence: 2,
            content: '',
            blocks: [
                { type: 'sql', content: 'SELECT 1' },
                { type: 'text', content: '按月汇总显示华东区增速最高。' },
            ],
            error: null,
            error_code: null,
        },
        [
            { sequence: 1, type: 'sql', content: 'SELECT 1' },
            { sequence: 2, type: 'table', rows: [] },
        ]
    );
    const snapshotResult = await withProse.history(7, 'gen-1', 0);
    assert.equal(snapshotResult.mode, 'snapshot');
    assert.equal(snapshotResult.snapshot.sequence, 2);
    assert.equal(snapshotResult.snapshot.blocks.length, 2);
});

test('RetentionCleanupService acquires advisory lock, batches bounded deletes on expired tables only, and skips when locked', async () => {
    const executed = [];
    const lockedDb = {
        async withTransaction(fn) {
            return fn({
                async query(sql, params) {
                    assert.match(sql, /pg_try_advisory_xact_lock/);
                    assert.deepEqual(params, [RETENTION_CLEANUP_LOCK_KEY]);
                    return [[{ locked: true }]];
                },
                async execute(sql, params) {
                    executed.push({ sql, params });
                    if (sql.includes('DELETE FROM outbox_event')) return [{ rowCount: 12 }];
                    if (sql.includes('DELETE FROM generation_event')) return [{ rowCount: 45 }];
                    if (sql.includes('DELETE FROM analysis_state_draft')) return [{ rowCount: 3 }];
                    throw new Error(`Unexpected delete SQL: ${sql}`);
                },
            });
        },
    };

    const cleaner = new RetentionCleanupService(lockedDb);
    const report = await cleaner.cleanupOnce(7, 500);
    assert.deepEqual(report, {
        skipped: false,
        outboxDeleted: 12,
        generationEventsDeleted: 45,
        analysisDraftsDeleted: 3,
    });
    assert.equal(executed.length, 3);
    assert.match(executed[0].sql, /published_at IS NOT NULL/);
    assert.match(executed[0].sql, /dead_lettered_at IS NOT NULL/);
    assert.deepEqual(executed[0].params, [7, 7, 500]);
    assert.match(executed[1].sql, /status IN \('completed', 'failed', 'cancelled'\)/);
    assert.deepEqual(executed[1].params, [7, 500]);
    assert.match(executed[2].sql, /DELETE FROM analysis_state_draft/);
    assert.deepEqual(executed[2].params, [7, 500]);
    for (const item of executed) {
        assert.doesNotMatch(item.sql, /DELETE FROM (message|conversation_turn|generation\b|query_artifact|chart_artifact|analysis_state\b)/);
    }

    const busyDb = {
        async withTransaction(fn) {
            return fn({
                async query() {
                    return [[{ locked: false }]];
                },
                async execute() {
                    throw new Error('must not delete when advisory lock is not held');
                },
            });
        },
    };
    const skippedReport = await new RetentionCleanupService(busyDb).cleanupOnce(7, 500);
    assert.deepEqual(skippedReport, {
        skipped: true,
        outboxDeleted: 0,
        generationEventsDeleted: 0,
        analysisDraftsDeleted: 0,
    });
});

test('API and Worker HealthController return 200 on healthy probes, throw 503 with redacted errors on failure or timeout, and API health is public', async () => {
    const isPublicClass = Reflect.getMetadata(IS_PUBLIC_KEY, ApiHealthController);
    assert.equal(isPublicClass, true, 'API HealthController must bypass JwtAuthGuard');

    const apiHealthy = new ApiHealthController(
        { async query() { return [{ '?column?': 1 }]; } },
        { async pingRedis() { return 'PONG'; } }
    );
    const apiOk = await apiHealthy.health();
    assert.equal(apiOk.status, 'ok');
    assert.equal(apiOk.process, 'api');
    assert.equal(apiOk.checks.postgres.status, 'ok');
    assert.equal(apiOk.checks.redis.status, 'ok');

    const workerDegraded = new WorkerHealthController(
        { async query() { return [{ '?column?': 1 }]; } },
        { async ping() { throw new Error('connect ECONNREFUSED redis://:secret123@127.0.0.1:6379'); } }
    );
    await assert.rejects(workerDegraded.health(), (error) => {
        assert.equal(error.getStatus(), 503);
        const body = error.getResponse();
        assert.equal(body.status, 'degraded');
        assert.equal(body.process, 'worker');
        assert.equal(body.checks.postgres.status, 'ok');
        assert.equal(body.checks.redis.status, 'error');
        assert.equal(body.checks.redis.error.includes('secret123'), false);
        assert.match(body.checks.redis.error, /\[redacted-url\]/);
        return true;
    });

    const timedOut = await probeProcessHealth(
        'api',
        {
            postgres: () => new Promise(() => {}),
            redis: async () => 'PONG',
        },
        30
    );
    assert.equal(timedOut.status, 'degraded');
    assert.equal(timedOut.checks.postgres.status, 'error');
    assert.match(timedOut.checks.postgres.error, /timeout after 30ms/);
    assert.equal(timedOut.checks.redis.status, 'ok');

    const cfg = workerConfig();
    assert.equal(cfg.retentionDays >= 1, true);
    assert.equal(cfg.retentionCleanupIntervalMs >= 60_000, true);
});
