export type ImportColumnType = 'BIGINT' | 'NUMERIC' | 'DATE' | 'TIMESTAMPTZ' | 'BOOLEAN' | 'TEXT';

export interface ImportedColumnSummary {
    name: string;
    originalName: string;
    type: ImportColumnType;
}

export type ColumnAgentAccess = 'allow' | 'mask' | 'deny';
export type ColumnMaskType = 'redact' | 'last4' | 'hash';

export interface TableColumnPolicyItem {
    columnName: string;
    columnType: string;
    comment: string;
    access: ColumnAgentAccess;
    maskType: ColumnMaskType | null;
}

export interface ColumnPolicyUpdateInput {
    columnName: string;
    access: ColumnAgentAccess;
    maskType: ColumnMaskType | null;
}
