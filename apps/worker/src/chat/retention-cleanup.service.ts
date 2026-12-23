import { Injectable, Logger, OnApplicationBootstrap, OnApplicationShutdown } from '@nestjs/common';
import { workerConfig } from '@gist/config';
import { DatabaseService } from '../database/database.service';

export const RETENTION_CLEANUP_LOCK_KEY = 'gist-agent:retention-cleanup';
export const RETENTION_CLEANUP_BATCH_SIZE = 1_000;
const INITIAL_CLEANUP_DELAY_MS = 30_000;

export interface RetentionCleanupReport {
    skipped: boolean;
    outboxDeleted: number;
    generationEventsDeleted: number;
    analysisDraftsDeleted: number;
}

/** 定期分批清理已过期且已终结的事件与草稿，避免日志表无限膨胀。 */
@Injectable()
export class RetentionCleanupService implements OnApplicationBootstrap, OnApplicationShutdown {
    private readonly logger = new Logger(RetentionCleanupService.name);
    private readonly environment = workerConfig();
    private startupTimer?: NodeJS.Timeout;
    private intervalTimer?: NodeJS.Timeout;
    private running = false;

    constructor(private readonly db: DatabaseService) {}

    onApplicationBootstrap(): void {
        this.startupTimer = setTimeout(() => void this.runScheduled(), INITIAL_CLEANUP_DELAY_MS);
        this.startupTimer.unref();
        this.intervalTimer = setInterval(() => void this.runScheduled(), this.environment.retentionCleanupIntervalMs);
        this.intervalTimer.unref();
    }

    private async runScheduled(): Promise<void> {
        if (this.running) return;
        this.running = true;
        try {
            const report = await this.cleanupOnce();
            if (!report.skipped && (report.outboxDeleted || report.generationEventsDeleted || report.analysisDraftsDeleted)) {
                this.logger.log(
                    `Retention cleanup removed outbox=${report.outboxDeleted}, generation_event=${report.generationEventsDeleted}, analysis_state_draft=${report.analysisDraftsDeleted}`
                );
            }
        } catch (error) {
            this.logger.warn(`Retention cleanup failed: ${error instanceof Error ? error.message : error}`);
        } finally {
            this.running = false;
        }
    }

    async cleanupOnce(
        retentionDays = this.environment.retentionDays,
        batchSize = RETENTION_CLEANUP_BATCH_SIZE
    ): Promise<RetentionCleanupReport> {
        const safeDays = Math.max(1, Math.floor(retentionDays));
        const safeBatch = Math.max(1, Math.floor(batchSize));

        return this.db.withTransaction(async (tx) => {
            const [lockRows] = await tx.query('SELECT pg_try_advisory_xact_lock(hashtextextended(?, 0)) AS locked', [
                RETENTION_CLEANUP_LOCK_KEY,
            ]);
            if (!lockRows[0]?.locked) {
                return { skipped: true, outboxDeleted: 0, generationEventsDeleted: 0, analysisDraftsDeleted: 0 };
            }

            const [outboxResult] = await tx.execute(
                `WITH expired AS (
                    SELECT id
                      FROM outbox_event
                     WHERE (published_at IS NOT NULL AND published_at < NOW() - (? * INTERVAL '1 day'))
                        OR (dead_lettered_at IS NOT NULL AND dead_lettered_at < NOW() - (? * INTERVAL '1 day'))
                     LIMIT ?
                 )
                 DELETE FROM outbox_event target
                  USING expired
                  WHERE target.id = expired.id`,
                [safeDays, safeDays, safeBatch]
            );

            const [eventResult] = await tx.execute(
                `WITH expired AS (
                    SELECT e.id
                      FROM generation_event e
                      JOIN generation g ON g.id = e.generation_id
                     WHERE g.status IN ('completed', 'failed', 'cancelled')
                       AND g.completed_at IS NOT NULL
                       AND g.completed_at < NOW() - (? * INTERVAL '1 day')
                     LIMIT ?
                 )
                 DELETE FROM generation_event target
                  USING expired
                  WHERE target.id = expired.id`,
                [safeDays, safeBatch]
            );

            const [draftResult] = await tx.execute(
                `WITH expired AS (
                    SELECT d.generation_id
                      FROM analysis_state_draft d
                      JOIN generation g ON g.id = d.generation_id
                     WHERE g.status IN ('completed', 'failed', 'cancelled')
                       AND g.completed_at IS NOT NULL
                       AND g.completed_at < NOW() - (? * INTERVAL '1 day')
                     LIMIT ?
                 )
                 DELETE FROM analysis_state_draft target
                  USING expired
                  WHERE target.generation_id = expired.generation_id`,
                [safeDays, safeBatch]
            );

            return {
                skipped: false,
                outboxDeleted: outboxResult.rowCount,
                generationEventsDeleted: eventResult.rowCount,
                analysisDraftsDeleted: draftResult.rowCount,
            };
        });
    }

    onApplicationShutdown(): void {
        if (this.startupTimer) clearTimeout(this.startupTimer);
        if (this.intervalTimer) clearInterval(this.intervalTimer);
    }
}
