---
status: approved
module: analysis
slice: R2
---

# R2：分析引擎减负与 AST 条件核验

## 1. 目标与非目标

- **目标**：消除分析引擎的三类核心架构债务，在降低首屏延迟与代码复杂度的同时，让 `AnalysisState` 具备真实的数据核验价值：
  1. **解除查数前置状态阻塞**：取消 `session.prepared` / `ensurePrepared()` 门禁，不再强制模型在查数前白耗一轮独立 `update_analysis_state`；支持简单问题直接 `get_schema` + `execute_sql_query`，并支持在单批工具调用中先执行 `update_analysis_state` 再执行同批查询/证据工具（若状态更新失败则跳过同批依赖工具）；精简 `AnalysisState` 移除形式化 `hypotheses` 状态机。
  2. **AST 级条件一致性软校验**：利用 `SqlExecutor` 已解析的 PostgreSQL AST，确定性检查 SQL 的过滤子句（`WHERE`、`HAVING`、`JOIN ... ON`、`FILTER`）是否落实了 `AnalysisState` 中声明的 `filters` 与 `timeRange`；若漏写，自动在 `ResultQuality.warnings` 注入结构化警告（`STATE_FILTER_UNAPPLIED` / `STATE_TIME_RANGE_UNAPPLIED`），同步反馈给模型与前端证据卡片。
  3. **移除 `AnalysisAgent` 脆弱正则补丁**：删除 `visualOnly` 正则、`expectsChinese` / `ResponseTextStream` 英文流式截留器与 `actionNarrative` 机械旁白注入，流式正文直接透传，`finish_analysis` 收敛为“本轮已产出可见正文或已展示图表/表格即可收尾”。
  4. **拆解 409 行 `AnalysisRuntimeAdapter` 巨型闭包**：拆分为无状态纯函数 `event-block-reducer.ts`、`analysis-context-builder.ts` 与标准工具装配 `analysis-toolset.ts`，使 `AnalysisRuntimeAdapter` 回归薄编排层并可离线单测。
- **非目标**：
  - 不修改数据库表结构或新增迁移（历史 `analysis_state` JSONB 若含旧 `hypotheses` 字段在读取时静默忽略）。
  - 不修改 CSV/Excel 导入、物理 Schema 隔离或列策略管理（留待 R3）。
  - 不修改 `parseMemoryIntent` 对话记忆逻辑（留待 R4）。
  - 不修改 Outbox / Redis Streams 事件持久化链路（留待 R5）。
  - 不删除 `@gist/contracts` 中 `GENERATION_ERROR_CODES` 已有的 `RESPONSE_LANGUAGE_MISMATCH` 枚举值（保持历史记录反序列化兼容）。

## 2. 用户流程与交互边界

- **简单单表问数加速**：用户提问“统计本月总销售额”时，模型可直接查 Schema 并执行 SQL、输出结论并收尾，最少 2–3 轮模型调用即可完成（较现状减少至少 1 轮 LLM RTT），流式正文首字不再被英文探测器延迟缓存。
- **跨轮条件演进与一致性提示**：多轮追问时，若模型更新了 `AnalysisState` 的 `filters` 或 `timeRange` 却在 SQL 中漏写对应过滤条件，工具结果与前端证据卡片立即展示 `STATE_FILTER_UNAPPLIED` / `STATE_TIME_RANGE_UNAPPLIED` 警告，提醒模型修正或告知用户边界。
- **仅图表/表格交付**：用户明确只要图表或表格时，模型调用 `generate_chart` 或 `display_query_table` 后可直接 `finish_analysis`，不再依赖脆弱正则猜测是否需要补充总结。
- **历史兼容（Never break userspace）**：对外 HTTP API、SSE 事件格式与前端组件渲染接口保持完全不变。

## 3. 业务规则与确定性不变量

1. **解除前置状态阻塞与同批有序执行**：
   - 移除 `session.prepared` 与 `ensurePrepared()` 门禁；`execute_sql_query`、`read_query_artifact`、`generate_chart` 可在任意轮次直接执行。
   - 当模型单批调用中同时包含 `update_analysis_state` 与其他工具时：
     - 单批最多允许 1 次 `update_analysis_state`（超过 1 次则整批参数拒绝，要求重发）。
     - `AnalysisAgent` 自动将 `update_analysis_state` 置为该批首个执行项；若其成功，后续同批工具立即使用更新后的 `session.state` 与 `ctx.analysisContext` 执行；若其失败，同批其余依赖数据工具（`execute_sql_query`、`read_query_artifact`、`generate_chart`、`display_query_table`）跳过执行并返回 `{ skipped: true, reason: 'STATE_UPDATE_FAILED' }`。
   - `finish_analysis` 仍须独立调用，禁止与数据/状态工具同批混调。
2. **`AnalysisState` 最小化与历史兼容**：
   - 保留跨轮继承所需的最小字段集：`taskId`、`conversationId`、`datasourceId`、`revision`、`question`、`status`、`memoryRefs`、`temporaryNotes`、`timeRange`、`comparisonRange`、`filters`、`grain`、`freshness`、`openQuestions`。
   - 从 `AnalysisState`、`newAnalysisState`、`patchAnalysisState`、`update_analysis_state` 工具 Schema 及 `buildFollowUpContext` 中移除 `hypotheses`。
   - `AnalysisStateRepository.begin` 读取历史 `analysis_state` JSONB 时显式剔除残留的 `hypotheses` 属性，保证平滑过渡。
3. **AST 条件一致性软校验（`checkSqlConditionAlignment`）**：
   - 在 `SqlExecutor` 返回解析后的 AST 谓词摘要（`predicateSummary`: 引用的表集合、所有 `WHERE` / `HAVING` / `JOIN ... ON` / `FILTER` 子句中引用的归一化列集合、是否存在任意谓词子句），由 `assessResultQuality` 结合 `AnalysisState` 进行确定性比对：
     - **`STATE_FILTER_UNAPPLIED`（`severity: 'warning'`）**：当 `state.filters` 中声明了 `table.column`，但 SQL 全部谓词子句中均未引用 `table.column`（已解析表别名）且在目标表参与查询时也未出现未限定列名 `column`，输出明确警告。
     - **`STATE_TIME_RANGE_UNAPPLIED`（`severity: 'warning'`）**：当 `state.timeRange !== null`，但 SQL 全部 AST（含 CTE 与子查询）不包含任何 `WHERE` / `HAVING` / `JOIN ... ON` / `FILTER` 谓词子句，输出明确警告。
   - 两者均为 `warning` 级软校验，不阻断合法辅助查询（如查维度枚举表）或图表展示，但完整随 `toolResult` 返回模型并持久化至 `query_artifact.result_quality`。
4. **流式正文透传与收尾简化**：
   - 删除 `apps/worker/src/analysis/response-text-stream.ts` 与 `apps/worker/src/analysis/analysis-narrative.ts`。
   - `AnalysisAgent` 收到非 `closingOnly` 的 `delta.content` 后直接发布 `text_chunk`，不截留、不补写机械旁白。
   - `finish_analysis` 仅校验 `answered || delivered`：已输出有效正文或已展示图表/表格即可收尾，删除 `visualOnly` 正则与 `awaitingConclusion` 二次拦截分支。
5. **模块拆解边界**：
   - `apps/worker/src/analysis/event-block-reducer.ts`：纯函数 `reduceBlockEvent(blocks, event)` 负责将 SSE 事件折叠为持久化 `blocks[]`。
   - `apps/worker/src/analysis/analysis-context-builder.ts`：纯函数 `buildAnalysisContext(...)` 负责组装 `analysis-data` / `recent-turn` / `catalogs` 候选帧、调用 `assembleContext` 与构造上下文报告快照。
   - `apps/worker/src/analysis/analysis-toolset.ts`：负责组装 `execute_sql_query`、`generate_chart`、`display_query_table`、`analysisTools` 与 `ProposeMemoryTool`，封装 `accessFingerprint` 与 `readEvidence`。
   - `apps/worker/src/analysis/analysis-runtime-adapter.ts`：保留原类名与对外方法签名，仅作薄编排层串联会话初始化、Agent 运行、终态落盘与追问推荐。

## 4. 状态流转与异常处理

| 场景 | 触发条件 | 确定性行为 |
| --- | --- | --- |
| 首轮直接查数 | 未调用 `update_analysis_state` 直接调 `execute_sql_query` | 正常执行并绑定当前 `session.state` 写入 `QueryArtifact.analysisContext` |
| 状态更新与查数同批成功 | 单批含 `[update_analysis_state, execute_sql_query]` 且状态更新通过 | 先提交状态草稿并刷新 `session.state`，再以新状态执行 SQL |
| 状态更新与查数同批失败 | 单批含 `[update_analysis_state, execute_sql_query]` 且状态更新报错 | `update_analysis_state` 返回错误，`execute_sql_query` 跳过并返回 `{ skipped: true, reason: 'STATE_UPDATE_FAILED' }` |
| 单批调用 2 次状态更新 | 单批出现多个 `update_analysis_state` | 返回 `INVALID_TOOL_ARGUMENTS (retryable: true)`，拒绝整批 |
| SQL 漏写已声明筛选列或时间过滤 | `state.filters` / `state.timeRange` 与 SQL AST 谓词不匹配 | `assessResultQuality` 注入 `STATE_FILTER_UNAPPLIED` / `STATE_TIME_RANGE_UNAPPLIED`（`warning`） |
| 仅交付图表/表格后收尾 | `delivered === true && answered === false` 时调 `finish_analysis` | 直接通过收尾校验 |
| 未输出任何正文也未展示图表/表格 | `delivered === false && answered === false` 时调 `finish_analysis` | 返回 `INVALID_TOOL_ARGUMENTS` 要求先交付内容 |

## 5. 接口与数据变更

- **API / SSE 契约**：无破坏性变更；`ResultQualityWarningV1['code']` 新增 `'STATE_FILTER_UNAPPLIED' | 'STATE_TIME_RANGE_UNAPPLIED'`；`AnalysisState` 移除 `hypotheses`；`ANALYSIS_RUNTIME_VERSIONS` 升级为 `promptPolicy: 'analysis-core-v4'`、`toolset: 'analysis-tools-v5'`。
- **数据模型与迁移**：无。

## 6. AI 与工具契约

- **System Prompt（`analysis-prompt.ts`）**：
  - 删除“查询、回读证据或绘图前必须独立调用 `update_analysis_state`”硬要求，改为：“仅在需要记录或变更跨轮条件（时间区间、筛选、粒度、口径引用或 `start_new_task`）时调用 `update_analysis_state`，可与查询工具同批调用；简单单次查询可直接查数”。
  - 删除与 `hypotheses` 状态字段相关的引导语句。
  - 强化语言一致性要求留在 System Prompt（保留“遵循用户明确指定的语言，否则使用本轮提问语言”）。
- **`update_analysis_state` 工具**：
  - 描述更新为支持同批调用；参数 Schema 移除 `hypotheses`。
- **Eval 同步**：
  - 同步移除 `evals/run.mjs` 中的 `ensurePrepared()` 拦截，保持 8 条标准评测样例与新运行时一致。
  - 在实施完成后，如本地数据库与模型可用，手动运行 `pnpm eval` 核验 8 条样例准确率不退化且单轮简单问数调用轮次下降。

## 7. 验收标准

- `[auto]` Given 新会话尚未调用 `update_analysis_state`，When 模型直接调用 `execute_sql_query`（或在同批内先调用 `update_analysis_state` 再调用 `execute_sql_query`），Then 查询正常执行并绑定最新 `AnalysisState`；When 同批内的 `update_analysis_state` 校验失败，Then 同批 `execute_sql_query` 被跳过不执行。
- `[auto]` Given `AnalysisState` 声明了 `filters: [{ field: 'orders.channel', operator: 'eq', value: 'app' }]`，When `SqlExecutor` 执行未包含 `channel` 过滤条件的 `SELECT SUM(amount) FROM orders` 并进入 `assessResultQuality`，Then 返回包含 `code === 'STATE_FILTER_UNAPPLIED'`（`severity === 'warning'`）的质量警告；When SQL 包含 `WHERE o.channel = 'app'`（含表别名），Then 不触发该警告。
- `[auto]` Given `AnalysisState` 声明了 `timeRange`，When SQL 完全不含任何 `WHERE / HAVING / ON / FILTER` 子句，Then `assessResultQuality` 返回 `STATE_TIME_RANGE_UNAPPLIED` 警告；When SQL 包含 `WHERE order_date >= ...`，Then 不触发该警告。
- `[auto]` Given `AnalysisAgent` 仅通过 `generate_chart` 交付了图表且未输出正文，When 模型调用 `finish_analysis(complete)`，Then 正常收尾；When 既未输出正文也未展示图表/表格，Then `finish_analysis` 被拒绝；且流式 `delta.content` 实时透传无英文截留或机械旁白注入。
- `[auto]` Given `event-block-reducer.ts` 与 `analysis-context-builder.ts` 独立拆分，When 运行对应单测，Then 事件折叠与上下文装配结果均确定性通过。
- `[auto]` Given R2 全部改动及既有基线文档同步完成，When 离线执行 `pnpm check`，Then `build`、`typecheck`、全部 `tests/*.test.cjs` 与 `evals/run.mjs --dry-run` 全绿退出码为 `0`。
- `[eval]` Given 本地 PostgreSQL 与 `.env` 模型配置就绪，When 手动执行 `pnpm eval`，Then 8 条样例确定性断言通过，简单单表问数（`agg_basic`）较改造前减少前置状态轮次。

## 8. 待定事项

无。确认后切换为 `approved`（并同步原地修订基线 L3 [analysis-state-and-evidence-gate.md](analysis-state-and-evidence-gate.md)）后逐文件实施。
