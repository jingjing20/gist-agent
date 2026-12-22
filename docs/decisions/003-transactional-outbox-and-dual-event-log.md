---
status: accepted
---

# ADR-003：跨进程任务与流式事件采用 PostgreSQL Outbox 双层投递

## 1. 背景与问题

系统跨越 PostgreSQL（权威业务状态）与 Redis（BullMQ 任务队列 + Redis Streams 实时 SSE 流）两套存储：
- 在创建任务（`POST /api/chat`）时，若先提交 PG 事务再同步调 Redis 入队，一旦进程崩溃或 Redis 瞬断，就会产生永远停留在 `pending` 且无队列 Job 的孤儿任务；反之先入队再提交事务则可能出现 Worker 查不到数据库记录的竞态。
- 在流式推送事件时，浏览器 SSE 可能因页面刷新、移动网络切换随时断连，单纯依赖内存广播或仅存 Redis 短暂流会丢失中间结构化步骤（如 SQL、表格引用、错误终态）。

## 2. 决策

采用 **PostgreSQL 事务性发件箱（`outbox_event`）+ 持久化事件表（`generation_event`）+ Redis Streams** 的双层投递架构：

1. **原子入箱**：
   - API `createTurn` 在写入 `message`、`generation`、`conversation_turn` 的同一 PG 事务内插入 `outbox_event (type = 'generation.enqueue')`。
   - Worker 每次发布事件及 `finalize` 写入终态 `done` 时，在校验 `writer_token` 并递增 `generation.last_sequence` 的同一 PG 事务内写入 `generation_event`（供历史精确补洞）与 `outbox_event (type = 'generation.event')`。
2. **有序幂等中继（`OutboxRelayService`）**：
   - API 进程使用 `FOR UPDATE SKIP LOCKED` 批量认领待投递记录；针对 `generation.event` 增加前序未发布序号存在性检查，确保同一任务的事件按 `sequence` 严格升序写入 Redis。
   - BullMQ 以 `generationId` 作为 `jobId` 去重；Redis Streams 通过 Lua 脚本按 `eventId` 去重写入单用户聚合流，支持单条 SSE 连接承载该用户多会话并发消息。
   - 投递失败按指数退避重试，载荷格式损坏（`INVALID_*`）自动隔离至 `dead_lettered_at` 死信标记。

## 3. 权衡与代价

- **收益**：彻底消除了 PG 与 Redis 之间的双写不一致窗口；客户端具备“Redis Stream 实时游标 + PG `generation_event` 精确补洞 + `message.blocks` 快照兜底”三级容灾能力。
- **代价（已识别待优化项）**：当前将这一重型强一致机制不加区分地应用到了每一个高频 `text_chunk` 文本碎片上，导致单次流式回答产生数十次 PG 行锁写事务以及最高 250ms 的轮询搬运延迟，同时 `outbox_event` 与 `generation_event` 缺少自动归档清理。后续将在 [Roadmap R5](../product/roadmap.md) 中保留任务入队、关键结构化节点与终态的 Outbox 强一致，而将高频纯文本 `text_chunk` 分离为直推 Redis Streams。

## 4. 关联文档

- [全局技术架构](../architecture/overview.md)
- [会话、生成生命周期与流式交付模块概要设计](../modules/chat/overview.md)
- [生成任务生命周期、租约与流式补洞契约](../modules/chat/features/generation-and-stream-delivery.md)
