---
status: approved
module: chat
---

# 会话、生成生命周期与流式交付模块概要设计（Chat & Delivery）

## 1. 模块定位与职责

本模块负责管理用户的对话会话与消息历史，编排异步生成任务（`Generation`）从创建、入队、并发控流、互斥认领、实时流式投递、断线补洞恢复到取消/超时/僵尸回收的完整执行壳层。

- **负责**：`conversation` 创建/列表/消息读取/级联清理、`POST /api/chat` 幂等创建轮次、Outbox 异步中继（投递 BullMQ 任务与 Redis Streams 事件）、Worker 三级并发信号量（全局/供应商/单用户）与 `writer_token` 写入租约、单用户多会话复用 SSE 通道、前端按 `sequence` 去重补洞与快照回退、任务取消与重试创建。
- **不负责**：模型 Prompt 组装、工具选择循环与 SQL/图表执行逻辑（均归属 Analysis 内核，由 Worker `ChatService` 通过执行壳层委托调用）。

## 2. 核心业务流程与机制

### 2.1 四层实体职责分离

同一轮问答在数据库中拆分为四个职责正交的实体，避免用聊天文本充当执行状态机：
- `conversation`：用户会话容器，持有标题与默认 `datasource_id`。
- `message`：前端渲染单元（成对创建 `user` 消息与初始为空的 `assistant` 消息），`assistant.blocks` 保存过程块、正文、图表/表格引用与错误快照。
- `conversation_turn`：分析历史账本（按会话内 `sequence` 递增），仅 `status = 'completed'` 的轮次产出 `final_answer` 供后续轮次上下文引用。
- `generation`：单次异步执行的权威状态机（`pending -> starting -> running -> completed | failed | cancelled`，以及中间态 `cancel_requested`）。点击“重试”不会原地修改旧 `generation`，而是读取原请求消息重新调用创建流程生成一对新消息与新 `generation`。

### 2.2 事务创建与互斥执行壳层

1. **创建与并发门禁（API `GenerationService.createTurn`）**：在单事务内按顺序获取用户级与会话级 `pg_advisory_xact_lock`，核验 `(user_id, idempotency_key)` 幂等（同键异参返 `403`）、单会话无活动任务（否则返 `409 CONVERSATION_GENERATION_ACTIVE`，同时受部分唯一索引 `uk_generation_conversation_active` 保护）、单用户活动任务数未超上限（默认 5，超限返 `429`）；锁定提交瞬间的 `clock_timestamp()` 作为 `context_upper_bound`，原子写入两条 `message`、`generation`、`conversation_turn` 与 `outbox_event(generation.enqueue)`，立即返回 `202 Accepted`。
2. **认领与租约心跳（Worker `ChatService`）**：Worker 收到 BullMQ Job 后，先向 Redis 申请三级带过期时间的 ZSET 并发许可（`GenerationReliabilityService`），再以条件 `UPDATE ... WHERE status='pending' AND writer_token IS NULL` 写入随机 `writer_token` 并创建 `generation_attempt`；执行期间每 5 秒续期 PG `writer_heartbeat_at` 与 Redis 租约，同时每 500ms 检查失锁或 `cancel_requested` 以触发统一 `AbortController`（单任务硬超时上限 120 秒）。
3. **僵尸回收（`ZombieGenerationMonitorService`）**：Worker 定时扫描心跳超过 `2 * leaseTtlMs`（默认 40 秒）的活动任务及排队超时的 `pending` 任务，在事务内原子收敛为 `failed (WORKER_LOST)` 或 `cancelled` 并补发终态 `done` 事件。

### 2.3 双层事件流与前端恢复

- **服务端投递**：Worker 通过 `TextEventBuffer` 合并连续文本碎片，每个事件在 `writer_token` 行锁校验下递增 `generation.last_sequence`，同事务写入 `generation_event` 与 `outbox_event(generation.event)`；API `OutboxRelayService` 按同任务 `sequence` 严格顺序认领 Outbox，通过 Lua 去重脚本双写 Redis 任务流与单用户聚合流（`{prefix}:{userId}:user`，保留 24 小时），由 `GET /api/chat/events?after=<streamId>` SSE 实时推送给浏览器。
- **客户端恢复（`apps/web/src/stores/chat.ts`）**：应用加载后先调 `GET /api/chat/sync` 对齐活动任务与最新 `eventCursor`，再建立单条用户级 SSE 连接；收到事件按每个任务的本地 `sequence` 校验连续性，若发生跳号（`event.sequence > state.sequence + 1`）则调用 `GET /api/chat/generations/:id/events?after_sequence=` 从 PG 精确补齐缺失事件，无法连续补齐时自动回退至 `message.blocks` 最新快照。

详细状态机、锁条件与异常契约见 L3 [生成任务生命周期、租约与流式补洞契约](features/generation-and-stream-delivery.md)。

## 3. 数据归属与关键不变量

- **权威写入表**：`conversation`、`message`、`conversation_turn`、`generation`、`generation_attempt`、`generation_event`、`outbox_event`、`generation_metric`、`generation_trace_span`。
- **核心不变量**：
  - **PostgreSQL 为唯一权威状态源**：BullMQ 与 Redis Streams 仅承担调度与低延迟通知，任何时刻 Redis 重启或流过期后，客户端仍可通过 PG 中的 `generation`、`message.blocks` 与 `generation_event` 恢复一致终态。
  - **无 `writer_token` 严禁写中间产物**：失去 `writer_token` 的旧 Worker 进程在任何写点（checkpoint、事件发布、Artifact 落库、终态提交）均被数据库条件更新拒绝。
  - **删会话先清 Outbox**：`ConversationService.remove` 在会话咨询锁与 `generation` 行锁保护下先显式删除关联 `outbox_event`（无外键），再级联删除 `conversation`。

## 4. 跨模块协作契约

- **驱动 Analysis 内核**：Worker `ChatService` 将 `GenerationIdentity`、`AbortSignal`、带缓冲的 `emitter`、`assertWritable` 与 `checkpoint` 回调传入 Analysis 模块；当且仅当任务以 `completed` 终结时，在 `finalize` 同一数据库事务内调用 `promoteAnalysisDraft` 提交本轮分析状态草稿。
- **记录运行时配置快照**：任务创建时在 `generation` 行固化 `ANALYSIS_RUNTIME_VERSIONS`（Prompt、工具集、上下文、口径、Schema 策略版本）及 `context_upper_bound` 时间锚点。

## 5. 现存设计问题与演进方向（对应 Roadmap R1 / R5）

1. **`getMessages` 泄露内部 `llm_messages`（R1）**：`SELECT m.*` 把工具调用原始 JSON 与模型内部 `reasoning_content` 返回给了前端接口，需改为显式列查询。
2. **取消请求与写入栅栏竞态（R1）**：用户取消将状态置为 `cancel_requested` 后，若 Worker 恰好在 500ms 轮询前调用 `assertWritable` 或 `publish`（仅允许 `starting | running`），会先抛 `WRITER_OWNERSHIP_LOST`，需在错误归一化时优先核对取消标志以确保终态稳定落为 `cancelled`。
3. **前端首帧未知任务跳号漏补洞（R1）**：当新建任务 `202` 响应晚于 SSE 第 2 帧到达或跨标签页并发时，`resync` 因 `generations[id]` 尚未初始化而直接返回，接着外层推进了 `streamId` 游标导致漏帧。
4. **逐 Chunk PG 事务写放大与历史表无清理（R5）**：每个流式文本块均走 PG 行锁 + Outbox 轮询，且 `generation_event / outbox_event` 无过期回收机制。

上游：[产品概要设计](../../product/overview.md)、[全局技术架构](../../architecture/overview.md)、[ADR-003](../../decisions/003-transactional-outbox-and-dual-event-log.md)。
