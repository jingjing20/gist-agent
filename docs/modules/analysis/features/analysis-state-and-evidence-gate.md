---
status: approved
module: analysis
slice: V0-baseline
---

# 分析状态草稿提升、证据适用性与收尾门禁契约

## 1. 目标与非目标

- **目标**：定义单轮分析中会话状态草稿（`analysis_state_draft`）的隔离演进与原子提升规则、查询证据（`QueryArtifact`）跨工具及跨轮复用的适用性判定准则，以及 `AnalysisAgent` 收尾门禁（`finish_analysis`），确保失败轮次不污染上下文、截断或过期数据不被当成总体证据出图。
- **非目标**：不涉及 SQL 语法解析细节或传输层 Outbox/SSE 投递机制。

## 2. 用户流程与交互边界

1. **多轮上下文继承**：用户在同一会话连续追问（如第 1 轮问“上月各渠道销售额”，第 2 轮问“只看华东区并画柱状图”）时，系统自动继承上一轮成功提交的时间区间与口径引用；当用户开启全新话题时，模型以 `mode = 'start_new_task'` 生成新 `taskId` 清空旧条件与假设。
2. **失败与取消无副作用**：若第 2 轮中途报错或被用户点击停止，该轮对筛选条件与假设的修改仅停留在 `analysis_state_draft`，不会写入正式 `analysis_state`；用户随后发第 3 轮时仍干净衔接第 1 轮的已提交状态。
3. **受限结果保护**：当单次查询触达行数上限或存在阻断级质量警告时，系统允许用户在过程详情或表格中查看受限样例行，但确定性阻止模型用这份受限数据生成统计图表或标记假设成立，迫使模型改写聚合 SQL。

## 3. 业务规则与确定性不变量

### 3.1 状态草稿创建与原子提升

- **草稿初始化（`AnalysisStateRepository.begin`）**：每轮 `Generation` 启动时读取当前会话正式 `analysis_state`（不存在或数据源已切换则新建空白状态，`base_revision = 0`），结合本轮锁定的 `active` 正式口径列表计算口径变更提示（如某引用口径已被删除或版本升级则从 `memoryRefs` 剔除并写入 `memoryChanges`），以 `revision = base_revision + 1` 创建 `analysis_state_draft`。
- **草稿步进更新（`patchAnalysisState`）**：
  - 必须独立调用 `update_analysis_state`（同批混调其他工具直接报错回退给模型修正），且 `expectedRevision` 必须等于当前内存/草稿 `revision`。
  - `timeRange / comparisonRange` 必须为带合法 IANA 时区的左闭右开 ISO 区间（`start < endExclusive`）。
  - `filters` 中的 `table.column` 必须在当前用户可见且非 `deny` 的 Schema 字段中真实存在；`memoryRefs` 中的 `(id, version)` 必须存在于本轮口径快照。
  - 当条件签名（`conditionSignature`）发生变化时，自动清空既有 `hypotheses`。
  - 成功后置 `session.prepared = true`，解锁本轮 `execute_sql_query`、`read_query_artifact` 与 `generate_chart`（注：此前置解锁阻塞计划在 Roadmap R2 优化）。
- **完成事务原子提升（`promoteAnalysisDraft`）**：
  - 仅在 `GenerationService.finalize` 判定 `status === 'completed'` 的**同一数据库事务**内执行。
  - 依次对 `analysis_state_draft`、`conversation`（序列化首次无正式行场景）及 `analysis_state` 加 `FOR UPDATE` 行锁，断言 `(current.revision ?? 0) === draft.base_revision`；若不一致抛出 `ANALYSIS_STATE_CONFLICT` 回滚完成态。

### 3.2 证据适用性判定（`evidenceMismatch` 与 `accessFingerprint`）

任何工具（`generate_chart`、`display_query_table`、`read_query_artifact`、`update_analysis_state` 的假设验证）以及前端证据 API 引用某份 `QueryArtifact` 时，必须通过以下确定性门禁：

1. **会话与状态有效性**：证据必须属于当前 `userId` 与 `conversationId`；若证据来自历史 `Generation`，该历史轮次的 `conversation_turn.status` 必须为 `completed`（禁止跨轮复用失败/取消轮次的残留查询）。
2. **数据源与权限指纹一致**：`artifact.datasourceId === current.datasourceId`，且创建证据时持久化的 `accessFingerprint = sha256(sortedVisibleTables + sortedColumnPolicies)` 必须与当前实时计算的指纹完全一致；表被隐藏或列脱敏策略变更后，旧证据立即失效。
3. **条件签名与时效一致**：
   - `conditionSignature` 对 `{ taskId, datasourceId, sortedMemoryRefs, temporaryNotes, timeRange, comparisonRange, filters, grain }` 做稳定序列化比对（忽略 `revision` 递增本身）。
   - 若 `state.freshness === 'current_generation'`（用户明确要求查最新实时数据），任何非本轮 `generationId` 产生的历史证据一律判为不适用。
   - 唯一例外：`read_query_artifact` 显式传入 `mode = 'comparison'` 时，在同数据源、同 `taskId` 且非 `current_generation` 前提下允许回读历史条件证据作前后对比，并标记 `comparisonOnly = true`（仍禁止直接拿去绑定当前条件图表）。
4. **图表与假设的质量红线**：`artifact.isLimited === true` 或 `artifact.resultQuality.warnings` 含 `severity === 'blocking'` 时，禁止调用 `generate_chart` 或将假设置为 `supported / refuted`。

### 3.3 收尾门禁（`finish_analysis`）

- 模型必须**独立调用** `finish_analysis` 显式收尾，不允许无工具调用直接静默结束（若模型只输出了正文未调 `finish_analysis`，循环自动切入只暴露 `FINISH_TOOL` 的 `closingOnly` 补收尾轮次，最多提醒 1 次，仍未调用则抛 `ANALYSIS_PROTOCOL_ERROR`）。
- 若已调用展示工具（`delivered = true`）但尚未输出任何结论正文（且非显式仅要图表的请求），首次调用 `finish_analysis` 会被拦截并置 `awaitingConclusion = true`，要求模型补齐简短总结后再收尾。
- 参数不变量：`status === 'complete'` 时，`reason` 必须为 `null` 且 `missingItems` 必须为空数组 `[]`；`status` 为 `partial | awaiting_clarification | unable_to_complete` 时，`reason` 必须为非空字符串。

## 4. 状态流转与异常处理

| 异常情形 | 拦截层级 | 错误分类与行为 |
| --- | --- | --- |
| `update_analysis_state` 或 `finish_analysis` 与其他工具同批调用 | `AnalysisAgent` 循环 | 返回 `INVALID_TOOL_ARGUMENTS (retryable: true)`，不执行同批工具，交模型下一轮重发 |
| SQL 触发 `SQL_SECURITY_REJECTED` 或中途 `DATASOURCE_ACCESS_CHANGED` | `AnalysisAgent` 循环 | **不可重试安全熔断**：跳过同批剩余工具，输出安全停止说明，直接返回 `status: 'unable_to_complete'` 正常收尾 |
| 同一 `(SQL, errorCode)` 失败达 2 次 | `AnalysisAgent` 循环 | 加入 `blockedQueries`，再次提交该 SQL 直接在工具入口拒绝，迫使模型改写或降级 `partial` |
| 连续 3 次执行完全相同的 `toolName + arguments` | `AnalysisAgent` 循环 | 抛出 `ANALYSIS_NO_PROGRESS` 终止整轮任务（`generation.status = 'failed'`） |
| 上下文超出窗口预算 | `assembleContext` / 模型 API | 首次遭遇 `context_length_exceeded` 且尚未输出字符时，将预算乘 `0.75` 自动重试 1 次；仍超限抛 `CONTEXT_BUDGET_EXCEEDED` |

## 5. 接口与数据变更

- **API 契约（证据只读接口）**：
  - `GET /api/analysis-artifacts/:id?conversationId=<uuid>` -> 返回证据元数据、实际执行 SQL、列类型、质量报告与当时 `analysis_context`；权限指纹变化返 `409 Conflict`。
  - `GET /api/analysis-artifacts/:id/rows?conversationId=<uuid>&cursor=0&limit=50` -> 分页返回 `result_rows`（单页上限 `100`）。
- **数据表**：`analysis_state`、`analysis_state_draft`、`query_artifact`、`chart_artifact`（DDL 见 `packages/database/src/schema.ts` 与 `analysis-state-schema.ts`）。

## 6. AI 与工具契约

- **系统提示词与数据注入**：`buildAnalysisPrompt` 注入系统规则、当前 `timeAnchor`（`generation.context_upper_bound`）与 `ANALYSIS_TIMEZONE`（默认 `Asia/Shanghai`）；`buildAnalysisData` 将当前快照、选中口径全文、草稿状态及已观察证据列表包裹在 `<untrusted-analysis-data>` 标签内作为 `user` 角色数据帧注入。
- **工具参数强校验**：全部工具启用 `exactKeys` 白名单校验，模型多传任何未声明字段均直接判定参数非法打回修正，防止模型臆造隐式过滤参数。

## 7. 验收标准

- `[auto]` Given 会话当前 `analysis_state.revision = 2`，When 新一轮 `Generation` 修改草稿至 `revision = 4` 后因超时以 `failed` 终结，Then `analysis_state` 仍保持 `revision = 2` 不变，下一轮新任务从 `base_revision = 2` 启动。
- `[auto]` Given 某份 `QueryArtifact` 创建后管理员为该表新增一条 `mask` 或 `deny` 列策略，When 前端请求 `GET /api/analysis-artifacts/:id/rows` 或下一轮 Agent 调用 `read_query_artifact`，Then 因 `accessFingerprint` 不匹配被拒绝（API 返 `409`，工具返 `ARTIFACT_ACCESS_DENIED`）。
- `[auto]` Given 某份 `QueryArtifact` 的 `isLimited = true`，When 模型调用 `generate_chart` 引用该 `queryArtifactId`，Then 工具拒绝生成图表并返回需改写聚合查询的结构化错误。
- `[manual]` Given 模型已调用 `generate_chart` 渲染出趋势图但正文为空，When 模型紧接着直接调用 `finish_analysis`，Then 系统自动要求模型补齐简短文字结论后再完成回答。

## 8. 待定事项

无（现行 V0 基线已落地；查数前强制独立一轮 `update_analysis_state` 的延迟问题及 AST 条件一致性核验将在 Roadmap R2 切片中原地修订本规范后实施）。
