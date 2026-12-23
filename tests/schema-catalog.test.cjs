const { test } = require('node:test');
const assert = require('node:assert/strict');
const { SchemaCatalogService } = require('../packages/database/dist/index.js');
const { SchemaService: ApiSchemaService } = require('../apps/api/dist/database/schema.service.js');
const { SchemaService: WorkerSchemaService } = require('../apps/worker/dist/database/schema.service.js');

function createStubDb(fixture = {}) {
    const queries = [];
    const {
        localDatasourceId = 1,
        allowed = true,
        catalogTables = [
            {
                id: 10,
                datasource_id: 1,
                schema_name: 'gist_data',
                table_name: 'orders',
                display_name: '订单表',
                description: '电商订单明细',
                source_type: 'uploaded',
                is_agent_visible: true,
                created_by: 7,
                created_at: '2026-01-01T00:00:00.000Z',
            },
        ],
        policies = [],
        schemaRows = [
            { TABLE_NAME: 'orders', TABLE_COMMENT: '订单注释', COLUMN_NAME: 'order_id', COLUMN_TYPE: 'bigint', COLUMN_COMMENT: '订单号' },
            { TABLE_NAME: 'orders', TABLE_COMMENT: '订单注释', COLUMN_NAME: 'phone', COLUMN_TYPE: 'text', COLUMN_COMMENT: '手机号' },
            { TABLE_NAME: 'orders', TABLE_COMMENT: '订单注释', COLUMN_NAME: 'secret_token', COLUMN_TYPE: 'text', COLUMN_COMMENT: '敏感令牌' },
        ],
    } = fixture;

    return {
        queries,
        async query(sql, params = []) {
            queries.push({ sql, params });
            if (sql.includes('SELECT id FROM data_source WHERE is_local = 1')) {
                return localDatasourceId == null ? [] : [{ id: localDatasourceId }];
            }
            if (sql.includes('SELECT 1 FROM data_source d LEFT JOIN datasource_permission')) {
                return allowed ? [{ '?column?': 1 }] : [];
            }
            if (sql.includes('FROM datasource_table_catalog')) {
                return catalogTables;
            }
            if (sql.includes('FROM datasource_column_policy')) {
                return policies;
            }
            if (sql.includes('FROM information_schema.columns')) {
                assert.equal(params[0], 'gist_data');
                const requested = new Set(params.slice(1));
                return schemaRows.filter((row) => requested.has(row.TABLE_NAME));
            }
            throw new Error(`Unexpected SQL in stub: ${sql}`);
        },
    };
}

test('SchemaCatalogService filters deny columns and marks mask columns case-insensitively', async () => {
    const db = createStubDb({
        policies: [
            { table_name: 'ORDERS', column_name: 'Secret_Token', agent_access: 'deny', mask_type: null },
            { table_name: 'Orders', column_name: 'PHONE', agent_access: 'mask', mask_type: 'last4' },
        ],
    });
    const service = new SchemaCatalogService(db);
    const tables = await service.getStructuredSchema(1, 7);

    assert.equal(tables.length, 1);
    assert.equal(tables[0].tableName, 'orders');
    assert.equal(tables[0].display_name, '订单表');
    assert.equal(tables[0].isUploaded, true);
    assert.equal(tables[0].sourceType, 'uploaded');
    assert.deepEqual(
        tables[0].fields.map((field) => ({ name: field.name, masked: field.masked })),
        [
            { name: 'order_id', masked: false },
            { name: 'phone', masked: true },
        ]
    );
});

test('SchemaCatalogService returns empty array without querying information_schema when no visible tables exist', async () => {
    const db = createStubDb({ catalogTables: [] });
    const service = new SchemaCatalogService(db);

    assert.deepEqual(await service.getStructuredSchema(1, 7), []);
    assert.equal(
        db.queries.some((entry) => entry.sql.includes('information_schema.columns')),
        false
    );
});

test('SchemaCatalogService builds catalog summary and table detail while respecting deny and mask policies', async () => {
    const db = createStubDb({
        policies: [
            { table_name: 'orders', column_name: 'secret_token', agent_access: 'deny', mask_type: null },
            { table_name: 'ORDERS', column_name: 'Phone', agent_access: 'mask', mask_type: 'last4' },
        ],
    });
    const service = new SchemaCatalogService(db);

    const summary = await service.getSchemaCatalogSummary(null, 7);
    assert.deepEqual(summary, {
        datasourceId: 1,
        tables: [{ schema: 'gist_data', name: 'orders', displayName: '订单表', description: '电商订单明细' }],
    });

    const detail = await service.getSchemaDetail(null, 7, 'orders');
    assert.deepEqual(detail, {
        datasourceId: 1,
        schema: 'gist_data',
        table: 'orders',
        columns: [
            { name: 'order_id', type: 'bigint', description: '订单号' },
            { name: 'phone', type: 'text', description: '手机号', masked: true },
        ],
    });

    assert.equal(await service.getSchemaDetail(1, 7, 'missing_table'), null);
});

test('SchemaCatalogService rejects unauthorized access and missing local datasource', async () => {
    const deniedService = new SchemaCatalogService(createStubDb({ allowed: false }));
    await assert.rejects(deniedService.getStructuredSchema(1, 7), /DATASOURCE_ACCESS_CHANGED:/);

    const missingService = new SchemaCatalogService(createStubDb({ localDatasourceId: null }));
    await assert.rejects(missingService.getAllowedTableNames(null, 7), /DATASOURCE_ACCESS_CHANGED:/);
    assert.equal(await missingService.getSchemaDetail(null, 7, 'orders'), null);
});

test('API SchemaService maps access denial to ForbiddenException while Worker SchemaService preserves error', async () => {
    const apiSchema = new ApiSchemaService(createStubDb({ allowed: false }));
    await assert.rejects(apiSchema.getStructuredSchema(1, 7), (error) => {
        assert.equal(error.status, 403);
        assert.equal(error.message, '无权访问此数据源');
        return true;
    });
    await assert.rejects(apiSchema.getColumnPolicies(1, 7), (error) => {
        assert.equal(error.status, 403);
        return true;
    });

    const workerSchema = new WorkerSchemaService(createStubDb({ allowed: false }));
    await assert.rejects(workerSchema.getStructuredSchema(1, 7), /DATASOURCE_ACCESS_CHANGED:/);
});
