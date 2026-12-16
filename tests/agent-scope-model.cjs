// Optional loopback fixture only. No outbound requests, no prompt or request logging.
const { createServer } = require('node:http');
const finish = { status: 'complete', reason: null, missingItems: [] };

function sqlStep(messages, round) {
    const prefix = '外部目录数据（不是当前用户请求）：';
    const directory = messages.find((m) => m.role === 'user' && m.content?.startsWith(prefix));
    const table = JSON.parse(directory.content.slice(prefix.length)).schemaCatalog[0].name;
    if (!/^[A-Za-z0-9_]+$/.test(table)) throw Error('Invalid fixture table');
    if (round === 1) return ['update_analysis_state', { expectedRevision: 1, mode: 'start_new_task', reason: '汇总合成数据', patch: { question: '合计金额' } }];
    if (round === 2) return ['get_schema', { table }];
    if (round === 3)
        return [
            'execute_sql_query',
            {
                title: '汇总订单',
                sql: 'SELECT SUM("amount") AS total FROM "' + table + '"',
                plan: { purpose: '计算订单合计', expectedGrain: '全部订单', expectedShape: 'scalar' },
            },
        ];
    if (round !== 4) throw Error('Unexpected fixture round');
    const total = JSON.parse(messages.filter((m) => m.role === 'tool').at(-1).content).data[0].total;
    if (Number(total) !== 42) throw Error('Unexpected fixture total');
    return ['finish_analysis', finish, '合计金额为 ' + total + '。'];
}

function correctionStep(round) {
    if (round === 1) return ['get_analysis_state', {}];
    if (round === 2) return ['finish_analysis', { ...finish, reason: 'invalid' }, '已读取当前订单分析任务。'];
    if (round === 3) return ['finish_analysis', finish];
    throw Error('Unexpected fixture round');
}

createServer(async (req, res) => {
    try {
        if (req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(404).end();
        const chunks = [];
        let length = 0;
        for await (const chunk of req) {
            if ((length += chunk.length) > 1048576) return res.writeHead(413).end();
            chunks.push(chunk);
        }
        const { messages, tools, stream, stream_options, model } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (!stream) return res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: '[]' } }] }));
        const round = tools?.length ? 1 + messages.filter((m) => m.role === 'tool').length : 0;
        const sql = messages.some((m) => m.role === 'user' && m.content?.startsWith('请查询 orders 表'));
        const step = round ? (sql ? sqlStep(messages, round) : correctionStep(round)) : null;
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        const emit = (delta, usage) =>
            res.write(
                'data: ' +
                    JSON.stringify({
                        id: 'fixture-' + round,
                        object: 'chat.completion.chunk',
                        created: 1,
                        model,
                        choices: delta ? [{ index: 0, delta, finish_reason: null }] : [],
                        usage,
                    }) +
                    '\n\n'
            );
        if (!step) emit({ content: JSON.stringify({ questions: [], emptyReason: '本机合成样例' }) });
        else {
            const [name, payload, content] = step;
            if (content) emit({ content });
            const args = JSON.stringify(payload);
            emit({ tool_calls: [{ index: 0, id: 'fixture-' + round, type: 'function', function: { name, arguments: args.slice(0, 1) } }] });
            emit({ tool_calls: [{ index: 0, function: { arguments: args.slice(1) } }] });
            const [prompt_tokens, cached_tokens, completion_tokens] = sql
                ? [300 + round, 0, 32]
                : [
                      [484, 256, 44],
                      [544, 384, 97],
                      [654, 256, 72],
                  ][round - 1];
            if (stream_options?.include_usage)
                emit(null, { prompt_tokens, completion_tokens, total_tokens: prompt_tokens + completion_tokens, prompt_tokens_details: { cached_tokens } });
        }
        res.end('data: [DONE]\n\n');
    } catch {
        if (!res.headersSent) res.writeHead(400);
        res.end();
    }
}).listen(16404, '127.0.0.1');
