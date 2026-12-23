import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { probeProcessHealth, type ProcessHealthReport } from '@gist/contracts';
import { DatabaseService } from './database/database.service';
import { GenerationReliabilityService } from './chat/generation-reliability.service';

@Controller('health')
export class HealthController {
    constructor(
        private readonly db: DatabaseService,
        private readonly reliability: GenerationReliabilityService
    ) {}

    @Get()
    async health(): Promise<ProcessHealthReport> {
        const report = await probeProcessHealth('worker', {
            postgres: () => this.db.query('SELECT 1'),
            redis: () => this.reliability.ping(),
        });
        if (report.status !== 'ok') {
            throw new ServiceUnavailableException(report);
        }
        return report;
    }
}
