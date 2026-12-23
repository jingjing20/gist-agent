import { MemoryRepository, MemoryError, validateMemory } from '@gist/database';
import type OpenAI from 'openai';
import { requireRecord, type Tool, type ToolContext } from '../chat/tools/base-tool';

/** Deliberately has no confirm, update or delete capability. */
export class ProposeMemoryTool implements Tool {
    readonly name = 'propose_memory';
    readonly definition: OpenAI.Chat.Completions.ChatCompletionTool = {
        type: 'function',
        function: {
            name: this.name,
            description:
                '将对话中用户明确要求记住或提炼出的可复用长期业务口径（含修改已有口径）提交为待确认候选。此工具不会直接写入正式库；任务成功后由数据源创建者在候选卡片核对并确认保存。不得将本轮查询请求、查询结果或未经验证的推断写入候选。',
            parameters: {
                type: 'object',
                additionalProperties: false,
                properties: {
                    content: {
                        type: 'object',
                        additionalProperties: false,
                        properties: { name: { type: 'string' }, description: { type: 'string' } },
                        required: ['name', 'description'],
                    },
                    memoryId: { type: 'string' },
                    expectedVersion: { type: 'integer' },
                },
                required: ['content'],
            },
        },
    };
    constructor(private readonly repository: MemoryRepository) {}
    parseArguments(value: unknown) {
        const v = requireRecord(value);
        if (Object.keys(v).some((k) => !['content', 'memoryId', 'expectedVersion'].includes(k))) throw new Error('候选字段错误');
        validateMemory(v.content);
        return v;
    }
    async execute(args: Record<string, unknown>, ctx: ToolContext) {
        await ctx.assertWritable();
        if (!ctx.userId || !ctx.datasourceId || !ctx.generationId || !ctx.writerToken) throw new Error('缺少候选运行上下文');
        try {
            const result = await this.repository.propose(ctx.userId, ctx.datasourceId, ctx.generationId, ctx.writerToken, {
                content: args.content,
                memoryId: args.memoryId as string | undefined,
                expectedVersion: args.expectedVersion as number | undefined,
            });
            return { succeeded: true, blocks: [], toolResult: JSON.stringify(result) };
        } catch (e) {
            if (e instanceof MemoryError) return { succeeded: false, blocks: [], toolResult: JSON.stringify({ error: e.message, status: e.status }) };
            throw e;
        }
    }
}
