import { ForbiddenException, Injectable } from '@nestjs/common';
import { SchemaCatalogService } from '@gist/database';
import { DatabaseService } from './database.service';

export type { AgentColumnPolicy, StructuredSchemaField, StructuredSchemaTable } from '@gist/database';

@Injectable()
export class SchemaService extends SchemaCatalogService {
    constructor(db: DatabaseService) {
        super(db);
    }

    override async assertAccess(datasourceId: number | null, userId: number): Promise<number> {
        try {
            return await super.assertAccess(datasourceId, userId);
        } catch (error) {
            if (error instanceof Error && error.message.startsWith('DATASOURCE_ACCESS_CHANGED:')) {
                throw new ForbiddenException('无权访问此数据源');
            }
            throw error;
        }
    }
}
