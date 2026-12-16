const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
    getAgentScope,
    observeAgent,
    observeTool,
    resetAgentScope,
    shutdown,
    updateActiveSpan,
    wrapOpenAI,
} = require('../apps/worker/node_modules/@agent-scope/sdk');
const { AnalysisAgent } = require('../apps/worker/dist/analysis/analysis-agent');
const { GenerationExecutionError } = require('../apps/worker/dist/chat/generation-errors');
const { GenerationWorkerService } = require('../apps/worker/dist/chat/generation-worker.service');

const marker = 'PRIVATE_I1B_MARKER';
const ok = { status: 'complete', reason: null, missingItems: [] };

async function setup(t, opts = {}) {
    const { enabled = true, captureContent = false, includeUsage = false, status = 200 } = opts;
    const spans = [];
    const calls = [];
    const env = {
        AGENT_SCOPE_ENABLED: String(enabled),
        AGENT_SCOPE_CAPTURE_CONTENT: String(captureContent),
        AGENT_SCOPE_INCLUDE_USAGE: String(includeUsage),
        AGENT_SCOPE_ENDPOINT: 'http://127.0.0.1:16402',
        AGENT_SCOPE_API_KEY: 'as_wk_synthetic_test_key',
        AGENT_SCOPE_SERVICE_NAME: 'gist-agent-worker',
    };
    for (const [key, value] of Object.entries(env)) {
        const before = process.env[key];
        process.env[key] = value;
        t.after(() => (before === undefined ? delete process.env[key] : (process.env[key] = before)));
    }
    await resetAgentScope();
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        calls.push(String(url));
        spans.push(...JSON.parse(init.body).resourceSpans[0].scopeSpans[0].spans);
        return Response.json({}, { status });
    });
    t.after(async () => {
        await resetAgentScope();
        assert.ok(calls.every((url) => url === 'http://127.0.0.1:16402/v1/traces'));
    });
    return { spans, calls };
}

function fixedRun() {
    let rounds = 0;
    let executions = 0;
    const seenRequests = [];
    const client = wrapOpenAI({
        chat: {
            completions: {
                async create(params) {
                    seenRequests.push(params);
                    const round = ++rounds;
                    assert.ok(round <= 3);
                    const name = round === 1 ? 'get_analysis_state' : 'finish_analysis';
                    const args = JSON.stringify(round === 1 ? {} : { ...ok, reason: round === 2 ? marker : null });
                    const delta = (d) => ({ choices: [{ index: 0, delta: d }] });
                    return (async function* () {
                        if (round === 2) yield delta({ content: '已完成。' });
                        yield delta({ tool_calls: [{ index: 0, id: 'call-' + round, function: { name, arguments: args.slice(0, 1) } }] });
                        yield delta({ tool_calls: [{ index: 0, function: { arguments: args.slice(1) } }] });
                        const [prompt_tokens, cached_tokens, completion_tokens] = [
                            [484, 256, 44],
                            [544, 384, 97],
                            [654, 256, 72],
                        ][round - 1];
                        yield { choices: [], usage: { prompt_tokens, completion_tokens, prompt_tokens_details: { cached_tokens } } };
                    })();
                },
            },
        },
    });
    const tool = {
        name: 'get_analysis_state',
        definition: { type: 'function', function: { name: 'get_analysis_state', parameters: { properties: {} } } },
        parseArguments: (value) => value,
        async execute() {
            executions++;
            return { succeeded: true, toolResult: JSON.stringify({ value: marker }), blocks: [] };
        },
    };
    const noop = async () => {};
    return observeAgent('gist-agent.analysis', () =>
        new AnalysisAgent().run({
            tools: [tool],
            messages: [{ role: 'user', content: '当前状态' + marker }],
            turnMessages: [],
            context: { signal: new AbortController().signal, assertWritable: noop },
            metrics: { llmCallCount: 0, toolCallCount: 0, inputTokensEstimated: 0, outputTokensEstimated: 0 },
            capability: { contextWindow: 32000, responseReserve: 4000 },
            stream: (messages, tools) => client.chat.completions.create({ model: 'fixed', messages, tools, stream: true }),
            onEvent() {},
            checkpoint: noop,
            onFirstDelta: noop,
            onContext: noop,
        })
    ).then((result) => {
        assert.equal(result.status, 'complete');
        assert.equal(result.blocks[0].content, '已完成。');
        assert.equal(rounds, 3);
        assert.equal(executions, 1);
        return { seenRequests };
    });
}

for (const [label, enabled, status] of [
    ['off', false, 200],
    ['on', true, 200],
    ['refused', true, 401],
    ['retry', true, 503],
]) {
    test('analysis / ' + label, async (t) => {
        const { spans, calls } = await setup(t, { enabled, status, captureContent: false });
        await fixedRun();
        await shutdown();
        assert.equal(calls.length, !enabled ? 0 : status === 503 ? 2 : 1);
        if (!enabled) return;
        assert.equal(spans.length, calls.length * 5);
        if (calls.length === 2) assert.deepEqual(spans.slice(5), spans.slice(0, 5));
        assert.doesNotMatch(JSON.stringify(spans), /PRIVATE_I1B_MARKER|as_wk_synthetic_test_key|agent_scope\.(input|output)"/);
        const root = spans.find((s) => !s.parentSpanId);
        assert.equal(root.events.length, 1);
        assert.equal(root.events[0].name, 'tool.validation_failed');
        assert.equal(root.events[0].attributes[0].value.stringValue, 'INVALID_TOOL_ARGUMENTS');
        assert.ok(spans.every((s) => s.traceId === root.traceId && (!s.parentSpanId || s.parentSpanId === root.spanId)));
        assert.deepEqual(
            spans.slice(0, 5).map((s) => s.name),
            ['chat', 'get_analysis_state', 'chat', 'chat', 'gist-agent.analysis']
        );
    });
}

test('wrapOpenAI respects AGENT_SCOPE_INCLUDE_USAGE opt-in without mutating default requests', async (t) => {
    await setup(t, { enabled: true, includeUsage: false });
    const { seenRequests: defaultReqs } = await fixedRun();
    assert.equal(defaultReqs[0].stream_options, undefined);

    await setup(t, { enabled: true, includeUsage: true });
    const { seenRequests: usageReqs } = await fixedRun();
    assert.deepEqual(usageReqs[0].stream_options, { include_usage: true });
});

test('worker waits for drain before final flush even on close failure', async (t) => {
    const { spans, calls } = await setup(t, { enabled: true });
    const service = new GenerationWorkerService({});
    const error = new Error(marker);
    service.worker = {
        async close() {
            await observeAgent('last', async () => ok);
            assert.equal(calls.length, 0);
            throw error;
        },
    };
    await assert.rejects(service.onApplicationShutdown(), (e) => e === error);
    assert.equal(calls.length, 1);
    assert.equal(spans.length, 1);
});

test('no prefetch or duplicate execution on early return, thrown tool and model errors', async (t) => {
    const { spans } = await setup(t, { enabled: true });
    let pulled = 0;
    let closed = 0;
    let invoked = 0;
    const client = wrapOpenAI({
        chat: {
            completions: {
                async create(params) {
                    if (params.model === 'fail') {
                        invoked++;
                        throw new Error(marker);
                    }
                    return (async function* () {
                        try {
                            pulled++;
                            yield { choices: [] };
                            pulled++;
                        } finally {
                            closed++;
                        }
                    })();
                },
            },
        },
    });
    const stream = await client.chat.completions.create({ model: 'fixed', messages: [], stream: true });
    assert.equal(pulled, 0);
    for await (const _ of stream) break;
    assert.deepEqual([pulled, closed], [1, 1]);

    const error = new Error(marker);
    await assert.rejects(
        observeTool('bad', async () => {
            invoked++;
            throw error;
        }),
        (e) => e === error
    );
    await assert.rejects(client.chat.completions.create({ model: 'fail', messages: [] }));
    assert.equal(invoked, 2);
    await shutdown();
    assert.deepEqual(
        spans.map((s) => s.status.code),
        [0, 2, 2]
    );
});

test('one worker recovers after an unreachable receiver without replaying business operations', async (t) => {
    const { spans } = await setup(t, { enabled: true });
    let attempts = 0;
    const unavailable = async () => {
        attempts++;
        throw new Error('unavailable');
    };
    globalThis.fetch.mock.mockImplementationOnce(unavailable, 0);
    globalThis.fetch.mock.mockImplementationOnce(unavailable, 1);
    await fixedRun();
    await getAgentScope().flush();
    assert.equal(attempts, 2);
    assert.deepEqual(getAgentScope().stats, { sent: 0, retries: 1, dropped: 5 });
    await fixedRun();
    await shutdown();
    assert.equal(spans.length, 5);
    assert.deepEqual(getAgentScope().stats, { sent: 5, retries: 1, dropped: 5 });
});

test('content capture uses SDK built-in redaction, updateActiveSpan, session/metadata and isolates concurrent analyses', async (t) => {
    const { spans } = await setup(t, { enabled: true, captureContent: true });
    const secret = 'sk-superprivate';
    const client = wrapOpenAI({
        chat: {
            completions: {
                async create(params) {
                    const id = params.messages.find((m) => m.role === 'user').content;
                    return (async function* () {
                        yield {
                            choices: [
                                {
                                    index: 0,
                                    delta: {
                                        content: 'sk-super',
                                        tool_calls: [{ index: 0, id, function: { name: 'execute_sql_query', arguments: '{"sql":' } }],
                                    },
                                },
                            ],
                        };
                        yield {
                            choices: [{ index: 0, delta: { content: 'private', tool_calls: [{ index: 0, function: { arguments: '"select 42"}' } }] } }],
                        };
                        yield { choices: [], usage: { prompt_tokens: 42, completion_tokens: 0 } };
                    })();
                },
            },
        },
    });

    await Promise.all(
        ['A', 'B'].map(async (id) => {
            const result = await observeAgent(
                'gist-agent.analysis',
                async () => {
                    const stream = await client.chat.completions.create({
                        model: 'fixed',
                        stream: true,
                        messages: [
                            { role: 'system', content: 'system as_wk_synthetic_test_key' },
                            { role: 'user', content: id },
                            { role: 'tool', tool_call_id: 'old', content: JSON.stringify({ writerToken: marker, password: marker }) },
                        ],
                    });
                    let original = '';
                    for await (const chunk of stream) original += chunk.choices[0]?.delta?.content ?? '';
                    assert.equal(original, secret);
                    const output = { succeeded: true, toolResult: JSON.stringify({ data: [{ total: 42, password: marker }] }) };
                    await observeTool('execute_sql_query', async () => output, {
                        input: { toolCallId: id, arguments: { sql: 'select 42', writerToken: marker } },
                    });
                    updateActiveSpan({ output: { answer: 'answer ' + id, status: 'complete' } });
                    return ok;
                },
                {
                    input: { question: 'question ' + id + ' ' + secret },
                    sessionId: 'conv-' + id,
                    metadata: { generationId: id },
                }
            );
            assert.equal(result, ok);
        })
    );
    await shutdown();

    assert.equal(spans.length, 6);
    assert.doesNotMatch(JSON.stringify(spans), /PRIVATE_I1B_MARKER|sk-superprivate|as_wk_synthetic_test_key/);
    const read = (s, key) => JSON.parse(s.attributes.find((a) => a.key === 'agent_scope.' + key).value.stringValue);
    for (const root of spans.filter((s) => !s.parentSpanId)) {
        const id = read(root, 'input').question.split(' ')[1];
        assert.equal(root.attributes.find((a) => a.key === 'session.id').value.stringValue, 'conv-' + id);
        assert.equal(root.attributes.find((a) => a.key === 'generationId').value.stringValue, id);
        assert.equal(read(root, 'output').answer, 'answer ' + id);
        const [llm, tool] = spans.filter((s) => s.parentSpanId === root.spanId);
        assert.equal(read(llm, 'input').messages.length, 3);
        assert.equal(read(llm, 'output').toolCalls[0].id, id);
        assert.equal(read(tool, 'input').arguments.sql, 'select 42');
        assert.equal(read(tool, 'input').arguments.writerToken, '[redacted]');
    }
});

test('error identity is preserved on business failure', async (t) => {
    const { spans } = await setup(t, { enabled: true });
    const cancelled = new GenerationExecutionError('CANCELLED', marker);
    await assert.rejects(
        observeAgent('cancel', async () => {
            throw cancelled;
        }),
        (e) => e === cancelled
    );
    await shutdown();
    assert.equal(spans.length, 1);
    assert.equal(spans[0].status.code, 2);
});
