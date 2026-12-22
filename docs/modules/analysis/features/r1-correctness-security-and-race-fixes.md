---
status: approved
module: analysis
slice: R1
---

# R1：正确性、安全与竞态缺陷修复

## 1. 目标与非目标

- **目标**：一次性消除全仓审查确认的 5 项生产级缺陷（涵盖 SQL 截断误判、敏感内部上下文泄露、脱敏列元信息丢失、主动取消状态竞态与前端首帧补洞丢帧），并补齐对应的离线 `[auto]` 确定性单测：
  1. `SqlExecutor` 采用外层 `LIMIT 1001` 精确截断探测并彻底删除 `extractLimit` 正则，修复内层 `LIMIT N`（如 Top-5 查询）被误判为 `isLimited = true` 从而阻断 `generate_chart` 画图的缺陷。
  2. `ConversationService.getMessages` 改为显式列查询，彻底剔除包含内部工具协议与模型原始 `reasoning_content` 的 `llm_messages` 字段。
  3. `SchemaDetailV1` 与 `SchemaCatalogService.getSchemaDetail` 透传可选 `masked: true` 标记，并在 `get_schema` 工具说明中明示脱敏列的 SQL 使用边界，避免模型盲目对脱敏列执行 `WHERE / GROUP BY / ORDER BY` 触发安全熔断。
  4. 修复用户点击取消（`cancel_requested`）后，在 500ms 取消轮询生效前被 `assertWritable` / `checkpointMessage` / `publish` / `AnalysisStateRepository` / `ArtifactRepository` 误判为 `WRITER_OWNERSHIP_LOST` 进而落为 `failed` 的状态竞态。
  5. 修复前端 `startRealtime` 收到本地未知 `generationId` 且 `sequence > 1` 的 SSE 帧时，`resync` 因本地无该任务记录直接空返回导致丢帧及后续帧全部失步的缺陷。
- **非目标**：
  - 不修改 `AnalysisState` 结构或 `update_analysis_state` 前置流程（留待 R2）。
  - 不修改 CSV/Excel 导入、物理 Schema 隔离或列策略管理界面（留待 R3）。
  - 不修改 `parseMemoryIntent` 或流式 Outbox 持久化架构（留待 R4 / R5）。
  - 不新增任何数据库迁移或表结构变更。

## 2. 用户流程与交互边界

- **Top-N 查询与图表渲染**：用户询问“销售额 Top 5 渠道并画柱状图”时，SQL 含 `LIMIT 5`，查询结果 `isLimited` 稳定为 `false`，不再出现误报截断警告，图表可正常生成与渲染。
- **历史消息加载**：`GET /api/conversations/:id/messages` 响应结构保持前端使用的全部字段（`id`、`conversation_id`、`role`、`content`、`blocks`、`created_at`、`generation_id`、`generation_status`、`generation_sequence`），不再返回 `llm_messages`。
- **主动取消生成**：用户在生成任意阶段点击停止后，任务稳定收敛为 `cancelled`（错误码 `CANCELLED`），不再偶发跳变为“生成任务写入权已丢失”的 `failed` 状态。
- **多标签页 / 断线重连实时流**：浏览器收到尚未在本地登记的 `generationId` 且首帧 `sequence > 1` 的 SSE 事件时，自动以 `after_sequence=0` 拉取历史事件或快照并补齐对应消息，不丢失首帧或后续流式内容。

## 3. 业务规则与确定性不变量

1. **精确截断探测不变量（`SqlExecutor`）**：
   - `MAX_ROWS = 1000` 保持不变；`ensureLimit` 统一包裹为 `SELECT * FROM (<statement>) AS "__gist_result" LIMIT 1001`（即 `MAX_ROWS + 1`）。
   - 执行后仅通过 `detailed.rows.length > MAX_ROWS` 判定 `isLimited`：
     - 若返回行数 `<= 1000`：`isLimited = false`，保留全部行（包括内层 `LIMIT 5` 返回 5 行，或恰好 1000 行完整结果）。
     - 若返回行数 `> 1000`：`isLimited = true`，裁切前 `1000` 行返回，后续脱敏、列类型归一化与 `rowCount` 均基于裁切后的 `<= 1000` 行计算。
   - 彻底移除 `extractLimit` 正则方法。
2. **消息响应最小暴露不变量（`ConversationService.getMessages`）**：
   - SQL 显式列出 `m.id, m.conversation_id, m.role, m.content, m.blocks, m.created_at` 及 `generation` 关联列，禁止 `SELECT m.*`。
   - API 侧 `Message` 类型定义移除 `llm_messages` 字段。
3. **脱敏列可见性一致不变量（`SchemaDetailV1` + `SchemaCatalogService`）**：
   - `SchemaDetailV1.columns` 元素新增可选字段 `masked?: boolean`。
   - `SchemaCatalogService.getSchemaDetail` 在 `field.masked === true` 时输出 `masked: true`（非脱敏列省略该键，保持 JSON 紧凑与既有测试兼容）。
   - `deny` 列继续在 `getStructuredSchema` 阶段彻底剔除，不出现在 `SchemaDetailV1` 中。
4. **取消语义优先于写入权丢失不变量（Worker Generation 壳层）**：
   - `GenerationService.assertWritable` 查询 `SELECT status, writer_token FROM generation WHERE id=?`：
     - 若任务已进入 `cancel_requested`（且仍归属当前 `writer_token`）或 `cancelled`，直接抛出 `GenerationExecutionError('CANCELLED', '已取消')`。
     - 仅当记录不存在、`writer_token` 失配或处于其他非运行态时，才抛出 `GenerationExecutionError('WRITER_OWNERSHIP_LOST', '生成任务写入权已丢失')`。
   - `ChatService.runGeneration` 在 `catch` 分支对写栅栏（`checkpointMessage`、`publish`、`AnalysisStateRepository.owned`、`ArtifactRepository.writeArtifact`）抛出的 `WRITER_OWNERSHIP_LOST` 做二次核验：若 `!ownershipLost()` 且 `await this.generations.isCancelRequested(generation.id)` 为真，则归一化为 `CANCELLED` 并按取消路径终结。
   - 若正常完成后的 `drain(generation)` 因并发取消失败，且 `isCancelRequested(generation.id)` 为真，同样转为 `cancelled` 并继续执行 `finalize`，不抛未捕获异常导致任务滞留。
5. **未知任务首帧自动注册与补洞不变量（Web `useChatStore`）**：
   - 将流式事件应用与缺口补洞逻辑抽取为独立纯模块 `apps/web/src/lib/chat-stream-reconcile.ts`（便于 `node:test` 确定性测试），由 `apps/web/src/stores/chat.ts` 调用。
   - 当 `applyEvent(event)` 对未知 `generationId` 遇到 `event.sequence > 1` 返回 `'gap'` 时，`startRealtime` 将 `event` 的基础元信息（`conversationId`、`messageId`）传入 `resync(event.generationId, seed)`。
   - `resync` 发现本地尚无该 `generationId` 且收到 `seed` 时，先以 `sequence: 0` 初始化本地状态，再请求 `/chat/generations/:id/events?after_sequence=0`；响应非 `ok` 时安全返回不抛未捕获解析异常。
   - 当补洞返回 `mode === 'snapshot'` 且会话中尚不存在对应 `messageId` 时，先创建该 assistant 消息再写入快照 `content` 与 `blocks`。

## 4. 状态流转与异常处理

| 场景 | 触发条件 | 确定性处理结果 |
| --- | --- | --- |
| 内层 `LIMIT 5` 返回 5 行 | `detailed.rows.length === 5 <= 1000` | `isLimited = false`，`ResultQuality` 不产生 `RESULT_LIMITED`，允许 `generate_chart` |
| 查询实际命中 1001+ 行 | `detailed.rows.length === 1001 > 1000` | `isLimited = true`，裁切至 1000 行，`ResultQuality` 产生 `RESULT_LIMITED (blocking)` |
| 运行中被用户取消（未到 500ms 轮询） | DB 状态已为 `cancel_requested`，`assertWritable` 或其他写栅栏触发 | 归一化为 `CANCELLED`，`finalize` 原子落库 `status = 'cancelled'` 并推 `done(cancelled)` |
| 心跳租约丢失（非用户取消） | `ownershipLost() === true` 或 `writer_token` 失配且非取消态 | 仍判定 `WRITER_OWNERSHIP_LOST`，不误判为 `cancelled` |
| SSE 收到未知任务 `sequence = 3` | 本地 `generations` 无该 ID | 初始化 `sequence = 0` -> 请求 `after_sequence=0` -> 回放 `1..3` 或应用快照 -> 游标正常推进 |

## 5. 接口与数据变更

- **API / SSE 契约**：
  - `GET /api/conversations/:id/messages`：响应项移除内部泄露字段 `llm_messages`；其余字段完全不变。
  - `@gist/contracts` 中 `SchemaDetailV1.columns[number]` 新增可选字段 `masked?: boolean`（向后兼容）。
- **数据模型与迁移**：无。

## 6. AI 与工具契约

- **`get_schema` 工具返回与说明**：
  - 返回的 `columns` 中，受 `mask` 策略约束的字段附带 `masked: true`。
  - 在 `apps/worker/src/analysis/analysis-tools.ts` 的 `get_schema` 工具描述中补充一句明确约束：标注 `masked: true` 的脱敏字段仅可在简单 `SELECT` 中直接输出，不得用于 `WHERE`、`GROUP BY`、`ORDER BY`、`JOIN`、表达式或 CTE。
- **确定性防线不变**：`SqlExecutor.validate` 对 `mask` / `deny` 列的 AST 硬拦截规则保持不变。
- **Eval 样例**：既有 `evals/analysis/cases.json` 覆盖常规与安全路径；离线 `[auto]` 单测直接锁定 Top-N 绘图、`masked` 透传、消息脱敏、取消竞态与前端补洞。

## 7. 验收标准

- `[auto]` Given `SqlExecutor` 执行 `SELECT channel, SUM(amount) AS total FROM orders GROUP BY channel ORDER BY total DESC LIMIT 5` 且底层返回 5 行，When 调用 `execute`，Then `finalSql` 外层以 `LIMIT 1001` 包裹、`rowCount === 5`、`isLimited === false`；When 底层返回 1001 行，Then `rowCount === 1000`、`isLimited === true`；When 底层恰好返回 1000 行，Then `rowCount === 1000`、`isLimited === false`。
- `[auto]` Given `ConversationService.getMessages` 查询会话消息，When 检查 SQL 与返回结果，Then 查询语句不含 `m.*` 且不包含 `llm_messages`，返回对象不含 `llm_messages` 键，且保留全部既有前端所需字段。
- `[auto]` Given `datasource_column_policy` 为某列配置 `mask`、另一列配置 `deny`，When 调用 `SchemaCatalogService.getSchemaDetail`，Then `deny` 列不存在，`mask` 列含 `masked: true`，普通列不含 `masked: true`。
- `[auto]` Given 某生成任务 `status` 已被置为 `cancel_requested` 但本地 `signal` 尚未 abort 且 `ownershipLost()` 为 `false`，When 调用 `GenerationService.assertWritable` 或在 `ChatService` 触发写栅栏 `WRITER_OWNERSHIP_LOST`，Then 均收敛为 `CANCELLED` 并以 `status = 'cancelled'` 终结，而真正的 `writer_token` 失配仍抛出 `WRITER_OWNERSHIP_LOST`。
- `[auto]` Given 前端流式状态中不存在 `gen-remote`，When SSE 收到 `gen-remote` 的 `sequence = 3` 事件，Then 自动以 `after_sequence=0` 触发 `resync` 并补齐 `sequence 1..3`（在 `events` 模式与 `snapshot` 模式下均正确创建消息并保留完整内容，不丢帧）。
- `[auto]` Given 全部 R1 改动与新增单测完成，When 离线执行 `pnpm check`，Then `build`、`typecheck`、全部 `tests/*.test.cjs` 与 `evals/run.mjs --dry-run` 全绿退出码为 `0`。

## 8. 待定事项

无。确认后切换为 `approved` 并逐文件实施。
