---
status: accepted
---

# ADR-003：跨进程任务与流式事件采用 PostgreSQL Outbox 双层投递

## 1. 背景与问题

系统跨越 PostgreSQL（权威业务状态）与 Redis（BullMQ 任务队列 + Redis Streams 实时 SSE 流）两套存储：
- 在创建任务（`POST /api/chat`）时，若先提交 PG 事务再同步调 Redis 入队，一旦进程崩溃或 Redis 瞬断，就会产生永远停留在 `pending` 且无队列 Job 的孤儿任务；反之先入队再提交事务则可能出现 Worker 查不到数据库记录的竞态。
- 在流式推送事件时，浏览器 SSE 可能因页面刷新、移动网络切换随时断连，单纯依赖内存广播或仅存 Redis 短暂流会丢失中间结构化步骤（如 SQL、表格引用、错误终态）。

## 2. 决策

采用 **控制面 PostgreSQL Outbox 强一致 + 高频正文直推 Redis Streams** 的分层投递架构：

1. **原子入箱与快路径保序**：
   - API `createTurn` 在写入 `message`、`generation`、`conversation_turn` 的同一 PG 事务内插入 `outbox_event (type = 'generation.enqueue')`。
   - Worker 发布持久控制/证据事件（`analysis_activity / sql / table / chart / error / done` 等非 `text_chunk` 事件）及 `finalize` 写入终态 `done` 时，在校验 `writer_token` 并递增 `generation.last_sequence` 的同一 PG 事务内写入 `generation_event` 与 `outbox_event (type = 'generation.event')`；PG 提交后立即在同任务串行队列内尝试调用共享幂等 Lua 脚本（`REDIS_PUBLISH_EVENT_LUA`，按 `eventId` 与 `sequence` 双重去重）推送至 Redis Streams，确保与后续 `text_chunk` 的严格因果顺序。
2. **高频正文直推（Ephemeral）**：
   - 纯文本增量 `text_chunk` 经 `TextEventBuffer`（`32ms` 合并窗口）后不写 PostgreSQL，直接通过 `REDIS_PUBLISH_EPHEMERAL_LUA` 写入单用户聚合流（`ephemeral: true, sequence: 0`）；权威正文随工具边界 `checkpoint` 与终态 `finalize` 落盘，补洞请求在 `message.blocks` 含正文块时自动返回 `mode: 'snapshot'` 对齐。
3. **有序幂等中继与保留期回收**：
   - API `OutboxRelayService` 使用 `FOR UPDATE SKIP LOCKED` 批量认领待投递记录；针对 `generation.event` 复用与 Worker 完全相同的 `REDIS_PUBLISH_EVENT_LUA`——Redis 正常时命中去重键直接标记已发布，Worker 推流遇 Redis 瞬断时自动完成指数退避重试补发；载荷损坏（`INVALID_*`）隔离至 `dead_lettered_at`。
   - Worker `RetentionCleanupService` 通过 PG 事务咨询锁定期分批清理超过保留期（默认 7 天）的已发布/死信 `outbox_event`、已终结任务的 `generation_event` 与 `analysis_state_draft`，不影响永久保留的 `message` 与 `query_artifact`。

## 3. 权衡与代价

- **收益**：既消除了 PG 与 Redis 在任务入队和关键证据/终态上的双写不一致窗口，又避免了逐 Chunk 写 PG 带来的行锁写放大与轮询延迟；客户端保留“Redis Stream 实时游标 + PG `generation_event` 前置精确补洞 + `message.blocks` 快照兜底”三级容灾能力，且日志表容量可控。
- **代价**：当流式输出正文期间发生 Redis 瞬断时，客户端在断线窗口内可能暂时少看部分中间字块，但权威正文仍会在 `checkpoint` / 终态 `done` 拉取时完整恢复，不丢失数据。

## 4. 关联文档

- [全局技术架构](../architecture/overview.md)
- [会话、生成生命周期与流式交付模块概要设计](../modules/chat/overview.md)
- [生成任务生命周期、租约与流式补洞契约](../modules/chat/features/generation-and-stream-delivery.md)
