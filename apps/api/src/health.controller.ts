import { Controller, Get, ServiceUnavailableException } from '@nestjs/common';
import { probeProcessHealth, type ProcessHealthReport } from '@gist/contracts';
import { Public } from './auth/public.decorator';
import { DatabaseService } from './database/database.service';
import { GenerationService } from './chat/generation.service';

@Public()
@Controller('health')
export class HealthController {
    constructor(
        private readonly db: DatabaseService,
        private readonly generations: GenerationService
    ) {}

    @Get()
    async health(): Promise<ProcessHealthReport> {
        const report = await probeProcessHealth('api', {
            postgres: () => this.db.query('SELECT 1'),
            redis: () => this.generations.pingRedis(),
        });
        if (report.status !== 'ok') {
            throw new ServiceUnavailableException(report);
        }
        return report;
    }
}
