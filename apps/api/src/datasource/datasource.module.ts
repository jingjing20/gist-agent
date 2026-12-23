import { Module } from '@nestjs/common';
import { DataSourceController } from './datasource.controller';
import { DataSourceService } from './datasource.service';
import { SuggestionService } from './suggestion.service';
import { SchemaEnrichmentService } from './schema-enrichment.service';
import { TableImportService } from './table-import.service';
import { ColumnPolicyService } from './column-policy.service';

@Module({
    controllers: [DataSourceController],
    providers: [DataSourceService, SuggestionService, SchemaEnrichmentService, TableImportService, ColumnPolicyService],
    exports: [DataSourceService, SuggestionService, SchemaEnrichmentService, TableImportService, ColumnPolicyService],
})
export class DataSourceModule {}
