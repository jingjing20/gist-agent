<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import type { ColumnAgentAccess, ColumnMaskType, TableColumnPolicyItem } from '@gist/contracts';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Select, SelectContent, SelectGroup, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { apiFetch } from '../../api';
import { useDataSourceStore, type DataSourceTable } from '../../stores/datasource';

const props = defineProps<{ table: DataSourceTable | null }>();
const emit = defineEmits<{ close: []; saved: [] }>();
const store = useDataSourceStore();

const items = ref<TableColumnPolicyItem[]>([]);
const initialSnapshot = ref('');
const loading = ref(false);
const saving = ref(false);
const error = ref('');
const notice = ref('');
let epoch = 0;

const endpoint = () => `/datasources/${props.table!.datasource_id}/tables/${props.table!.id}/column-policies`;
const serializePolicies = (list: TableColumnPolicyItem[]) =>
    JSON.stringify(list.map((item) => ({ columnName: item.columnName, access: item.access, maskType: item.access === 'mask' ? item.maskType : null })));

const hasChanges = computed(() => serializePolicies(items.value) !== initialSnapshot.value);

async function request<T>(method: 'GET' | 'PUT', body?: unknown): Promise<T> {
    const response = await apiFetch(endpoint(), { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const data = await response.json();
    if (!response.ok) throw new Error(data.message || '操作失败，请重试');
    return data;
}

watch(
    () => props.table,
    async (table) => {
        const current = ++epoch;
        items.value = [];
        initialSnapshot.value = '';
        error.value = '';
        notice.value = '';
        if (!table) return;
        loading.value = true;
        try {
            const result = await request<TableColumnPolicyItem[]>('GET');
            if (current !== epoch) return;
            items.value = result;
            initialSnapshot.value = serializePolicies(result);
        } catch (e) {
            if (current === epoch) error.value = (e as Error).message;
        } finally {
            if (current === epoch) loading.value = false;
        }
    },
    { immediate: true }
);

function setAccess(item: TableColumnPolicyItem, value: unknown) {
    const next = String(value) as ColumnAgentAccess;
    item.access = next;
    item.maskType = next === 'mask' ? item.maskType || 'redact' : null;
    notice.value = '';
}

function setMaskType(item: TableColumnPolicyItem, value: unknown) {
    item.maskType = String(value) as ColumnMaskType;
    notice.value = '';
}

async function save() {
    if (!props.table || saving.value || !items.value.length) return;
    saving.value = true;
    error.value = '';
    notice.value = '';
    try {
        const policies = items.value.map((item) => ({
            columnName: item.columnName,
            access: item.access,
            maskType: item.access === 'mask' ? item.maskType || 'redact' : null,
        }));
        const updated = await request<TableColumnPolicyItem[]>('PUT', { policies });
        items.value = updated;
        initialSnapshot.value = serializePolicies(updated);
        store.invalidateSuggestions(props.table.datasource_id);
        notice.value = '列访问策略已保存并立即生效。';
        emit('saved');
    } catch (e) {
        error.value = (e as Error).message;
    } finally {
        saving.value = false;
    }
}

function close() {
    if (saving.value) return;
    emit('close');
}
</script>

<template>
    <Dialog :open="!!table" @update:open="(open) => !open && close()">
        <DialogContent class="sm:max-w-4xl" :show-close-button="!saving">
            <DialogHeader>
                <DialogTitle>列访问策略：{{ table?.display_name }}</DialogTitle>
                <DialogDescription>
                    控制 Agent 对各字段的可见与查询权限。设为「禁止」的字段不会暴露给模型；设为「脱敏」的字段仅允许直接查询返回并在输出层脱敏。
                </DialogDescription>
            </DialogHeader>
            <p v-if="error" role="alert" class="text-sm text-destructive">{{ error }}</p>
            <p v-if="notice" role="status" class="text-sm text-muted-foreground">{{ notice }}</p>
            <p v-if="loading" class="py-6 text-sm text-muted-foreground">加载中...</p>
            <div v-else class="max-h-[60vh] overflow-auto">
                <Table>
                    <TableHeader>
                        <TableRow>
                            <TableHead>字段</TableHead>
                            <TableHead>类型</TableHead>
                            <TableHead>注释</TableHead>
                            <TableHead class="w-36">访问权限</TableHead>
                            <TableHead class="w-40">脱敏方式</TableHead>
                        </TableRow>
                    </TableHeader>
                    <TableBody>
                        <TableRow v-for="item in items" :key="item.columnName">
                            <TableCell class="font-medium">{{ item.columnName }}</TableCell>
                            <TableCell class="text-xs text-muted-foreground">{{ item.columnType }}</TableCell>
                            <TableCell class="whitespace-normal text-muted-foreground">{{ item.comment || '—' }}</TableCell>
                            <TableCell>
                                <Select :model-value="item.access" :disabled="saving" @update:model-value="(value) => setAccess(item, value)">
                                    <SelectTrigger class="w-full" size="sm"><SelectValue /></SelectTrigger>
                                    <SelectContent>
                                        <SelectGroup>
                                            <SelectItem value="allow">允许</SelectItem>
                                            <SelectItem value="mask">脱敏</SelectItem>
                                            <SelectItem value="deny">禁止</SelectItem>
                                        </SelectGroup>
                                    </SelectContent>
                                </Select>
                            </TableCell>
                            <TableCell>
                                <Select
                                    v-if="item.access === 'mask'"
                                    :model-value="item.maskType || 'redact'"
                                    :disabled="saving"
                                    @update:model-value="(value) => setMaskType(item, value)"
                                >
                                    <SelectTrigger class="w-full" size="sm"><SelectValue /></SelectTrigger>
                                    <SelectContent>
                                        <SelectGroup>
                                            <SelectItem value="redact">掩码 ([REDACTED])</SelectItem>
                                            <SelectItem value="last4">保留后 4 位</SelectItem>
                                            <SelectItem value="hash">哈希摘要</SelectItem>
                                        </SelectGroup>
                                    </SelectContent>
                                </Select>
                                <span v-else class="text-xs text-muted-foreground">—</span>
                            </TableCell>
                        </TableRow>
                    </TableBody>
                </Table>
            </div>
            <DialogFooter>
                <Button variant="ghost" :disabled="saving" @click="close">关闭</Button>
                <Button :disabled="loading || saving || !hasChanges" @click="save">{{ saving ? '保存中…' : '保存策略' }}</Button>
            </DialogFooter>
        </DialogContent>
    </Dialog>
</template>
