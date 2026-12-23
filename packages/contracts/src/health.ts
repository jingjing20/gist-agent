export type HealthCheckStatus = 'ok' | 'error';

export interface DependencyHealthCheck {
    status: HealthCheckStatus;
    latencyMs: number;
    error?: string;
}

export interface ProcessHealthReport {
    status: 'ok' | 'degraded';
    process: 'api' | 'worker';
    checks: {
        postgres: DependencyHealthCheck;
        redis: DependencyHealthCheck;
    };
}

export const DEFAULT_HEALTH_PROBE_TIMEOUT_MS = 2_000;

function sanitizeHealthError(error: unknown): string {
    const raw = error instanceof Error ? error.message : String(error || 'unknown error');
    const redacted = raw
        .replace(/\b(?:redis|rediss|postgres|postgresql):\/\/[^\s]+/gi, '[redacted-url]')
        .replace(/\b(?:password|passwd|pwd|token|secret)\s*[:=]\s*[^\s,;]+/gi, '[redacted]')
        .replace(/\s+/g, ' ')
        .trim();
    return (redacted || 'unavailable').slice(0, 160);
}

async function runSingleProbe(probe: () => Promise<unknown>, timeoutMs: number): Promise<DependencyHealthCheck> {
    const startedAt = Date.now();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        const probePromise = Promise.resolve().then(() => probe());
        // Avoid unhandled rejection if the underlying probe rejects after timeout.
        void probePromise.catch(() => undefined);
        const timeoutPromise = new Promise<never>((_, reject) => {
            timer = setTimeout(() => reject(new Error(`timeout after ${timeoutMs}ms`)), timeoutMs);
            const handle = timer as unknown as { unref?: () => void };
            if (typeof handle?.unref === 'function') handle.unref();
        });
        await Promise.race([probePromise, timeoutPromise]);
        return { status: 'ok', latencyMs: Math.max(0, Date.now() - startedAt) };
    } catch (error) {
        return {
            status: 'error',
            latencyMs: Math.max(0, Date.now() - startedAt),
            error: sanitizeHealthError(error),
        };
    } finally {
        if (timer !== undefined) clearTimeout(timer);
    }
}

export async function probeProcessHealth(
    processName: 'api' | 'worker',
    probes: { postgres: () => Promise<unknown>; redis: () => Promise<unknown> },
    timeoutMs = DEFAULT_HEALTH_PROBE_TIMEOUT_MS
): Promise<ProcessHealthReport> {
    const [postgres, redis] = await Promise.all([runSingleProbe(probes.postgres, timeoutMs), runSingleProbe(probes.redis, timeoutMs)]);
    const status = postgres.status === 'ok' && redis.status === 'ok' ? 'ok' : 'degraded';
    return {
        status,
        process: processName,
        checks: { postgres, redis },
    };
}
