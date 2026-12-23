import type { SSEEvent } from '../chat/tools/base-tool';

export function shouldEmitBlockEvent(event: SSEEvent): boolean {
    return !(event.type === 'table' && !event.display);
}

/** Fold an emitted SSE event into the persisted message blocks array in place. */
export function reduceBlockEvent(blocks: SSEEvent[], event: SSEEvent): SSEEvent[] {
    if (!shouldEmitBlockEvent(event)) return blocks;
    if (event.type === 'text_chunk') {
        const last = blocks.at(-1);
        if (last?.type === 'text' && !last.analysis) last.content = String(last.content || '') + String(event.content || '');
        else blocks.push({ type: 'text', content: event.content || '' });
        return blocks;
    }
    if (event.type === 'analysis_activity' && event.activity && typeof event.activity === 'object') {
        const id = String((event.activity as { id?: unknown }).id ?? '');
        const index = blocks.findIndex((block) => block.type === 'analysis_activity' && String((block.activity as { id?: unknown } | undefined)?.id ?? '') === id);
        if (index >= 0) blocks[index] = event;
        else blocks.push(event);
        return blocks;
    }
    if (event.type === 'analysis_activity_remove') {
        const targetId = String(event.activityId ?? '');
        const index = blocks.findIndex((block) => block.type === 'analysis_activity' && String((block.activity as { id?: unknown } | undefined)?.id ?? '') === targetId);
        if (index >= 0) blocks.splice(index, 1);
        return blocks;
    }
    if (event.type === 'log_remove' || event.type === 'log_update') {
        const index = blocks.findIndex((block) => block.type === 'log' && block.title === event.title && String(block.content ?? '').startsWith('正在'));
        if (index >= 0) {
            if (event.type === 'log_remove') blocks.splice(index, 1);
            else blocks[index] = { ...event, type: 'log' };
        }
        return blocks;
    }
    blocks.push(event);
    return blocks;
}
