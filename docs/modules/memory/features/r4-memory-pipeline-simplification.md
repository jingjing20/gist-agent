---
status: approved
module: memory
slice: R4
---

# R4：业务口径（Memory）链路简化

## 1. 目标与非目标

- **目标**：消除对话内业务口径的双轨冗余与无事务直写隐患，将所有对话来源口径收敛到唯一受控路径：
  1. **废除脆弱中文正则解析**：删除 `packages/database/src/memory-policy.ts` 中的 `parseMemoryIntent` 及 `MemoryIntent`（28 行复杂中文边界切分正则），保留 `/memories` 与候选编辑页使用的 `relatedMemories` 相似口径提示算法。
  2. **废除分析前无事务直写正式库与 `memory_notice` 协议**：删除 `packages/database/src/memory-repository.ts` 中的 `rememberFromConversation` 与 `MemoryReviewRequired`，删除 `apps/worker/src/analysis/prepare-conversation-memory.ts`，并一并移除 `@gist/contracts`、`apps/worker` 与 `apps/web` 中废弃的 `MemoryNotice` 类型、`'memory_notice'` 事件枚举及 `MemoryNoticeBlock.vue` 兼容渲染代码。
  3. **统一收敛为 `propose_memory` 候选确认闭环**：更新 `analysis-prompt.ts` 指令与 `ANALYSIS_RUNTIME_VERSIONS`（`promptPolicy: 'analysis-core-v5'`、`memoryPolicy: 'datasource-memory-v3'`），明确对话中任何长期业务口径沉淀（包括用户明确要求“记住……”或“修改口径……”）均由模型通过 `propose_memory` 提交至 `datasource_memory_candidate`，待生成任务成功完成后由数据源创建者在回答下方候选卡片核对、比对相似口径并原子确认落库。
- **非目标**：
  - 不修改数据库表结构（`datasource_memory`、`datasource_memory_revision`、`datasource_memory_candidate` 均保持不变）。
  - 不修改管理页 `/memories` 的直接 CRUD 接口与 `POST /api/memories/related` 相似口径查询。
  - 不实现口径按表关联或全文检索自动预召回（规划于 `V1.1-2`）。

## 2. 用户流程与交互边界

- **纯口径沉淀提问（如“记住：有效订单指排除退款和取消的订单”）**：
  - 不再在分析启动前直接写正式表；模型提炼结构化 `{ name, description }` 后调用 `propose_memory` 创建待确认候选并回复简短提示，任务正常 `complete`。
  - 任务完成后，数据源创建者在回答下方 `MemoryCandidateCard` 看到候选卡片，点击「编辑并保存」（内置相似口径检查与替换选项）、「放弃保存」或「仅本次使用」。
- **复合提问（如“记住有效订单排除退款单，另外帮我统计上月各渠道有效销售额”）**：
  - 不再被脆弱正则误切分或抢先直写；模型自行分离长期口径（调 `propose_memory`）与本轮分析查询（调 `execute_sql_query`），在一次完整回答中交付数据结果并附带待确认候选卡片。
- **分析失败或主动取消**：
  - 因 `datasource_memory_candidate` 仅在关联 `generation.status = 'completed'` 时对用户可见且可确认，失败或取消的任务绝不会产生任何正式口径写入副作用或幽灵候选。
- **非数据源创建者（协作者 / 公共数据源）**：
  - 调用 `propose_memory` 时由 `MemoryRepository.propose` 的所有者权限检查拦截返回失败工具回执，模型如实告知仅数据源创建者可保存长期口径，不声称已保存。

## 3. 业务规则与确定性不变量

1. **单一对话沉淀入口**：Worker 进程内仅允许通过 `ProposeMemoryTool -> MemoryRepository.propose` 创建 `datasource_memory_candidate`，禁止任何分析前钩子或模型工具直接写入 `datasource_memory` / `datasource_memory_revision`。
2. **原子确认与终态可见性**：
   - `MemoryRepository.propose` 校验 `generation` 处于 `starting | running` 且 `writer_token` 匹配，且当前用户为 `data_source.created_by`。
   - `MemoryRepository.candidates` 与 `MemoryRepository.decide` 严格限定关联 `generation.status = 'completed'`，确认时在单事务内按 `expectedVersion` 乐观锁更新候选状态并写入正式口径及不可变修订记录（`source = 'conversation'`，`source_message_id` 保留溯源）。
3. **上下文装配瘦身**：`buildAnalysisContext` 移除 `memoryNotice` 参数及注入给模型的 `memoryAction` 字段，避免模型被已废弃的前置状态字段干扰。
4. **Prompt 与运行时版本同步**：`ANALYSIS_RUNTIME_VERSIONS` 升级为 `promptPolicy: 'analysis-core-v5'`、`memoryPolicy: 'datasource-memory-v3'`；`analysis-prompt.ts` 移除对 `memoryAction`（`saved / pending / review_required / not_saved`）的分支规则。

## 4. 状态流转与异常处理

| 场景 | 触发条件 | 确定性行为 |
| --- | --- | --- |
| 用户发送含“记住”字样的纯口径或复合消息 | `AnalysisRuntimeAdapter.run` 启动 | 直接进入 `states.begin` 与 `AnalysisAgent` 循环，不触发前置直写，不发出 `memory_notice` 事件 |
| 模型调用 `propose_memory` 提交重复内容 | 同 `generation_id` 下相同 `(content, memoryId, expectedVersion)` | 幂等返回已有 `candidateId`，不重复插行 |
| 非数据源创建者触发 `propose_memory` | `data_source.created_by !== userId` | `MemoryRepository.propose` 抛出 `MemoryError(404)`，`ProposeMemoryTool` 返回 `{ succeeded: false, toolResult: { error, status } }`，不产生任何写入 |
| 分析任务在 `propose_memory` 后失败或被取消 | `generation.status IN ('failed', 'cancelled')` | `candidates()` 与 `decide()` 因 `g.status = 'completed'` 条件自动屏蔽该候选，正式库零污染 |
| 所有者确认候选时目标口径版本已变化 | `expectedMemoryVersion !== currentVersion` | `decide()` 抛出 `MemoryError(409)`，事务回滚，前端提示刷新重新核对 |

## 5. 接口与数据变更

- **API / SSE 契约**：
  - 无新增或删除 HTTP 路由；`GET /api/memory-candidates`、`POST /api/memory-candidates/:id/confirm|reject` 与 `/api/memories/*` 保持完全不变。
  - 删除 `MemoryNotice` 类型、`'memory_notice'` SSE 事件类型及前端 `MemoryNoticeBlock.vue`，彻底移除前置记忆通知协议。
- **数据模型与迁移**：
  - 无表结构或 DDL 变更；无需数据库迁移。

## 6. AI 与工具契约

- **上下文输入组装**：`buildAnalysisContext` 不再注入 `memoryAction`，`analysis-data` 仅保留 `state`、`memoryChanges`、`observedEvidence` 与 `selectedMemories`。
- **工具 / 输出 Schema**：`ProposeMemoryTool` 工具名（`propose_memory`）、参数 Schema（`{ content: { name, description }, memoryId?, expectedVersion? }`）与返回格式保持不变；描述补充覆盖用户显式要求“记住”与修改已有口径的场景。
- **确定性防线与失败策略**：`ProposeMemoryTool` 仅具候选提议能力，无直接创建/修改/删除正式记忆能力；`writer_token` 失效或无所有者权限时返回结构化错误，不中断主分析流程。
- **Eval 样例**：沿用 `evals/analysis/cases.json` 现有 8 条基线样例（含 `memory_rule_follow` 口径遵循用例），确保删除前置正则钩子后评测基线不退化。

## 7. 验收标准

- `[auto]` Given `packages/database` 导出接口，When 检查导出列表，Then 不再导出 `parseMemoryIntent`、`MemoryReviewRequired` 或 `MemoryRepository.prototype.rememberFromConversation`，且 `relatedMemories` 相似度计算功能保持完好。
- `[auto]` Given 包含“记住：有效订单排除退款单，另外统计上月销售额”的用户消息，When 经 `AnalysisRuntimeAdapter` / `buildAnalysisContext` 装配上下文，Then 不调用任何分析前正式库写入、不发出 `memory_notice` 事件，且 `analysis-data` 中不含 `memoryAction` 字段。
- `[auto]` Given `ProposeMemoryTool` 与测试替身 `MemoryRepository`，When 合法调用 `propose_memory`，Then 校验 `assertWritable` 后仅调用 `repository.propose` 创建候选；When `repository.propose` 抛出 `MemoryError`（如无权或版本冲突），Then 返回 `succeeded: false` 与结构化错误且不向上抛出未捕获异常。
- `[auto]` Given `analysis-prompt.ts` 与 `ANALYSIS_RUNTIME_VERSIONS`，When 生成系统提示词，Then 不再包含 `memoryAction`、`review_required` 等废弃前置协议字段，且版本号升级至 `analysis-core-v5` / `datasource-memory-v3`。
- `[auto]` Given `pnpm check` 离线验证流水线，When 执行全量构建、类型检查、单测与 `eval --dry-run`，Then 全部通过。
- `[manual]` Given 本地启动 API + Worker + Web，When 在私有数据源对话发送“记住：有效订单不包含退款和取消订单，顺便查一下总有效订单数”，Then 不会提前弹出 `MemoryNoticeBlock`，回答完成并展示有效订单数后下方出现 `MemoryCandidateCard`，点击保存后口径写入正式库并在后续对话生效；若在回答途中取消任务，正式库无新增记录且不出现候选卡片。

## 8. 待定事项

无。
