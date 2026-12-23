const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { SqlExecutor } = require('../apps/worker/dist/chat/tools/sql-executor.js');

function createExecutor({ allowedTables = ['orders', 'customers'], policies = [], queryResult = { rows: [], fields: [] }, schemaError = null } = {}) {
    let lastExecutedSql = null;
    const db = {
        async queryReadOnlyWithFields(sql) {
            lastExecutedSql = sql;
            return queryResult;
        },
    };
    const schema = {
        async getAllowedTableNames() {
            if (schemaError) throw schemaError;
            return allowedTables;
        },
        async getColumnPolicies() {
            if (schemaError) throw schemaError;
            return policies;
        },
    };
    return {
        executor: new SqlExecutor(db, schema),
        getLastSql: () => lastExecutedSql,
    };
}

test('validate accepts single SELECT and ensureLimit wraps with outer LIMIT 1001 probe', () => {
    const { executor } = createExecutor();
    const { astResult, parser } = executor.validate("SELECT order_id, amount FROM orders WHERE status = 'paid'", ['orders'], []);
    const wrapped = executor.ensureLimit(astResult, parser);
    assert.match(wrapped, /^SELECT \* FROM \(.+\) AS "__gist_result" LIMIT 1001$/);
});

test('validate rejects multi-statement, write queries, CTE writes, and SELECT INTO', () => {
    const { executor } = createExecutor();
    const rejected = [
        'SELECT 1 FROM orders; DROP TABLE orders',
        'DELETE FROM orders WHERE order_id = 1',
        "UPDATE orders SET status = 'paid'",
        'INSERT INTO orders (order_id) VALUES (1)',
        'WITH removed AS (DELETE FROM orders) SELECT * FROM removed',
        "WITH updated AS (UPDATE orders SET status = 'paid') SELECT * FROM updated",
        'SELECT order_id INTO backup_orders FROM orders',
    ];
    for (const sql of rejected) {
        assert.throws(
            () => executor.validate(sql, ['orders'], []),
            (error) => error.code === 'SQL_SECURITY_REJECTED',
            `Expected SQL_SECURITY_REJECTED for: ${sql}`
        );
    }

    for (const unparseable of [
        'WITH removed AS (DELETE FROM orders RETURNING order_id) SELECT * FROM removed',
        'SELECT order_id FROM orders FOR UPDATE',
    ]) {
        assert.throws(
            () => executor.validate(unparseable, ['orders'], []),
            (error) => error.code === 'SQL_VALIDATION_FAILED',
            `Expected SQL_VALIDATION_FAILED for: ${unparseable}`
        );
    }
});

test('validate rejects forbidden PostgreSQL functions', () => {
    const { executor } = createExecutor();
    const rejected = [
        "SELECT pg_read_file('/etc/passwd') FROM orders",
        "SELECT set_config('search_path', 'pg_catalog', false) FROM orders",
        'SELECT pg_terminate_backend(123) FROM orders',
    ];
    for (const sql of rejected) {
        assert.throws(
            () => executor.validate(sql, ['orders'], []),
            (error) => error.code === 'SQL_SECURITY_REJECTED'
        );
    }
});

test('validate enforces table whitelist, isolates gist_data schema, and permits CTE names', () => {
    const { executor } = createExecutor();

    assert.throws(
        () => executor.validate('SELECT id FROM app_user', ['orders'], []),
        (error) => error.code === 'SQL_SECURITY_REJECTED'
    );
    assert.throws(
        () => executor.validate('SELECT id FROM public.app_user', ['orders'], []),
        (error) => error.code === 'SQL_SECURITY_REJECTED'
    );
    assert.throws(
        () => executor.validate('SELECT order_id FROM public.orders', ['orders'], []),
        (error) => error.code === 'SQL_SECURITY_REJECTED'
    );
    assert.throws(
        () => executor.validate('SELECT tablename FROM pg_catalog.pg_tables', ['orders'], []),
        (error) => error.code === 'SQL_SECURITY_REJECTED'
    );

    const explicitDataSchema = executor.validate('SELECT order_id, amount FROM gist_data.orders', ['orders'], []);
    assert.ok(explicitDataSchema.astResult);

    const valid = executor.validate(
        'WITH daily AS (SELECT order_id, amount FROM orders) SELECT COUNT(*) AS cnt FROM daily',
        ['orders'],
        []
    );
    assert.ok(valid.astResult);
});

test('validate enforces deny column policy including SELECT * and whole-row aliases', () => {
    const { executor } = createExecutor();
    const policies = [{ tableName: 'orders', columnName: 'secret_token', access: 'deny', maskType: null }];

    const rejected = [
        'SELECT order_id, secret_token FROM orders',
        'SELECT * FROM orders',
        'SELECT o FROM orders o',
    ];
    for (const sql of rejected) {
        assert.throws(
            () => executor.validate(sql, ['orders'], policies),
            (error) => error.code === 'SQL_SECURITY_REJECTED',
            `Expected SQL_SECURITY_REJECTED for: ${sql}`
        );
    }

    const allowed = executor.validate('SELECT order_id, amount FROM orders', ['orders'], policies);
    assert.equal(allowed.outputMasks.size, 0);
});

test('validate blocks derived or filtered usage of masked columns', () => {
    const { executor } = createExecutor();
    const policies = [{ tableName: 'customers', columnName: 'phone', access: 'mask', maskType: 'last4' }];

    const rejected = [
        'SELECT LEFT(phone, 3) FROM customers',
        "SELECT id, phone FROM customers WHERE phone = '13800138000'",
        'SELECT id, phone FROM customers ORDER BY phone',
        'SELECT id, phone FROM customers ORDER BY 2',
        'SELECT DISTINCT phone FROM customers',
        'SELECT phone, COUNT(*) FROM customers GROUP BY phone',
        'WITH c AS (SELECT id, phone FROM customers) SELECT id, phone FROM c',
    ];
    for (const sql of rejected) {
        assert.throws(
            () => executor.validate(sql, ['customers'], policies),
            (error) => error.code === 'SQL_SECURITY_REJECTED',
            `Expected SQL_SECURITY_REJECTED for: ${sql}`
        );
    }
});

test('execute applies last4, hash, and redact masks and normalizes column types', async () => {
    const policies = [
        { tableName: 'customers', columnName: 'phone', access: 'mask', maskType: 'last4' },
        { tableName: 'customers', columnName: 'email', access: 'mask', maskType: 'hash' },
        { tableName: 'customers', columnName: 'id_card', access: 'mask', maskType: 'redact' },
    ];
    const createdAt = new Date('2026-01-15T08:00:00.000Z');
    const { executor, getLastSql } = createExecutor({
        allowedTables: ['customers'],
        policies,
        queryResult: {
            fields: [
                { name: 'id', dataTypeID: 23 },
                { name: 'amount', dataTypeID: 1700 },
                { name: 'huge_id', dataTypeID: 20 },
                { name: 'created_at', dataTypeID: 1184 },
                { name: 'phone', dataTypeID: 25 },
                { name: 'email', dataTypeID: 25 },
                { name: 'id_card', dataTypeID: 25 },
            ],
            rows: [
                {
                    id: '42',
                    amount: '125.50',
                    huge_id: '9007199254740993123',
                    created_at: createdAt,
                    phone: '13800135678',
                    email: 'alice@example.com',
                    id_card: '110101199001011234',
                },
                {
                    id: '43',
                    amount: '0',
                    huge_id: '9007199254740993124',
                    created_at: null,
                    phone: null,
                    email: 'bob@example.com',
                    id_card: '110101199001019999',
                },
            ],
        },
    });

    const result = await executor.execute('SELECT id, amount, huge_id, created_at, phone, email, id_card FROM customers', 1, 7);
    assert.match(getLastSql(), /LIMIT 1001$/);
    assert.equal(result.rowCount, 2);
    assert.equal(result.isLimited, false);
    assert.equal(result.rows[0].id, 42);
    assert.equal(result.rows[0].amount, 125.5);
    assert.equal(result.rows[0].huge_id, '9007199254740993123');
    assert.equal(result.rows[0].created_at, '2026-01-15T08:00:00.000Z');
    assert.equal(result.rows[0].phone, '***5678');
    assert.equal(result.rows[0].email, createHash('sha256').update('alice@example.com').digest('hex').slice(0, 12));
    assert.equal(result.rows[0].id_card, '[REDACTED]');
    assert.equal(result.rows[1].phone, null);
    assert.deepEqual(
        result.columns.map((c) => [c.name, c.type]),
        [
            ['id', 'number'],
            ['amount', 'number'],
            ['huge_id', 'unknown'],
            ['created_at', 'date'],
            ['phone', 'string'],
            ['email', 'string'],
            ['id_card', 'string'],
        ]
    );
});

test('execute maps datasource access changes and missing userId to DATASOURCE_ACCESS_CHANGED', async () => {
    const { executor: noUserExecutor } = createExecutor();
    await assert.rejects(
        noUserExecutor.execute('SELECT 1 FROM orders', 1, undefined),
        (error) => error.code === 'DATASOURCE_ACCESS_CHANGED'
    );

    const { executor: revokedExecutor } = createExecutor({
        schemaError: new Error('DATASOURCE_ACCESS_CHANGED: 数据源权限已被撤销'),
    });
    await assert.rejects(
        revokedExecutor.execute('SELECT 1 FROM orders', 1, 7),
        (error) => error.code === 'DATASOURCE_ACCESS_CHANGED' && error.message === '数据源权限已被撤销'
    );
});

test('execute detects truncation via 1001-row probe without misclassifying inner LIMIT N queries', async () => {
    const top5Rows = Array.from({ length: 5 }, (_, i) => ({ channel: `ch_${i}`, total: String((i + 1) * 100) }));
    const { executor: top5Executor, getLastSql } = createExecutor({
        allowedTables: ['orders'],
        queryResult: {
            fields: [
                { name: 'channel', dataTypeID: 25 },
                { name: 'total', dataTypeID: 1700 },
            ],
            rows: top5Rows,
        },
    });
    const top5 = await top5Executor.execute('SELECT channel, SUM(amount) AS total FROM orders GROUP BY channel ORDER BY total DESC LIMIT 5', 1, 7);
    assert.match(getLastSql(), /LIMIT 1001$/);
    assert.equal(top5.rowCount, 5);
    assert.equal(top5.isLimited, false);

    const exact1000 = await createExecutor({
        allowedTables: ['orders'],
        queryResult: {
            fields: [{ name: 'id', dataTypeID: 23 }],
            rows: Array.from({ length: 1000 }, (_, i) => ({ id: i + 1 })),
        },
    }).executor.execute('SELECT id FROM orders', 1, 7);
    assert.equal(exact1000.rowCount, 1000);
    assert.equal(exact1000.isLimited, false);

    const truncated1001 = await createExecutor({
        allowedTables: ['orders'],
        queryResult: {
            fields: [{ name: 'id', dataTypeID: 23 }],
            rows: Array.from({ length: 1001 }, (_, i) => ({ id: i + 1 })),
        },
    }).executor.execute('SELECT id FROM orders', 1, 7);
    assert.equal(truncated1001.rowCount, 1000);
    assert.equal(truncated1001.isLimited, true);
    assert.equal(truncated1001.rows[999].id, 1000);
});
