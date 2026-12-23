import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from '@nestjs/common';
import type { ColumnAgentAccess, ColumnMaskType, ColumnPolicyUpdateInput, TableColumnPolicyItem } from '@gist/contracts';
import { DatabaseService, type TransactionConnection } from '../database/database.service';

interface TableIdentity {
    schema_name: string;
    table_name: string;
}

const VALID_ACCESS = new Set<ColumnAgentAccess>(['allow', 'mask', 'deny']);
const VALID_MASK_TYPES = new Set<ColumnMaskType>(['redact', 'last4', 'hash']);
const ALLOWED_KEYS = new Set(['columnName', 'access', 'maskType']);

export function validateColumnPolicyUpdates(value: unknown): ColumnPolicyUpdateInput[] {
    if (!Array.isArray(value) || value.length === 0 || value.length > 500) {
        throw new BadRequestException('请提供 1–500 条有效的列访问策略');
    }
    const seen = new Set<string>();
    return value.map((item) => {
        if (!item || typeof item !== 'object' || Array.isArray(item)) {
            throw new BadRequestException('列访问策略项格式错误');
        }
        const record = item as Record<string, unknown>;
        if (Object.keys(record).some((key) => !ALLOWED_KEYS.has(key))) {
            throw new BadRequestException('列访问策略包含不支持的字段');
        }
        const columnName = record.columnName;
        const access = record.access as ColumnAgentAccess;
        const maskType = record.maskType as ColumnMaskType | null;

        if (typeof columnName !== 'string' || !columnName.trim() || columnName.includes('\0')) {
            throw new BadRequestException('列名无效');
        }
        const key = columnName.toLowerCase();
        if (seen.has(key)) {
            throw new BadRequestException(`列名 ${columnName} 重复`);
        }
        seen.add(key);

        if (!VALID_ACCESS.has(access)) {
            throw new BadRequestException(`字段 ${columnName} 的访问级别无效`);
        }
        if (access === 'mask') {
            if (!maskType || !VALID_MASK_TYPES.has(maskType)) {
                throw new BadRequestException(`脱敏字段 ${columnName} 必须指定有效的脱敏方式（redact/last4/hash）`);
            }
        } else if (maskType !== null) {
            throw new BadRequestException(`非脱敏字段 ${columnName} 的 maskType 必须为 null`);
        }

        return { columnName, access, maskType };
    });
}

@Injectable()
export class ColumnPolicyService {
    constructor(private readonly db: DatabaseService) {}

    private async assertOwnerTable(tx: TransactionConnection, datasourceId: number, tableId: number, userId: number): Promise<TableIdentity> {
        const [rows] = await tx.query(
            `SELECT t.schema_name, t.table_name, d.created_by AS owner
             FROM datasource_table_catalog t
             JOIN data_source d ON d.id = t.datasource_id
             WHERE t.id = ? AND t.datasource_id = ?
             FOR UPDATE OF t, d`,
            [tableId, datasourceId]
        );
        if (!rows.length) throw new NotFoundException('数据表不存在');
        const owner = rows[0].owner;
        if (owner == null || Number(owner) !== userId) {
            throw new ForbiddenException('仅数据源创建者可管理列访问策略');
        }
        return { schema_name: String(rows[0].schema_name), table_name: String(rows[0].table_name) };
    }

    private async loadTablePolicies(tx: TransactionConnection, datasourceId: number, table: TableIdentity): Promise<TableColumnPolicyItem[]> {
        const [columns] = await tx.query(
            `SELECT a.attname AS name, format_type(a.atttypid, a.atttypmod) AS type,
                    COALESCE(col_description(c.oid, a.attnum), '') AS comment
             FROM pg_class c
             JOIN pg_namespace n ON n.oid = c.relnamespace
             JOIN pg_attribute a ON a.attrelid = c.oid
             WHERE n.nspname = ? AND c.relname = ? AND a.attnum > 0 AND NOT a.attisdropped
             ORDER BY a.attnum`,
            [table.schema_name, table.table_name]
        );
        const [policies] = await tx.query(
            `SELECT column_name, agent_access, mask_type
             FROM datasource_column_policy
             WHERE datasource_id = ? AND schema_name = ? AND table_name = ?`,
            [datasourceId, table.schema_name, table.table_name]
        );
        const byColumn = new Map<string, { access: ColumnAgentAccess; maskType: ColumnMaskType | null }>(
            policies.map((row) => [
                String(row.column_name).toLowerCase(),
                { access: row.agent_access as ColumnAgentAccess, maskType: (row.mask_type ?? null) as ColumnMaskType | null },
            ])
        );

        return columns.map((col) => {
            const name = String(col.name);
            const matched = byColumn.get(name.toLowerCase());
            return {
                columnName: name,
                columnType: String(col.type),
                comment: String(col.comment ?? ''),
                access: matched?.access ?? 'allow',
                maskType: matched?.access === 'mask' ? matched.maskType : null,
            };
        });
    }

    async list(datasourceId: number, tableId: number, userId: number): Promise<TableColumnPolicyItem[]> {
        return this.db.withTransaction(async (tx) => {
            const table = await this.assertOwnerTable(tx, datasourceId, tableId, userId);
            return this.loadTablePolicies(tx, datasourceId, table);
        });
    }

    async update(datasourceId: number, tableId: number, userId: number, value: unknown): Promise<TableColumnPolicyItem[]> {
        const updates = validateColumnPolicyUpdates(value);
        return this.db.withTransaction(async (tx) => {
            const table = await this.assertOwnerTable(tx, datasourceId, tableId, userId);
            const existing = await this.loadTablePolicies(tx, datasourceId, table);
            const validColumns = new Set(existing.map((col) => col.columnName));

            for (const item of updates) {
                if (!validColumns.has(item.columnName)) {
                    throw new BadRequestException(`字段 ${item.columnName} 不存在`);
                }
            }

            for (const item of updates) {
                if (item.access === 'allow') {
                    await tx.execute(
                        `DELETE FROM datasource_column_policy
                         WHERE datasource_id = ? AND schema_name = ? AND table_name = ? AND column_name = ?`,
                        [datasourceId, table.schema_name, table.table_name, item.columnName]
                    );
                    continue;
                }
                const classification = item.access === 'deny' ? 'restricted' : 'sensitive';
                await tx.execute(
                    `INSERT INTO datasource_column_policy
                        (datasource_id, schema_name, table_name, column_name, classification, agent_access, mask_type, updated_at)
                     VALUES (?, ?, ?, ?, ?, ?, ?, NOW())
                     ON CONFLICT (datasource_id, schema_name, table_name, column_name)
                     DO UPDATE SET
                        classification = EXCLUDED.classification,
                        agent_access = EXCLUDED.agent_access,
                        mask_type = EXCLUDED.mask_type,
                        updated_at = NOW()`,
                    [datasourceId, table.schema_name, table.table_name, item.columnName, classification, item.access, item.maskType]
                );
            }

            await tx.execute('DELETE FROM datasource_suggestions WHERE datasource_id = ?', [datasourceId]);
            return this.loadTablePolicies(tx, datasourceId, table);
        });
    }
}
