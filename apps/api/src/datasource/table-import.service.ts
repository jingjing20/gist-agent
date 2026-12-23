import { BadRequestException, Injectable } from '@nestjs/common';
import type { ImportColumnType, ImportedColumnSummary } from '@gist/contracts';
import csvParser = require('csv-parser');
import { Readable } from 'stream';
import * as XLSX from 'xlsx';

export const MAX_FILE_ROWS = 50_000;
const PG_MAX_IDENTIFIER_BYTES = 63;
const BIGINT_MIN = -9223372036854775808n;
const BIGINT_MAX = 9223372036854775807n;

const THOUSAND_SEP_RE = /^-?\d{1,3}(,\d{3})+(\.\d+)?$/;
const LEADING_ZERO_NUMERIC_RE = /^-?0\d+(?:\.\d+)?$/;
const INTEGER_RE = /^-?\d+$/;
const NUMERIC_RE = /^-?(?:\d+\.?\d*|\.\d+)$/;
const BOOLEAN_RE = /^(?:true|false)$/i;
const DATE_ONLY_RE = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/;
const DATETIME_RE = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[ T](\d{1,2}):(\d{2})(?::(\d{2})(\.\d{1,6})?)?(Z|[+-]\d{2}:?\d{2})?$/i;

export interface TableUploadConfig {
    sheetName?: string;
    displayName: string;
}

export interface PreparedImportTable {
    displayName: string;
    columns: ImportedColumnSummary[];
    rows: Array<Record<string, unknown>>;
}

function pad2(n: number): string {
    return String(n).padStart(2, '0');
}

function isValidCalendarDate(year: number, month: number, day: number): boolean {
    if (year < 1000 || year > 9999 || month < 1 || month > 12 || day < 1 || day > 31) return false;
    const probe = new Date(Date.UTC(year, month - 1, day));
    return probe.getUTCFullYear() === year && probe.getUTCMonth() === month - 1 && probe.getUTCDate() === day;
}

function isValidTime(hour: number, minute: number, second: number): boolean {
    return hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59 && second >= 0 && second <= 59;
}

export function normalizeValue(v: unknown): unknown {
    if (v === null || v === undefined) return null;
    if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : v;
    if (typeof v === 'boolean') return v;
    if (typeof v === 'number') return Number.isFinite(v) ? v : null;
    if (typeof v === 'string') {
        let s = v.replace(/[\u200B\uFEFF\u00A0]/g, ' ').trim();
        if (s === '') return null;
        if (THOUSAND_SEP_RE.test(s)) s = s.replace(/,/g, '');
        return s;
    }
    return String(v);
}

function isBooleanValue(v: unknown): boolean {
    if (typeof v === 'boolean') return true;
    return typeof v === 'string' && BOOLEAN_RE.test(v);
}

function isBigIntValue(v: unknown): boolean {
    if (typeof v === 'number') {
        if (!Number.isFinite(v) || !Number.isInteger(v)) return false;
        const big = BigInt(v);
        return big >= BIGINT_MIN && big <= BIGINT_MAX;
    }
    if (typeof v !== 'string') return false;
    if (!INTEGER_RE.test(v) || LEADING_ZERO_NUMERIC_RE.test(v)) return false;
    const big = BigInt(v);
    return big >= BIGINT_MIN && big <= BIGINT_MAX;
}

function isNumericValue(v: unknown): boolean {
    if (typeof v === 'number') return Number.isFinite(v);
    if (typeof v !== 'string') return false;
    return NUMERIC_RE.test(v) && !LEADING_ZERO_NUMERIC_RE.test(v);
}

function formatDateObjectIfMidnight(v: Date): string | null {
    const ms = v.getTime();
    const nearestSecond = Math.round(ms / 1000) * 1000;
    // Absorb sub-50ms rounding drift from Excel serial-date floating-point conversion.
    const candidate = Math.abs(ms - nearestSecond) <= 50 ? new Date(nearestSecond) : v;
    if (candidate.getUTCHours() === 0 && candidate.getUTCMinutes() === 0 && candidate.getUTCSeconds() === 0 && candidate.getUTCMilliseconds() === 0) {
        return `${candidate.getUTCFullYear()}-${pad2(candidate.getUTCMonth() + 1)}-${pad2(candidate.getUTCDate())}`;
    }
    if (candidate.getHours() === 0 && candidate.getMinutes() === 0 && candidate.getSeconds() === 0 && candidate.getMilliseconds() === 0) {
        return `${candidate.getFullYear()}-${pad2(candidate.getMonth() + 1)}-${pad2(candidate.getDate())}`;
    }
    return null;
}

function classifyTemporal(v: unknown): 'date' | 'timestamp' | null {
    if (v instanceof Date) {
        if (Number.isNaN(v.getTime())) return null;
        return formatDateObjectIfMidnight(v) ? 'date' : 'timestamp';
    }
    if (typeof v !== 'string') return null;

    const dateMatch = DATE_ONLY_RE.exec(v);
    if (dateMatch) {
        return isValidCalendarDate(Number(dateMatch[1]), Number(dateMatch[2]), Number(dateMatch[3])) ? 'date' : null;
    }

    const dtMatch = DATETIME_RE.exec(v);
    if (dtMatch) {
        const validDate = isValidCalendarDate(Number(dtMatch[1]), Number(dtMatch[2]), Number(dtMatch[3]));
        const validTime = isValidTime(Number(dtMatch[4]), Number(dtMatch[5]), Number(dtMatch[6] ?? 0));
        return validDate && validTime ? 'timestamp' : null;
    }
    return null;
}

export function inferColumnType(values: unknown[]): ImportColumnType {
    const nonNull = values.filter((v) => v !== null && v !== undefined);
    if (nonNull.length === 0) return 'TEXT';
    if (nonNull.every(isBooleanValue)) return 'BOOLEAN';
    if (nonNull.every(isBigIntValue)) return 'BIGINT';
    if (nonNull.every(isNumericValue)) return 'NUMERIC';

    let hasTimestamp = false;
    let allTemporal = true;
    for (const v of nonNull) {
        const kind = classifyTemporal(v);
        if (!kind) {
            allTemporal = false;
            break;
        }
        if (kind === 'timestamp') hasTimestamp = true;
    }
    if (allTemporal) return hasTimestamp ? 'TIMESTAMPTZ' : 'DATE';
    return 'TEXT';
}

export function coerceValue(value: unknown, type: ImportColumnType): unknown {
    if (value === null || value === undefined) return null;
    if (type === 'BOOLEAN') {
        return typeof value === 'boolean' ? value : String(value).toLowerCase() === 'true';
    }
    if (type === 'BIGINT') {
        return typeof value === 'number' ? value : String(value);
    }
    if (type === 'NUMERIC') {
        return String(value);
    }
    if (type === 'DATE') {
        if (value instanceof Date) return formatDateObjectIfMidnight(value) ?? value.toISOString().slice(0, 10);
        const match = DATE_ONLY_RE.exec(String(value));
        if (!match) return String(value);
        return `${match[1]}-${pad2(Number(match[2]))}-${pad2(Number(match[3]))}`;
    }
    if (type === 'TIMESTAMPTZ') {
        if (value instanceof Date) return value.toISOString();
        const raw = String(value);
        const dateMatch = DATE_ONLY_RE.exec(raw);
        if (dateMatch) return `${dateMatch[1]}-${pad2(Number(dateMatch[2]))}-${pad2(Number(dateMatch[3]))} 00:00:00`;
        const dtMatch = DATETIME_RE.exec(raw);
        if (!dtMatch) return raw;
        const frac = dtMatch[7] ?? '';
        const tz = dtMatch[8] ?? '';
        return `${dtMatch[1]}-${pad2(Number(dtMatch[2]))}-${pad2(Number(dtMatch[3]))} ${pad2(Number(dtMatch[4]))}:${dtMatch[5]}:${dtMatch[6] ?? '00'}${frac}${tz}`;
    }
    return value instanceof Date ? value.toISOString() : String(value);
}

function truncateUtf8Bytes(input: string, maxBytes: number): string {
    let bytes = 0;
    let output = '';
    for (const char of input) {
        const charBytes = Buffer.byteLength(char, 'utf8');
        if (bytes + charBytes > maxBytes) break;
        output += char;
        bytes += charBytes;
    }
    return output;
}

function sanitizeColumnBase(raw: string): string {
    const cleaned = String(raw ?? '')
        .replace(/[^a-zA-Z0-9_\u4e00-\u9fff]+/g, '_')
        .replace(/^_+|_+$/g, '');
    if (!cleaned) return 'col';
    return /^[0-9]/.test(cleaned) ? `col_${cleaned}` : cleaned;
}

export function ensureUniqueColumnNames(rawNames: string[]): string[] {
    const used = new Set<string>();
    return rawNames.map((raw) => {
        const base = sanitizeColumnBase(raw);
        const initial = truncateUtf8Bytes(base, PG_MAX_IDENTIFIER_BYTES).replace(/_+$/, '') || 'col';
        if (!used.has(initial.toLowerCase())) {
            used.add(initial.toLowerCase());
            return initial;
        }
        for (let suffixNum = 1; ; suffixNum++) {
            const suffix = `_${suffixNum}`;
            const maxBaseBytes = PG_MAX_IDENTIFIER_BYTES - Buffer.byteLength(suffix, 'utf8');
            const prefix = truncateUtf8Bytes(base, maxBaseBytes).replace(/_+$/, '') || 'col';
            const candidate = `${prefix}${suffix}`;
            if (!used.has(candidate.toLowerCase())) {
                used.add(candidate.toLowerCase());
                return candidate;
            }
        }
    });
}

export function prepareTableFromRawRows(displayName: string, rawRows: Record<string, unknown>[]): PreparedImportTable {
    if (!rawRows.length) throw new BadRequestException(`表「${displayName}」不包含可上传的数据`);
    const colNames = Object.keys(rawRows[0]);
    if (!colNames.length) throw new BadRequestException(`表「${displayName}」不包含有效列`);

    const normalizedRows = rawRows.map((row) => {
        const out: Record<string, unknown> = {};
        for (const key of colNames) out[key] = normalizeValue(row[key]);
        return out;
    });

    const uniqueNames = ensureUniqueColumnNames(colNames);
    const columns: ImportedColumnSummary[] = colNames.map((colName, index) => ({
        name: uniqueNames[index],
        originalName: colName.replace(/^\uFEFF/, '').trim() || uniqueNames[index],
        type: inferColumnType(normalizedRows.map((row) => row[colName])),
    }));

    const rows = normalizedRows.map((row) => {
        const cleaned: Record<string, unknown> = {};
        colNames.forEach((orig, index) => {
            cleaned[columns[index].name] = coerceValue(row[orig], columns[index].type);
        });
        return cleaned;
    });

    return { displayName, columns, rows };
}

@Injectable()
export class TableImportService {
    parseTableConfigs(tableConfigsStr: string | undefined): TableUploadConfig[] {
        if (!tableConfigsStr) throw new BadRequestException('缺失表配置信息');
        let parsed: unknown;
        try {
            parsed = JSON.parse(tableConfigsStr);
        } catch {
            throw new BadRequestException('表配置格式错误');
        }
        if (
            !Array.isArray(parsed) ||
            parsed.some(
                (config) =>
                    !config ||
                    typeof config !== 'object' ||
                    typeof (config as TableUploadConfig).displayName !== 'string' ||
                    ((config as TableUploadConfig).sheetName !== undefined && typeof (config as TableUploadConfig).sheetName !== 'string')
            )
        ) {
            throw new BadRequestException('表配置格式错误');
        }
        if (!parsed.length) throw new BadRequestException('请选择至少一个要上传的表');
        return parsed as TableUploadConfig[];
    }

    async parseUploadedFile(file: Express.Multer.File, tableConfigsStr: string | undefined): Promise<PreparedImportTable[]> {
        if (!file) throw new BadRequestException('请上传文件');
        const tableConfigs = this.parseTableConfigs(tableConfigsStr);
        const ext = file.originalname.split('.').pop()?.toLowerCase();
        if (!['csv', 'xlsx', 'xls'].includes(ext || '')) throw new BadRequestException('仅支持 CSV / Excel 文件');

        const workbook = ext === 'xlsx' || ext === 'xls' ? XLSX.read(file.buffer, { type: 'buffer', cellDates: true }) : null;
        const prepared: PreparedImportTable[] = [];

        for (const config of tableConfigs) {
            const displayName = config.displayName.trim();
            if (!displayName) throw new BadRequestException('表名称不能为空');
            const rawRows = ext === 'csv' ? await this.readCsvRows(file.buffer) : this.readExcelSheetRows(workbook!, config.sheetName);
            prepared.push(prepareTableFromRawRows(displayName, rawRows));
        }

        if (!prepared.length) throw new BadRequestException('文件中没有可上传的数据');
        return prepared;
    }

    private readCsvRows(buffer: Buffer): Promise<Record<string, unknown>[]> {
        return new Promise((resolve, reject) => {
            const rows: Record<string, unknown>[] = [];
            const readable = Readable.from(buffer);
            const csvStream = readable.pipe(csvParser());
            csvStream
                .on('data', (row: Record<string, unknown>) => {
                    rows.push(row);
                    if (rows.length > MAX_FILE_ROWS) {
                        readable.destroy();
                        csvStream.destroy();
                        reject(new BadRequestException(`文件行数超过上限 ${MAX_FILE_ROWS} 行`));
                    }
                })
                .on('end', () => resolve(rows))
                .on('error', reject);
        });
    }

    private readExcelSheetRows(workbook: XLSX.WorkBook, requestedSheet?: string): Record<string, unknown>[] {
        const sheetName = requestedSheet || workbook.SheetNames[0];
        const sheet = workbook.Sheets[sheetName];
        if (!sheet) throw new BadRequestException(`Sheet「${sheetName}」不存在`);
        const rawRows = XLSX.utils.sheet_to_json(sheet, { defval: null, raw: true }) as Record<string, unknown>[];
        if (rawRows.length > MAX_FILE_ROWS) {
            throw new BadRequestException(`Sheet「${sheetName}」行数超过上限 ${MAX_FILE_ROWS} 行`);
        }
        return rawRows;
    }
}
