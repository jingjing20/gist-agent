const { test } = require('node:test');
const assert = require('node:assert/strict');
const {
    normalizeValue,
    inferColumnType,
    coerceValue,
    ensureUniqueColumnNames,
    prepareTableFromRawRows,
} = require('../apps/api/dist/datasource/table-import.service.js');
const { ColumnPolicyService, validateColumnPolicyUpdates } = require('../apps/api/dist/datasource/column-policy.service.js');
const { agentDatabaseConfig } = require('../packages/config/dist/index.js');

test('inferColumnType and coerceValue classify BIGINT, NUMERIC, DATE, TIMESTAMPTZ, BOOLEAN and safe TEXT fallback', () => {
    const rawRows = [
        {
            '\uFEFForder_id': '1001',
            amount: '1,234.50',
            precise_amount: '12345.678901',
            huge_int: '9223372036854775808',
            zip_code: '00123',
            order_date: '2026-01-15',
            slash_date: '2026/2/5',
            bad_date: '2026-02-30',
            created_at: '2026-01-15 08:30:00',
            excel_date: new Date(Date.UTC(2026, 0, 15, 0, 0, 0)),
            excel_ts: new Date('2026-01-15T08:30:15.000Z'),
            is_vip: 'true',
            mixed: '100',
            empty_col: '  ',
        },
        {
            '\uFEFForder_id': '1002',
            amount: '-200',
            precise_amount: '0.25',
            huge_int: '9223372036854775809',
            zip_code: '00456',
            order_date: '2026-02-28',
            slash_date: '2026/12/31',
            bad_date: '2026-03-01',
            created_at: '2026-01-16',
            excel_date: new Date(Date.UTC(2026, 1, 20, 0, 0, 0, 12)),
            excel_ts: new Date('2026-01-16T09:00:00.000Z'),
            is_vip: false,
            mixed: 'N/A',
            empty_col: null,
        },
    ];

    const prepared = prepareTableFromRawRows('订单明细', rawRows);
    const typesByName = Object.fromEntries(prepared.columns.map((c) => [c.name, c.type]));

    assert.deepEqual(typesByName, {
        order_id: 'BIGINT',
        amount: 'NUMERIC',
        precise_amount: 'NUMERIC',
        huge_int: 'NUMERIC',
        zip_code: 'TEXT',
        order_date: 'DATE',
        slash_date: 'DATE',
        bad_date: 'TEXT',
        created_at: 'TIMESTAMPTZ',
        excel_date: 'DATE',
        excel_ts: 'TIMESTAMPTZ',
        is_vip: 'BOOLEAN',
        mixed: 'TEXT',
        empty_col: 'TEXT',
    });

    assert.equal(prepared.columns[0].originalName, 'order_id');
    assert.equal(prepared.rows[0].amount, '1234.50');
    assert.equal(prepared.rows[0].precise_amount, '12345.678901');
    assert.equal(prepared.rows[0].zip_code, '00123');
    assert.equal(prepared.rows[0].slash_date, '2026-02-05');
    assert.equal(prepared.rows[1].created_at, '2026-01-16 00:00:00');
    assert.equal(prepared.rows[1].excel_date, '2026-02-20');
    assert.equal(prepared.rows[0].is_vip, true);
    assert.equal(prepared.rows[1].is_vip, false);
    assert.equal(prepared.rows[0].empty_col, null);

    // Zero itself stays BIGINT; binary 0/1 stays BIGINT rather than BOOLEAN.
    assert.equal(inferColumnType(['0', '1', null]), 'BIGINT');
    assert.equal(normalizeValue('\uFEFF\u200B 1,234.50 \u00A0'), '1234.50');
    assert.equal(coerceValue('2026-01-15T10:20:30+08:00', 'TIMESTAMPTZ'), '2026-01-15 10:20:30+08:00');
});

test('ensureUniqueColumnNames prevents secondary collisions, fixes digit-leading headers, and enforces 63 UTF-8 bytes', () => {
    const SAFE_COLUMN_NAME = /^[a-zA-Z_\u4e00-\u9fff][a-zA-Z0-9_\u4e00-\u9fff]*$/;
    const longPrefix = '一二三四五六七八九十一二三四五六七八九十甲乙丙丁';
    const raw = ['a!', 'a?', 'a_1', 'A_1', '2024金额', '   ', `${longPrefix}一`, `${longPrefix}二`, `${longPrefix}三`];
    const result = ensureUniqueColumnNames(raw);

    assert.equal(result.length, raw.length);
    assert.equal(new Set(result.map((name) => name.toLowerCase())).size, result.length);

    for (const name of result) {
        assert.match(name, SAFE_COLUMN_NAME, `Column ${name} failed SAFE_COLUMN_NAME`);
        assert.ok(Buffer.byteLength(name, 'utf8') <= 63, `Column ${name} exceeded 63 UTF-8 bytes`);
    }

    assert.equal(result[0], 'a');
    assert.equal(result[1], 'a_1');
    assert.equal(result[2], 'a_1_1');
    assert.equal(result[3], 'A_1_2');
    assert.equal(result[4], 'col_2024金额');
    assert.equal(result[5], 'col');
});

test('validateColumnPolicyUpdates enforces strict schema and access/maskType consistency', () => {
    const valid = validateColumnPolicyUpdates([
        { columnName: 'phone', access: 'mask', maskType: 'last4' },
        { columnName: 'secret', access: 'deny', maskType: null },
        { columnName: 'order_id', access: 'allow', maskType: null },
    ]);
    assert.equal(valid.length, 3);

    const invalidInputs = [
        [],
        [{ columnName: 'phone', access: 'mask', maskType: null }],
        [{ columnName: 'phone', access: 'mask', maskType: 'invalid' }],
        [{ columnName: 'secret', access: 'deny', maskType: 'redact' }],
        [{ columnName: 'order_id', access: 'allow', maskType: 'last4' }],
        [{ columnName: 'phone', access: 'allow', maskType: null, extra: 1 }],
        [
            { columnName: 'Phone', access: 'allow', maskType: null },
            { columnName: 'phone', access: 'deny', maskType: null },
        ],
    ];
    for (const input of invalidInputs) {
        assert.throws(() => validateColumnPolicyUpdates(input), (error) => error.status === 400);
    }
});

test('ColumnPolicyService enforces owner-only access and persists sparse policies cleanly', async () => {
    const executed = [];
    const stored = new Map([['phone', { column_name: 'phone', agent_access: 'mask', mask_type: 'redact' }]]);

    const makeService = ({ owner = 7, tableFound = true } = {}) => {
        const db = {
            async withTransaction(fn) {
                const tx = {
                    async query(sql) {
                        if (sql.includes('FROM datasource_table_catalog t')) {
                            return [tableFound ? [{ schema_name: 'gist_data', table_name: 'ut_1', owner }] : []];
                        }
                        if (sql.includes('FROM pg_class c')) {
                            return [
                                [
                                    { name: 'order_id', type: 'bigint', comment: '订单号' },
                                    { name: 'phone', type: 'text', comment: '手机号' },
                                    { name: 'secret', type: 'text', comment: '内部密钥' },
                                ],
                            ];
                        }
                        if (sql.includes('FROM datasource_column_policy')) {
                            return [[...stored.values()]];
                        }
                        throw new Error(`Unexpected query: ${sql}`);
                    },
                    async execute(sql, params) {
                        executed.push({ sql, params });
                        if (sql.includes('DELETE FROM datasource_column_policy')) {
                            stored.delete(params[3]);
                        } else if (sql.includes('INSERT INTO datasource_column_policy')) {
                            stored.set(params[3], { column_name: params[3], agent_access: params[5], mask_type: params[6] });
                        }
                        return [{ insertId: 0, rowCount: 1, rows: [] }];
                    },
                };
                return fn(tx);
            },
        };
        return new ColumnPolicyService(db);
    };

    // Non-owner collaborator and public local datasource (owner = null) are rejected with 403.
    await assert.rejects(makeService({ owner: 99 }).list(1, 10, 7), (error) => error.status === 403);
    await assert.rejects(makeService({ owner: null }).update(1, 10, 7, [{ columnName: 'phone', access: 'deny', maskType: null }]), (error) => error.status === 403);
    await assert.rejects(makeService({ tableFound: false }).list(1, 10, 7), (error) => error.status === 404);

    const service = makeService({ owner: 7 });
    const initial = await service.list(1, 10, 7);
    assert.deepEqual(
        initial.map((item) => [item.columnName, item.access, item.maskType]),
        [
            ['order_id', 'allow', null],
            ['phone', 'mask', 'redact'],
            ['secret', 'allow', null],
        ]
    );

    // Unknown column rejected with 400.
    await assert.rejects(service.update(1, 10, 7, [{ columnName: 'nonexistent', access: 'deny', maskType: null }]), (error) => error.status === 400);

    // Owner updates policies: allow deletes row, mask/deny upsert, suggestions cleared.
    const updated = await service.update(1, 10, 7, [
        { columnName: 'phone', access: 'allow', maskType: null },
        { columnName: 'secret', access: 'deny', maskType: null },
        { columnName: 'order_id', access: 'mask', maskType: 'hash' },
    ]);

    assert.deepEqual(
        updated.map((item) => [item.columnName, item.access, item.maskType]),
        [
            ['order_id', 'mask', 'hash'],
            ['phone', 'allow', null],
            ['secret', 'deny', null],
        ]
    );
    assert.equal(executed.some((e) => e.sql.includes('DELETE FROM datasource_column_policy') && e.params[3] === 'phone'), true);
    assert.equal(executed.some((e) => e.sql.includes('INSERT INTO datasource_column_policy') && e.params[3] === 'secret' && e.params[4] === 'restricted'), true);
    assert.equal(executed.some((e) => e.sql.includes('INSERT INTO datasource_column_policy') && e.params[3] === 'order_id' && e.params[4] === 'sensitive'), true);
    assert.equal(executed.some((e) => e.sql.includes('DELETE FROM datasource_suggestions')), true);
});

test('agentDatabaseConfig rejects partial config, shared DB_USER, and missing production credentials', () => {
    const keys = ['NODE_ENV', 'DB_USER', 'DB_PASSWORD', 'AGENT_DB_USER', 'AGENT_DB_PASSWORD'];
    const backup = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    const restore = () => {
        for (const key of keys) {
            if (backup[key] === undefined) delete process.env[key];
            else process.env[key] = backup[key];
        }
    };

    try {
        process.env.NODE_ENV = 'development';
        process.env.DB_USER = 'app_user';
        process.env.DB_PASSWORD = 'app_password';

        process.env.AGENT_DB_USER = 'reader_only';
        delete process.env.AGENT_DB_PASSWORD;
        assert.throws(() => agentDatabaseConfig(), /必须同时配置/);

        process.env.AGENT_DB_USER = 'app_user';
        process.env.AGENT_DB_PASSWORD = 'some_password';
        assert.throws(() => agentDatabaseConfig(), /不能与 DB_USER 相同/);

        delete process.env.AGENT_DB_USER;
        delete process.env.AGENT_DB_PASSWORD;
        const devFallback = agentDatabaseConfig();
        assert.equal(devFallback.user, 'app_user');

        process.env.NODE_ENV = 'production';
        assert.throws(() => agentDatabaseConfig(), /生产环境必须配置/);

        process.env.AGENT_DB_USER = 'gist_agent_reader';
        process.env.AGENT_DB_PASSWORD = 'strong_password';
        const prodConfig = agentDatabaseConfig();
        assert.equal(prodConfig.user, 'gist_agent_reader');
    } finally {
        restore();
    }
});
