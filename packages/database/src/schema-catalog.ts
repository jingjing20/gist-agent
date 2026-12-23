import type { SchemaCatalogSummaryV1, SchemaDetailV1 } from '@gist/contracts';
import { DATA_SCHEMA, getAgentVisibleCatalogTables, resolveCatalogDatasourceId, type CatalogQueryable, type QueryRow, type TableSourceType } from './index';
import { assertDatasourceAccess, queryDatasourceColumnPolicies, type AgentColumnPolicy } from './schema-access';

export interface StructuredSchemaField {
    name: string;
    type: string;
    comment: string;
    masked: boolean;
}

export interface StructuredSchemaTable {
    tableName: string;
    display_name: string;
    isUploaded: boolean;
    sourceType?: TableSourceType;
    fields: StructuredSchemaField[];
}

interface RawSchemaRow extends QueryRow {
    TABLE_NAME: string;
    TABLE_COMMENT: string;
    COLUMN_NAME: string;
    COLUMN_TYPE: string;
    COLUMN_COMMENT: string;
}

export class SchemaCatalogService {
    constructor(protected readonly db: CatalogQueryable) {}

    async assertAccess(datasourceId: number | null, userId: number): Promise<number> {
        return assertDatasourceAccess(this.db, datasourceId, userId);
    }

    async assertDatasourceAccess(datasourceId: number | null, userId: number): Promise<void> {
        await this.assertAccess(datasourceId, userId);
    }

    async getAllowedTableNames(datasourceId: number | null, userId: number): Promise<string[]> {
        const resolvedId = await this.assertAccess(datasourceId, userId);
        const catalogTables = await getAgentVisibleCatalogTables(this.db, resolvedId);
        return catalogTables.map((table) => table.table_name);
    }

    async getColumnPolicies(datasourceId: number | null, userId: number): Promise<AgentColumnPolicy[]> {
        const resolvedId = await this.assertAccess(datasourceId, userId);
        return queryDatasourceColumnPolicies(this.db, resolvedId);
    }

    private async fetchRawSchemaRows(allowedTables: string[]): Promise<RawSchemaRow[]> {
        const placeholders = allowedTables.map(() => '?').join(', ');
        const sql = `
            SELECT
                c.table_name AS "TABLE_NAME",
                COALESCE(obj_description((quote_ident(c.table_schema)||'.'||quote_ident(c.table_name))::regclass), '') AS "TABLE_COMMENT",
                c.column_name AS "COLUMN_NAME",
                c.data_type AS "COLUMN_TYPE",
                COALESCE(col_description((quote_ident(c.table_schema)||'.'||quote_ident(c.table_name))::regclass, c.ordinal_position), '') AS "COLUMN_COMMENT"
            FROM information_schema.columns c
            WHERE c.table_schema = ?
              AND c.table_name IN (${placeholders})
            ORDER BY c.table_name, c.ordinal_position
        `;
        return this.db.query<RawSchemaRow[]>(sql, [DATA_SCHEMA, ...allowedTables]);
    }

    async getStructuredSchema(datasourceId: number | null, userId: number, tableNames?: string[]): Promise<StructuredSchemaTable[]> {
        const resolvedId = await this.assertAccess(datasourceId, userId);
        const catalogTables = (await getAgentVisibleCatalogTables(this.db, resolvedId)).filter((table) => !tableNames || tableNames.includes(table.table_name));
        const allowedTables = catalogTables.map((table) => table.table_name);
        if (allowedTables.length === 0) return [];

        const catalogByName = new Map(catalogTables.map((table) => [table.table_name, table]));
        const policies = await queryDatasourceColumnPolicies(this.db, resolvedId);
        const policyByColumn = new Map(policies.map((policy) => [`${policy.tableName}.${policy.columnName}`.toLowerCase(), policy]));
        const rows = await this.fetchRawSchemaRows(allowedTables);
        const tablesMap = new Map<string, StructuredSchemaTable>();

        for (const row of rows) {
            const tableName = row.TABLE_NAME;
            const policy = policyByColumn.get(`${tableName}.${row.COLUMN_NAME}`.toLowerCase());
            if (policy?.access === 'deny') continue;

            let tableInfo = tablesMap.get(tableName);
            if (!tableInfo) {
                const catalog = catalogByName.get(tableName);
                tableInfo = {
                    tableName,
                    display_name: catalog?.display_name || row.TABLE_COMMENT || tableName,
                    isUploaded: catalog?.source_type === 'uploaded',
                    sourceType: catalog?.source_type,
                    fields: [],
                };
                tablesMap.set(tableName, tableInfo);
            }
            tableInfo.fields.push({
                name: row.COLUMN_NAME,
                type: row.COLUMN_TYPE,
                comment: row.COLUMN_COMMENT || '',
                masked: policy?.access === 'mask',
            });
        }

        return Array.from(tablesMap.values());
    }

    async getSchemaCatalogSummary(datasourceId: number | null, userId: number): Promise<SchemaCatalogSummaryV1> {
        const resolvedId = await this.assertAccess(datasourceId, userId);
        const tables = await getAgentVisibleCatalogTables(this.db, resolvedId);
        return {
            datasourceId: resolvedId,
            tables: tables.map((table) => ({
                schema: table.schema_name,
                name: table.table_name,
                displayName: table.display_name,
                ...(table.description ? { description: table.description } : {}),
            })),
        };
    }

    async getSchemaDetail(datasourceId: number | null, userId: number, tableName: string): Promise<SchemaDetailV1 | null> {
        const resolvedId = await resolveCatalogDatasourceId(this.db, datasourceId);
        if (resolvedId == null) return null;
        const tables = await this.getStructuredSchema(resolvedId, userId, [tableName]);
        const table = tables.find((candidate) => candidate.tableName === tableName);
        if (!table) return null;
        return {
            datasourceId: resolvedId,
            schema: DATA_SCHEMA,
            table: table.tableName,
            columns: table.fields.map((field) => ({
                name: field.name,
                type: field.type,
                ...(field.comment ? { description: field.comment } : {}),
                ...(field.masked ? { masked: true } : {}),
            })),
        };
    }
}
