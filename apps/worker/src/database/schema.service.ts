import { Injectable } from '@nestjs/common';
import { SchemaCatalogService } from '@gist/database';
import { DatabaseService } from './database.service';

export type { AgentColumnPolicy, StructuredSchemaField, StructuredSchemaTable } from '@gist/database';

@Injectable()
export class SchemaService extends SchemaCatalogService {
    constructor(db: DatabaseService) {
        super(db);
    }
}
