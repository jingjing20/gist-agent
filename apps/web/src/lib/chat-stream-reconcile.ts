import type { GenerationStatus } from '@gist/contracts';
import type { ChatMessage, Conversation, MessageBlock, SSEEvent } from '../types';

export interface GenerationState {
    id: string;
    conversationId: string;
    messageId: string;
    status: GenerationStatus;
    sequence: number;
}

export interface UserGenerationEvent extends SSEEvent {
    eventId: string;
    streamId: string;
    generationId: string;
    conversationId: string;
    messageId: string;
    sequence: number;
    ephemeral?: boolean;
    status?: GenerationStatus;
}

export interface GenerationResyncSeed {
    conversationId: string;
    messageId: string;
    status?: GenerationStatus;
}

export type GenerationHistoryResponse =
    | { mode: 'events'; events: UserGenerationEvent[]; lastSequence?: number }
    | {
          mode: 'snapshot';
          snapshot: {
              content?: string;
              blocks?: MessageBlock[];
              sequence: number;
              status: GenerationStatus;
          };
      };

export interface StreamReconcileContext {
    generations: Record<string, GenerationState>;
    conversations: Conversation[];
    applyBlock(message: ChatMessage, event: SSEEvent): void;
    fetchHistory(generationId: string, afterSequence: number): Promise<GenerationHistoryResponse | null>;
    onDone?(conversationId: string): void;
    now?(): number;
}

function getOrCreateAssistantMessage(conv: Conversation, messageId: string, now: () => number): ChatMessage {
    let message = conv.messages.find((m) => m.id === messageId);
    if (!message) {
        message = { id: messageId, role: 'assistant', content: '', blocks: [], timestamp: now() };
        conv.messages.push(message);
    }
    return message;
}

const TERMINAL_GENERATION_STATUSES: ReadonlySet<GenerationStatus> = new Set(['completed', 'failed', 'cancelled']);

export function applyGenerationEvent(ctx: StreamReconcileContext, event: UserGenerationEvent): 'applied' | 'duplicate' | 'gap' {
    const now = ctx.now ?? Date.now;
    const current = ctx.generations[event.generationId];
    if (event.ephemeral) {
        if (current && TERMINAL_GENERATION_STATUSES.has(current.status)) return 'duplicate';
        const state = current ?? {
            id: event.generationId,
            conversationId: event.conversationId,
            messageId: event.messageId,
            status: 'running' as GenerationStatus,
            sequence: 0,
        };
        if (state.status !== 'cancel_requested') state.status = 'running';
        ctx.generations[event.generationId] = state;

        const conv = ctx.conversations.find((c) => c.id === event.conversationId);
        if (!conv) return 'applied';
        const message = getOrCreateAssistantMessage(conv, event.messageId, now);
        ctx.applyBlock(message, event);
        conv.updatedAt = now();
        return 'applied';
    }
    if (current && event.sequence <= current.sequence) return 'duplicate';
    const state = current ?? {
        id: event.generationId,
        conversationId: event.conversationId,
        messageId: event.messageId,
        status: 'running' as GenerationStatus,
        sequence: 0,
    };
    if (event.sequence > state.sequence + 1) return 'gap';
    state.sequence = event.sequence;
    if (event.type === 'done') state.status = event.status ?? 'completed';
    else if (event.type === 'error') state.status = event.content === '已取消' ? 'cancelled' : 'failed';
    else if (state.status !== 'cancel_requested') state.status = 'running';
    ctx.generations[event.generationId] = state;

    const conv = ctx.conversations.find((c) => c.id === event.conversationId);
    if (!conv) return 'applied';
    const message = getOrCreateAssistantMessage(conv, event.messageId, now);
    ctx.applyBlock(message, event);
    conv.updatedAt = now();
    if (event.type === 'done') ctx.onDone?.(event.conversationId);
    return 'applied';
}

export async function resyncGeneration(ctx: StreamReconcileContext, generationId: string, seed?: GenerationResyncSeed): Promise<void> {
    const now = ctx.now ?? Date.now;
    let current = ctx.generations[generationId];
    if (!current) {
        if (!seed) return;
        current = {
            id: generationId,
            conversationId: seed.conversationId,
            messageId: seed.messageId,
            status: seed.status ?? 'running',
            sequence: 0,
        };
        ctx.generations[generationId] = current;
    }

    const history = await ctx.fetchHistory(generationId, current.sequence);
    if (!history) return;

    if (history.mode === 'events') {
        for (const event of history.events) applyGenerationEvent(ctx, event);
        return;
    }

    current.sequence = history.snapshot.sequence;
    current.status = history.snapshot.status;
    const conv = ctx.conversations.find((c) => c.id === current.conversationId);
    if (!conv) return;
    const message = getOrCreateAssistantMessage(conv, current.messageId, now);
    message.content = history.snapshot.content || '';
    message.blocks = history.snapshot.blocks || [];
}

export async function reconcileIncomingEvent(ctx: StreamReconcileContext, event: UserGenerationEvent): Promise<'applied' | 'duplicate' | 'gap'> {
    const first = applyGenerationEvent(ctx, event);
    if (first !== 'gap') return first;
    await resyncGeneration(ctx, event.generationId, {
        conversationId: event.conversationId,
        messageId: event.messageId,
    });
    return applyGenerationEvent(ctx, event);
}
