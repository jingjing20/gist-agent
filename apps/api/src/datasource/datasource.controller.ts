import { Controller, Get, Post, Put, Patch, Delete, Param, Body, ParseIntPipe, UseInterceptors, UploadedFile, BadRequestException, Query } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import { DataSourceService } from './datasource.service';
import { SuggestionService } from './suggestion.service';
import { SchemaEnrichmentService } from './schema-enrichment.service';
import { TableImportService } from './table-import.service';
import { ColumnPolicyService } from './column-policy.service';
import { SchemaService } from '../database/schema.service';
import { CurrentUser } from '../auth/user.decorator';
import type { User } from '../auth/auth.service';

@Controller('datasources')
export class DataSourceController {
    constructor(
        private readonly datasourceService: DataSourceService,
        private readonly suggestionService: SuggestionService,
        private readonly enrichment: SchemaEnrichmentService,
        private readonly tableImportService: TableImportService,
        private readonly columnPolicyService: ColumnPolicyService,
        private readonly schemaService: SchemaService
    ) {}

    @Get()
    findAll(@CurrentUser() user: User) {
        return this.datasourceService.findAllForUser(user.id);
    }

    @Get(':id/tables')
    listTables(@CurrentUser() user: User, @Param('id', ParseIntPipe) id: number) {
        return this.datasourceService.listTables(id, user.id);
    }

    @Get(':id/tables/:tableId/column-comments')
    columnComments(@CurrentUser() user: User, @Param('id', ParseIntPipe) id: number, @Param('tableId', ParseIntPipe) tableId: number) {
        return this.enrichment.inspect(id, tableId, user.id);
    }

    @Post(':id/tables/:tableId/column-comments/suggestions')
    generateColumnComments(@CurrentUser() user: User, @Param('id', ParseIntPipe) id: number, @Param('tableId', ParseIntPipe) tableId: number, @Body() body: { columns?: unknown }) {
        return this.enrichment.generate(id, tableId, user.id, body?.columns);
    }

    @Patch(':id/tables/:tableId/column-comments')
    saveColumnComments(@CurrentUser() user: User, @Param('id', ParseIntPipe) id: number, @Param('tableId', ParseIntPipe) tableId: number, @Body() body: { changes?: unknown }) {
        return this.enrichment.save(id, tableId, user.id, body?.changes);
    }

    @Get(':id/tables/:tableId/column-policies')
    listColumnPolicies(@CurrentUser() user: User, @Param('id', ParseIntPipe) id: number, @Param('tableId', ParseIntPipe) tableId: number) {
        return this.columnPolicyService.list(id, tableId, user.id);
    }

    @Put(':id/tables/:tableId/column-policies')
    async saveColumnPolicies(
        @CurrentUser() user: User,
        @Param('id', ParseIntPipe) id: number,
        @Param('tableId', ParseIntPipe) tableId: number,
        @Body() body: { policies?: unknown }
    ) {
        const result = await this.columnPolicyService.update(id, tableId, user.id, body?.policies);
        this.suggestionService.invalidateAndRegenerate(id, user.id);
        return result;
    }

    @Post(':id/tables')
    @UseInterceptors(FileInterceptor('file', { limits: { fileSize: 20 * 1024 * 1024 } }))
    async uploadTable(
        @CurrentUser() user: User,
        @Param('id', ParseIntPipe) datasourceId: number,
        @UploadedFile() file: Express.Multer.File,
        @Body('tableConfigs') tableConfigsStr: string
    ) {
        const prepared = await this.tableImportService.parseUploadedFile(file, tableConfigsStr);
        const results = await this.datasourceService.uploadTables(datasourceId, user.id, prepared);
        if (results.length > 0) {
            this.suggestionService.invalidateAndRegenerate(datasourceId, user.id);
        }
        return results;
    }

    @Delete(':id/tables/:tableId')
    async deleteTable(@CurrentUser() user: User, @Param('id', ParseIntPipe) id: number, @Param('tableId', ParseIntPipe) tableId: number) {
        const dsId = await this.datasourceService.deleteTable(id, tableId, user.id);
        if (dsId) this.suggestionService.invalidateAndRegenerate(dsId, user.id);
        return { ok: true };
    }

    @Get(':id/suggestions')
    async getSuggestions(@CurrentUser() user: User, @Param('id', ParseIntPipe) id: number, @Query('language') language = 'zh-CN') {
        const questions = await this.suggestionService.getSuggestions(id, user.id, language);
        return { questions };
    }

    @Get(':id/schema')
    async getSchema(@CurrentUser() user: User, @Param('id', ParseIntPipe) id: number) {
        return this.schemaService.getStructuredSchema(id, user.id);
    }

    @Get(':id')
    findOne(@CurrentUser() user: User, @Param('id', ParseIntPipe) id: number) {
        return this.datasourceService.findOne(id, user.id);
    }

    @Post()
    async create(
        @CurrentUser() user: User,
        @Body()
        body: {
            name: string;
            description?: string;
        }
    ) {
        if (!body.name?.trim()) throw new BadRequestException('请提供数据源名称');
        return this.datasourceService.create(user.id, body);
    }

    @Post(':id/grant')
    async grant(@CurrentUser() user: User, @Param('id', ParseIntPipe) id: number, @Body() body: { userId: number }) {
        if (!body.userId) throw new BadRequestException('请提供 userId');
        await this.datasourceService.grant(id, body.userId, user.id);
        return { ok: true };
    }

    @Post(':id/revoke')
    async revoke(@CurrentUser() user: User, @Param('id', ParseIntPipe) id: number, @Body() body: { userId: number }) {
        if (!body.userId) throw new BadRequestException('请提供 userId');
        await this.datasourceService.revoke(id, body.userId, user.id);
        return { ok: true };
    }

    @Get(':id/permissions')
    listPermissions(@CurrentUser() user: User, @Param('id', ParseIntPipe) id: number) {
        return this.datasourceService.listPermissionUsers(id, user.id);
    }

    @Patch(':id')
    async update(@CurrentUser() user: User, @Param('id', ParseIntPipe) id: number, @Body() body: { name?: string; description?: string }) {
        if (body.name !== undefined && !body.name.trim()) {
            throw new BadRequestException('数据源名称不能为空');
        }
        return this.datasourceService.update(id, user.id, body);
    }

    @Delete(':id')
    remove(@CurrentUser() user: User, @Param('id', ParseIntPipe) id: number) {
        return this.datasourceService.remove(id, user.id);
    }
}
