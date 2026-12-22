---
status: approved
module: chat
slice: V0-baseline
---

# 生成任务生命周期、租约与流式补洞契约

## 1. 目标与非目标

- **目标**：明确一次异步问答（`Generation`）在 API、PostgreSQL、Redis（BullMQ + Streams）、Worker 与浏览器之间的确定性状态流转、互斥写入租约与断线补洞恢复规则，作为后续 R1 / R5 重构时不可破坏的用户态行为基线。
- **非目标**：不规定 Analysis Agent 内部的提示词措辞、工具决策顺序或 SQL 校验细节（见 [analysis-state-and-evidence-gate.md](../../analysis/features/analysis-state-and-evidence-gate.md)）。

## 2. 用户流程与交互边界

1. **提交问题**：用户发送消息后前端乐观插入用户消息，携带随机 `Idempotency-Key` 请求 `POST /api/chat`；收到 `202 Accepted` 后绑定服务端 `userMessageId`、`responseMessageId` 与 `generationId`（初始 `pending`）。
2. **流式阅读**：单条用户级 SSE（`GET /api/chat/events?after=<streamId>`）持续接收当前用户所有会话的增量事件（步骤日志、活动卡片、SQL、表格、图表、正文块与追问建议）。
3. **停止与重试**：点击“停止”调用 `POST /api/chat/generations/:id/cancel` 将状态置为 `cancel_requested`，待后台安全中断后收敛为 `cancelled` 并保留已收到的部分内容；终态为 `failed` 或 `cancelled` 时点击“重新分析”调用 `POST /api/chat/generations/:id/retry`，创建全新一轮消息与 `generation`。
4. **刷新与弱网恢复**：页面刷新或 SSE 重连时，先经 `GET /api/chat/sync` 拉取活动任务与当前 Redis 游标，再对落后序号调用 `GET /api/chat/generations/:id/events?after_sequence=` 补齐；关闭浏览器标签页不会取消后台正在运行的任务。

## 3. 业务规则与确定性不变量

- **幂等与并发上限**：
  - 同一 `(user_id, idempotency_key)` 且 `request_hash` 一致时返回原四元组 ID；`request_hash` 不一致返回 `403 Forbidden`。
  - 同一 `conversation_id` 任意时刻最多存在 1 个状态属于 `('pending', 'starting', 'running', 'cancel_requested')` 的任务（由咨询锁与部分唯一索引 `uk_generation_conversation_active` 双重保证），冲突返回 `409 CONVERSATION_GENERATION_ACTIVE`。
  - 单用户并发活动任务上限由 `USER_GENERATION_CONCURRENCY_LIMIT`（默认 `5`）控制，超限返回 `429 Too Many Requests`。
- **三级执行信号量**：Worker 认领任务前必须同时获得 Redis 全局（默认 `20`）、模型供应商（默认 `10`）与单用户（默认 `5`）三级带 TTL 租约；等待超过 `semaphoreWaitMs`（默认 `2000ms`）未获许可则抛出 `GENERATION_CAPACITY_UNAVAILABLE` 交由 BullMQ 指数退避重试（最多 5 次，耗尽后 `failQueued` 落为 `failed`）。
- **单写者栅栏（`writer_token`）**：Worker 通过 `WHERE id = ? AND status = 'pending' AND writer_token IS NULL` 原子认领并写入随机 UUID `writer_token`；后续所有 `checkpointMessage`、事件入箱、Artifact 创建、状态草稿保存与 `finalize` 均必须在 SQL 条件中核验 `writer_token` 匹配，终结时将 `writer_token` 清为 `NULL`。
- **双游标保序与去重**：
  - `generation.last_sequence`（1..N 连续整数）：单任务内逻辑序号，受 `generation_event` 表 `UNIQUE(generation_id, sequence)` 约束；`OutboxRelayService` 仅在不存在更小未发布、非死信序号时才投递下一条事件，Redis Lua 脚本以 `eventId` 去重。
  - `streamId`（`<ms>-<seq>`）：单用户 Redis Stream 物理游标，仅用于维持 SSE 增量读取位置。

## 4. 状态流转与异常处理

### 4.1 状态流转

```mermaid
stateDiagram-v2
    [*] --> pending: API createTurn 事务提交
    pending --> starting: Worker claim 写入 writer_token
    starting --> running: 记录 generation_attempt 后激活
    pending --> cancel_requested: 用户请求取消
    starting --> cancel_requested: 用户请求取消
    running --> cancel_requested: 用户请求取消
    running --> completed: Agent 正常结束 & promoteAnalysisDraft 成功
    running --> failed: 超时 / 模型或工具不可恢复错误 / 失锁 / 草稿版本冲突
    pending --> failed: BullMQ 重试耗尽 或 排队超时 (ZombieMonitor)
    cancel_requested --> cancelled: Worker 中断收敛 或 ZombieMonitor 回收无主取消
    starting --> failed: 心跳超时 > 2 * leaseTtlMs (WORKER_LOST)
    running --> failed: 心跳超时 > 2 * leaseTtlMs (WORKER_LOST)
```

严禁任何路径将 `cancel_requested` 转换为 `completed`（SQL `finalize` 条件显式拦截：`status <> 'cancel_requested'` 才允许 `completed`）。

### 4.2 核心异常矩阵

| 场景 | 触发条件 | 错误码（`error_code`） | 系统持久化与恢复行为 |
| --- | --- | --- | --- |
| 单轮执行超时 | Worker `runGeneration` 超过 `min(CHAT_TIMEOUT_MS, 120s)` | `ANALYSIS_TIMEOUT` | 触发 `AbortController` 中断 LLM 流与只读 SQL（`pg_cancel_backend`），保留已产出 `blocks`，追加错误块并落为 `failed` |
| 用户主动取消 | API 更新为 `cancel_requested` | `CANCELLED` | Worker 500ms 轮询感知后中断执行栈，保留已产出部分内容，落为 `cancelled`（不提升本轮状态草稿） |
| Worker 崩溃或失锁 | 心跳停止超过 `2 * leaseTtlMs`（默认 40s） | `WORKER_LOST` | `ZombieGenerationMonitorService` 清空 `writer_token`、标记 `failed` 并补发终态 `done` 事件；旧进程若苏醒因失锁无法再写入 |
| 草稿提升冲突 | `finalize(completed)` 时 `analysis_state.revision != draft.base_revision` | `INTERNAL_ERROR` | 回滚 `completed` 事务，降级执行 `finalize('failed')`，提示用户重新发起分析 |
| SSE 乱序或断连丢帧 | 前端收到 `event.sequence > local.sequence + 1` | 无（透明恢复） | 调用历史接口：若 PG 中后续事件连续（且终态含 `done`）则返回 `mode: 'events'` 逐条回放；否则返回 `mode: 'snapshot'` 直接覆盖 `message.content / blocks` |

## 5. 接口与数据变更

- **API 契约（现行基线）**：
  - `POST /api/chat`（Header: `Idempotency-Key`）-> `202 { generationId, conversationId, userMessageId, responseMessageId }`
  - `GET /api/chat/sync?known_generation_ids=` -> `200 { eventCursor, activeGenerations, reconciledGenerations }`
  - `GET /api/chat/events?after=<streamId>` -> `200 text/event-stream`（每 15s 无事件发送 `: heartbeat`）
  - `GET /api/chat/generations/:id/events?after_sequence=<n>` -> `200 { mode: 'events', events, lastSequence } | { mode: 'snapshot', snapshot }`
  - `POST /api/chat/generations/:id/cancel` -> `200`
  - `POST /api/chat/generations/:id/retry` -> `201`（同 `POST /api/chat` 返回新四元组）
- **数据表**：`generation`、`generation_attempt`、`generation_event`、`outbox_event`、`conversation_turn`、`message`（DDL 以 `packages/database/src/schema.ts` 为准）。

## 6. AI 与工具契约

无（本规范定义模型无关的异步执行与流式传输壳层）。

## 7. 验收标准

- `[auto]` Given 同一用户以相同 `Idempotency-Key` 和相同请求体重复调用 `POST /api/chat`，When 并发或顺序到达，Then 仅创建一条 `generation` 并返回相同的 `generationId`。
- `[auto]` Given 客户端断开 SSE 连接，When `stream()` 阻塞在 Redis `xread` 上收到 `close` 事件，Then 立即释放复制的 Redis 连接且不抛出未捕获的 `Connection is closed.` 异常（已由 `tests/generation-stream.test.cjs` 覆盖）。
- `[auto]` Given 任务处于 `running` 且已产出 3 条事件，When 客户端仅收到 `sequence=1` 后收到 `sequence=3`，Then 客户端触发 `resync` 从 `generation_event` 精确补齐 `sequence=2` 并保持渲染顺序一致。
- `[manual]` Given 分析正在流式输出，When 用户刷新浏览器页面，Then 页面自动恢复已输出步骤并继续流畅接收剩余流式正文直至 `done`。

## 8. 待定事项

无（现行 V0 基线已落地；已知的取消与写入栅栏竞态、未知任务首帧补洞与逐 Chunk 写放大改进已排入 Roadmap R1 与 R5，动手前将在对应切片修订本契约）。
