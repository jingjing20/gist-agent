---
status: approved
module: chat
---

# 会话、生成生命周期与流式交付模块概要设计（Chat & Delivery）

## 1. 模块定位与职责

本模块负责管理用户的对话会话与消息历史，编排异步生成任务（`Generation`）从创建、入队、并发控流、互斥认领、实时流式投递、断线补洞恢复到取消/超时/僵尸回收的完整执行壳层。

- **负责**：`conversation` 创建/列表/消息读取/级联清理、`POST /api/chat` 幂等创建轮次、Outbox 异步中继（投递 BullMQ 任务与持久事件兜底）、Worker 三级并发信号量（全局/供应商/单用户）与 `writer_token` 写入租约、高频正文直推与持久事件分层流式交付、单用户多会话复用 SSE 通道、前端按 `sequence` 去重补洞与快照回退、任务取消与重试创建、过期事件/草稿定期清理及 API/Worker `/health` 连通性探针。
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
3. **僵尸回收与生命周期清理**：
   - `ZombieGenerationMonitorService`：Worker 定时扫描心跳超过 `2 * leaseTtlMs`（默认 40 秒）的活动任务及排队超时的 `pending` 任务，在事务内原子收敛为 `failed (WORKER_LOST)` 或 `cancelled` 并补发终态 `done` 事件。
   - `RetentionCleanupService`：Worker 通过 PostgreSQL 事务咨询锁（`gist-agent:retention-cleanup`）防多副本并发，定期按每批 1000 行清理超过 `RETENTION_DAYS`（默认 7 天）的已发布/死信 `outbox_event`、已终结任务的 `generation_event` 与 `analysis_state_draft`，绝不触碰永久保留的 `message`、`conversation_turn`、`generation`、`query_artifact`、`chart_artifact` 与 `analysis_state`。

### 2.3 分层事件流、前端恢复与健康探针

- **控制面与高频数据面分离**：
  - **持久事件（Durable）**：除 `text_chunk` 外的结构化事件（`analysis_activity / sql / table / chart / error / done` 等）在 `writer_token` 行锁校验下递增 `generation.last_sequence`，同事务写入 `generation_event` 与 `outbox_event(generation.event)`；PG 提交后 Worker 立即在串行队列内调用共享幂等 Lua（`REDIS_PUBLISH_EVENT_LUA`，按 `eventId` 与 `sequence` 去重）快速推入 Redis Streams，API `OutboxRelayService` 负责在 Redis 瞬断场景下从 `outbox_event` 按序兜底重试。
  - **瞬态流式事件（Ephemeral）**：高频纯文本增量 `text_chunk` 经 `TextEventBuffer`（`32ms` 窗口）合并后直接写入单用户 Redis Stream（`{prefix}:{userId}:user`，`ephemeral: true`、`sequence: 0`，保留 24 小时），零 PostgreSQL 写事务，权威正文随工具边界 `checkpoint` 与终态 `finalize` 落盘。
- **客户端恢复（`apps/web/src/stores/chat.ts` & `chat-stream-reconcile.ts`）**：应用加载后先调 `GET /api/chat/sync` 对齐活动任务与最新 `eventCursor`，再建立单条用户级 SSE 连接；瞬态 `text_chunk` 直接追加渲染且在任务达终态后忽略迟到块；持久事件按本地 `sequence` 校验连续性，若发生跳号则调用 `GET /api/chat/generations/:id/events?after_sequence=` 补齐——当 `message.blocks` 已含非空正文块或事件不连续时返回 `mode: 'snapshot'` 对齐快照，纯前置结构化阶段返回 `mode: 'events'` 增量回放。
- **进程健康探针**：API 暴露 `@Public()` 的 `GET /api/health`，Worker 暴露 `GET /health`，均并发探测 PostgreSQL（`SELECT 1`）与 Redis（`PING`），单探针 2 秒超时，健康返 `200`，异常返 `503` 及脱敏错误摘要。

详细状态机、锁条件与分层流式契约见 L3 [生成任务生命周期、租约与流式补洞契约](features/generation-and-stream-delivery.md) 及 [R5：流式投递瘦身、存储生命周期清理与 `/health` 探针](features/r5-stream-slimming-retention-and-health.md)。

## 3. 数据归属与关键不变量

- **权威写入表**：`conversation`、`message`、`conversation_turn`、`generation`、`generation_attempt`、`generation_event`、`outbox_event`、`generation_metric`、`generation_trace_span`。
- **核心不变量**：
  - **PostgreSQL 为唯一权威状态源**：BullMQ 与 Redis Streams 仅承担调度与低延迟通知，任何时刻 Redis 重启或流过期后，客户端仍可通过 PG 中的 `generation`、`message.blocks` 与 `generation_event` 恢复一致终态。
  - **无 `writer_token` 严禁写中间产物**：失去 `writer_token` 的旧 Worker 进程在任何写点（checkpoint、事件发布、Artifact 落库、终态提交）均被数据库条件更新拒绝。
  - **删会话先清 Outbox**：`ConversationService.remove` 在会话咨询锁与 `generation` 行锁保护下先显式删除关联 `outbox_event`（无外键），再级联删除 `conversation`。

## 4. 跨模块协作契约

- **驱动 Analysis 内核**：Worker `ChatService` 将 `GenerationIdentity`、`AbortSignal`、带缓冲的 `emitter`、`assertWritable` 与 `checkpoint` 回调传入 Analysis 模块；当且仅当任务以 `completed` 终结时，在 `finalize` 同一数据库事务内调用 `promoteAnalysisDraft` 提交本轮分析状态草稿。
- **记录运行时配置快照**：任务创建时在 `generation` 行固化 `ANALYSIS_RUNTIME_VERSIONS`（Prompt、工具集、上下文、口径、Schema 策略版本）及 `context_upper_bound` 时间锚点。

## 5. 演进状态

R1（取消与写入栅栏竞态、未知任务首帧补洞）与 R5（高频 `text_chunk` 直推 Redis Streams、持久事件快路径幂等推流、过期事件/草稿保留期清理与 `/health` 依赖探针）均已完成并同步至本模块契约。

上游：[产品概要设计](../../product/overview.md)、[全局技术架构](../../architecture/overview.md)、[ADR-003](../../decisions/003-transactional-outbox-and-dual-event-log.md)。
