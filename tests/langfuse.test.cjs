// Run after pnpm --filter @gist/llm... build
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { langfuseConfig, loadWorkspaceEnv } = require('../packages/config/dist/index.js');
loadWorkspaceEnv();
const {
    createStreamRequest,
    getLangfuseContext,
    initLangfuse,
    isLangfuseEnabled,
    LlmClient,
    runWithLangfuseContext,
} = require('../packages/llm/dist/index.js');

function withEnv(t, patch) {
    const previous = {};
    for (const [key, value] of Object.entries(patch)) {
        previous[key] = process.env[key];
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
    }
    t.after(() => {
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });
}

test('langfuseConfig defaults to disabled and parses booleans strictly', (t) => {
    withEnv(t, {
        LANGFUSE_ENABLED: undefined,
        LANGFUSE_PUBLIC_KEY: undefined,
        LANGFUSE_SECRET_KEY: undefined,
        LANGFUSE_BASE_URL: '   ',
        LANGFUSE_INCLUDE_USAGE: undefined,
    });
    const cfg = langfuseConfig();
    assert.equal(cfg.enabled, false);
    assert.equal(cfg.publicKey, '');
    assert.equal(cfg.secretKey, '');
    assert.equal(cfg.baseUrl, 'https://cloud.langfuse.com');
    assert.equal(cfg.includeUsage, true);

    process.env.LANGFUSE_ENABLED = 'false';
    assert.equal(langfuseConfig().enabled, false);

    process.env.LANGFUSE_ENABLED = 'true';
    assert.equal(langfuseConfig().enabled, true);

    process.env.LANGFUSE_ENABLED = 'ture';
    assert.throws(() => langfuseConfig(), /LANGFUSE_ENABLED/);
});

test('initLangfuse stays disabled when disabled, in test env, or missing keys', (t) => {
    withEnv(t, { NODE_ENV: 'development' });
    assert.equal(
        initLangfuse({
            serviceName: 'gist-agent-test',
            config: {
                enabled: false,
                publicKey: 'pk-lf-test',
                secretKey: 'sk-lf-test',
                baseUrl: 'https://cloud.langfuse.com',
                environment: 'development',
                includeUsage: true,
            },
        }),
        false
    );
    assert.equal(
        initLangfuse({
            serviceName: 'gist-agent-test',
            config: {
                enabled: true,
                publicKey: '',
                secretKey: '',
                baseUrl: 'https://cloud.langfuse.com',
                environment: 'development',
                includeUsage: true,
            },
        }),
        false
    );
    process.env.NODE_ENV = 'test';
    assert.equal(
        initLangfuse({
            serviceName: 'gist-agent-test',
            config: {
                enabled: true,
                publicKey: 'pk-lf-test',
                secretKey: 'sk-lf-test',
                baseUrl: 'https://cloud.langfuse.com',
                environment: 'development',
                includeUsage: true,
            },
        }),
        false
    );
    assert.equal(isLangfuseEnabled(), false);
});

test('createStreamRequest attaches stream_options.include_usage only when requested', () => {
    const base = createStreamRequest({
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        reasoningEnabled: false,
        supportsThinkingControl: false,
    });
    assert.equal(base.stream_options, undefined);

    const withUsage = createStreamRequest({
        model: 'deepseek-chat',
        messages: [{ role: 'user', content: 'hi' }],
        tools: [],
        reasoningEnabled: false,
        supportsThinkingControl: false,
        includeUsage: true,
    });
    assert.deepEqual(withUsage.stream_options, { include_usage: true });
});

test('runWithLangfuseContext merges and isolates nested trace scopes', async () => {
    assert.deepEqual(getLangfuseContext(), {});
    await runWithLangfuseContext({ userId: 'u-1', tags: ['api'], metadata: { datasourceId: '7' } }, async () => {
        await runWithLangfuseContext({ sessionId: 'c-9', tags: ['analysis'], metadata: { generationId: '42' } }, async () => {
            assert.deepEqual(getLangfuseContext(), {
                userId: 'u-1',
                sessionId: 'c-9',
                tags: ['api', 'analysis'],
                metadata: { datasourceId: '7', generationId: '42' },
            });
        });
        assert.equal(getLangfuseContext().sessionId, undefined);
    });
    assert.deepEqual(getLangfuseContext(), {});
});

test('LlmClient.chat and streamWithTools forward chunks and errors transparently', async () => {
    const llm = Object.create(LlmClient.prototype);
    llm.baseURL = 'https://llm.example/v1';
    llm.model = 'stub-model';
    llm.supportsThinkingControl = false;
    llm.client = {
        chat: {
            completions: {
                async create(params) {
                    if (!params.stream) {
                        return {
                            model: 'stub-model-v1',
                            choices: [{ message: { content: '  hello world  ' } }],
                            usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
                        };
                    }
                    return (async function* () {
                        yield { model: 'stub-model-v1', choices: [{ index: 0, delta: { content: 'part1-' } }] };
                        yield { model: 'stub-model-v1', choices: [{ index: 0, delta: { content: 'part2' } }] };
                        yield { choices: [], usage: { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 } };
                    })();
                },
            },
        },
    };

    const reply = await llm.chat('sys', 'usr', 0);
    assert.equal(reply, 'hello world');

    const stream = await llm.streamWithTools([{ role: 'user', content: 'hi' }], []);
    let combined = '';
    let seenUsage = null;
    for await (const chunk of stream) {
        if (chunk.choices[0]?.delta?.content) combined += chunk.choices[0].delta.content;
        if (chunk.usage) seenUsage = chunk.usage;
    }
    assert.equal(combined, 'part1-part2');
    assert.deepEqual(seenUsage, { prompt_tokens: 12, completion_tokens: 6, total_tokens: 18 });
});
