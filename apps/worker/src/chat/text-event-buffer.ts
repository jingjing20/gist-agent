import type { SSEEvent } from './tools/base-tool';

const TEXT_CHUNK_COALESCE_MS = 32;

/** Coalesce token fragments within a short window; never cross tool boundaries. */
export class TextEventBuffer {
    private pending: SSEEvent | undefined;
    private timer: ReturnType<typeof setTimeout> | undefined;

    constructor(private readonly publish: (event: SSEEvent) => void) {}

    send(event: SSEEvent): void {
        if (event.type !== 'text_chunk') {
            this.flush();
            this.publish(event);
            return;
        }
        if (this.pending) this.pending.content = String(this.pending.content || '') + String(event.content || '');
        else this.pending = { ...event };
        if (this.timer === undefined) this.timer = setTimeout(() => this.flush(), TEXT_CHUNK_COALESCE_MS);
    }

    flush(): void {
        clearTimeout(this.timer);
        this.timer = undefined;
        const event = this.pending;
        this.pending = undefined;
        if (event) this.publish(event);
    }
}
