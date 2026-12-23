---
status: approved
module: chat
slice: R5
---

# R5：流式投递瘦身、存储生命周期清理与 `/health` 探针

## 1. 目标与非目标

- **目标**：消除长回答流式输出的 PostgreSQL 写放大、防止事件与草稿表无限膨胀，并补齐进程级依赖健康探针：
  1. **控制面与高频数据面分离**：高频纯文本增量 `text_chunk` 由 Worker 直接写入 Redis Streams（零 PostgreSQL 写事务、不占 `generation.last_sequence`、不入 `generation_event` 与 `outbox_event`）；任务入队（`generation.enqueue`）、结构化工具/活动/图表/表格/错误节点与终态 `done` 保持 PG + Outbox 强一致持久化，并在 PG 提交后由 Worker 走幂等 Lua 快速推送至 Redis Streams 以保证与后续 `text_chunk` 的严格因果顺序。
  2. **过期事件与草稿自动分批清理**：在 Worker 新增 `RetentionCleanupService`，基于 PostgreSQL 事务咨询锁防多副本并发，定期分批清理超过保留期（默认 7 天）的已投递/死信 `outbox_event`、已终结任务的 `generation_event` 与已终结任务的 `analysis_state_draft`，绝不触碰永久保留的 `message`、`conversation_turn`、`query_artifact`、`chart_artifact`、`generation` 与 `analysis_state`。
  3. **API 与 Worker 统一 `/health` 连通性探针**：API 新增 `@Public()` 的 `GET /api/health`，Worker 升级 `GET /health`，均对 PostgreSQL（`SELECT 1`）与 Redis（`PING`）执行带 2 秒超时的真实探测，健康返回 `200 OK`，任一依赖异常返回 `503 Service Unavailable`。
- **非目标**：
  - 不改变 `POST /api/chat`、`GET /api/chat/sync`、`GET /api/chat/events`、取消与重试的外部 URL 与业务行为。
  - 不移除 `outbox_event` 对 `generation.enqueue` 及持久事件的可靠性兜底（OutboxRelay 仍负责 Redis 故障恢复与乱序保底）。
  - 不引入外部指标监控系统（Prometheus/Grafana）或复杂运维调度器。

## 2. 用户流程与交互边界

- **正常流式阅读（延迟更低、PG 压力大幅下降）**：
  - 用户提问后，工具步骤、SQL、表格、图表与流式正文实时推送至浏览器；因持久事件在 PG 提交后即刻快速推入 Redis 且 `text_chunk` 跳过 PG 与 Outbox 轮询，首字与段间延迟较现状显著降低，单轮长回答的 PG 写事务数下降 80% 以上。
- **断线重连与页面刷新（Never break userspace）**：
  - 浏览器刷新时，`GET /api/chat/sync` 返回活动任务最新 `checkpoint` 的 `message.blocks` 与 `last_sequence`；流式结束后 `done` 事件触发前端拉取完整权威消息，确保不漏字、不重复。
  - 弱网丢帧触发 `GET /api/chat/generations/:id/events?after_sequence=` 补洞时：若 `message.blocks` 已包含被 checkpoint 或终态保存的正文块，服务端直接返回 `mode: 'snapshot'` 完整快照覆盖，避免因 `text_chunk` 不再落 `generation_event` 而丢失正文；纯结构化阶段仍支持 `mode: 'events'` 增量补洞。
- **健康检查**：
  - 运维探针或负载均衡访问 `GET /api/health`（无需 JWT）及 Worker `GET /health`，PG 与 Redis 均正常时返回 `200`，任一不可达或超时返回 `503`。

## 3. 业务规则与确定性不变量

### 3.1 高频 `text_chunk` 直推与因果保序

1. **事件分层**：
   - **瞬态流式事件（Ephemeral）**：`text_chunk`（由 `TextEventBuffer` 按 `32ms` 合并碎片），不写 PostgreSQL、不递增 `generation.last_sequence`，直接通过 Redis `XADD {prefix}:{userId}:user * event <json>` 并刷新 24 小时 TTL；载荷显式携带 `ephemeral: true`、`sequence: 0`。Redis 瞬断导致单次 `text_chunk` 推送失败时仅记录告警，不中断分析任务（权威正文持续累积在内存 `blocks` 中，随 `checkpoint` 与 `finalize` 落盘）。
   - **持久控制/证据事件（Durable）**：除 `text_chunk` 外的全部事件（`log*`、`analysis_activity*`、`sql`、`table`、`chart*`、`text` 元数据、`suggestions`、`error`、`done`）继续走 PG 事务内 `enqueueGenerationEvent`（校验 `writer_token` + 递增 `generation.last_sequence` + 写 `generation_event` + 写 `outbox_event`）。
2. **持久事件快速推流与幂等去重**：
   - 持久事件在 PG 提交后，Worker 立即在同任务串行队列内尝试调用与 `OutboxRelayService` 相同的幂等 Lua 脚本（`REDIS_PUBLISH_EVENT_LUA`，基于 `event-dedupe:{eventId}` 与 `sequence <= last` 双重去重）推送至 Redis Streams。
   - 因此，Worker 串行队列严格保证“持久事件（如 `chart`）进入 Redis -> 后续 `text_chunk` 进入 Redis”的因果顺序；API `OutboxRelayService` 轮询到已推送记录时在 Lua 命中去重键直接标记 `published_at = NOW()`，而若 Worker 推送时 Redis 瞬断，OutboxRelay 自动完成重试补发。
3. **前端归并规则（`chat-stream-reconcile.ts`）**：
   - `applyGenerationEvent` 识别 `event.ephemeral === true`：不参与也不推进 `state.sequence` 连续性校验；若任务本地已达终态（`completed / failed / cancelled`）则忽略迟到的瞬态块，否则直接追加渲染。
   - 持久事件（`!event.ephemeral`）保持原有严格单调 `sequence` 去重与跳号补洞逻辑。
4. **历史补洞一致性（API `GenerationService.history`）**：
   - 当 `message.blocks` 中已存在非空的普通正文块（`type === 'text' && !analysis && content`）时，说明已发生不入 `generation_event` 的文本流式输出，`history()` 返回 `mode: 'snapshot'`，以 PG 中权威 `message.blocks` 与 `last_sequence` 一次性对齐客户端状态。

### 3.2 过期数据保留期自动清理

1. **保留期与清理范围**：
   - 默认保留期 `RETENTION_DAYS = 7`（最小 1 天），默认清理周期 `RETENTION_CLEANUP_INTERVAL_MS = 3600000`（1 小时，最小 60 秒），每批最多删除 `1000` 行，避免长事务锁表与 WAL 抖动。
   - **`outbox_event`**：仅删除 `(published_at IS NOT NULL AND published_at < cutoff) OR (dead_lettered_at IS NOT NULL AND dead_lettered_at < cutoff)`，绝不删除待投递记录。
   - **`generation_event`**：仅删除关联 `generation.status IN ('completed', 'failed', 'cancelled') AND generation.completed_at < cutoff` 的记录。
   - **`analysis_state_draft`**：仅删除关联 `generation.status IN ('completed', 'failed', 'cancelled') AND generation.completed_at < cutoff` 的草稿记录。
   - **永久保留边界**：绝不删除 `conversation`、`message`、`conversation_turn`、`generation`、`query_artifact`、`chart_artifact`、`analysis_state`、`datasource_memory*`。
2. **多副本互斥**：清理事务先执行 `pg_try_advisory_xact_lock(hashtextextended('gist-agent:retention-cleanup', 0))`；未获锁直接跳过本轮。

### 3.3 `/health` 连通性探针

1. **探测项与超时**：并发执行 PostgreSQL `SELECT 1` 与 Redis `PING`，单探针独立超时 `2000ms`，异常信息做简洁脱敏（不输出连接串、密码或堆栈）。
2. **HTTP 状态码与响应体**：
   - 全部通过 -> `200 OK`：`{ status: 'ok', process: 'api' | 'worker', checks: { postgres: { status: 'ok', latencyMs }, redis: { status: 'ok', latencyMs } } }`。
   - 任一失败 -> `503 Service Unavailable`：`{ status: 'degraded', process: 'api' | 'worker', checks: { postgres: ..., redis: ... } }`。
3. **鉴权边界**：API 的 `GET /api/health` 标注 `@Public()`，跳过全局 `JwtAuthGuard`。

## 4. 状态流转与异常处理

| 场景 | 触发条件 | 确定性行为 |
| --- | --- | --- |
| `text_chunk` 推送时 Redis 瞬断 | Worker `XADD` 抛错 | 记录 warn 日志并继续执行分析；正文持续保存在内存 `blocks`，最终由 `checkpoint` / `finalize` 持久化，客户端在 `done` 或重连同步时恢复完整内容 |
| 持久事件 PG 提交后 Worker 推送 Redis 失败 | Worker 速推 Lua 抛错 | 吞掉速推异常不回滚已提交的 PG 事务；API `OutboxRelayService` 按原有指数退避从 `outbox_event` 完成兜底投递 |
| 持久事件 Worker 速推成功后 OutboxRelay 再次消费 | `event-dedupe:{eventId}` 已存在 | Lua 脚本命中去重直接返回原 `sequence`，不重复 `XADD`，OutboxRelay 将记录标记 `published_at = NOW()` |
| 清理任务执行时存在并发 Worker 副本 | `pg_try_advisory_xact_lock` 返回 `false` | 本副本直接返回 `{ skipped: true }`，不发生锁等待 |
| PostgreSQL 或 Redis 不可用时请求 `/health` | 探针失败或超过 `2000ms` | 返回 `503 Service Unavailable`，响应体标明具体失败组件及脱敏原因 |

## 5. 接口与数据变更

- **API / SSE 契约**：
  - 新增 `GET /api/health`（`@Public()`）：返回 `200` 或 `503` 依赖探测报告。
  - 更新 Worker `GET /health`：由静态返回升级为 PG + Redis 真实探针（`200` / `503`）。
  - SSE `GenerationStreamEvent`（`@gist/contracts`）新增可选布尔字段 `ephemeral?: boolean`，仅在直推 `text_chunk` 时为 `true`。
- **数据模型与迁移**：
  - 无表结构或列变更。
  - `packages/database/src/schema.ts` 新增两条幂等辅助索引加速保留期清理（向后完全兼容，不影响 `assertSchemaColumns`）：
    - `CREATE INDEX IF NOT EXISTS idx_outbox_retention ON outbox_event(published_at) WHERE published_at IS NOT NULL;`
    - `CREATE INDEX IF NOT EXISTS idx_generation_completed_at ON generation(completed_at) WHERE completed_at IS NOT NULL;`
- **配置项（`@gist/config` 与 `.env.example`）**：
  - 新增可选环境变量 `RETENTION_DAYS`（默认 `7`）与 `RETENTION_CLEANUP_INTERVAL_MS`（默认 `3600000`）。

## 6. AI 与工具契约

无（本切片仅优化流式传输、历史表清理与进程健康探针，不涉及 Prompt、模型或工具协议变更）。

## 7. 验收标准

- `[auto]` Given Worker `GenerationService` 发射 20 次 `text_chunk` 与 2 次持久事件（`analysis_activity`、`chart`），When 通过替身数据库与替身 Redis 执行 `emitter` + `drain`，Then 全部 `text_chunk` 零 PG 写事务且带 `ephemeral: true` 直推 Redis Streams，而 2 次持久事件按序写 PG 并经幂等 Lua 推送至 Redis，且因果顺序严格满足 `activity -> text_chunk -> chart -> text_chunk`。
- `[auto]` Given 前端 `reconcileIncomingEvent` / `applyGenerationEvent`，When 在 `seq=1` 后收到多个 `ephemeral: true` 的 `text_chunk`，再收到 `seq=2` 持久事件，Then 所有 `text_chunk` 正常增量渲染且不触发假 `gap` 补洞，`seq=2` 连续应用；当任务已 `completed` 后收到迟到 `ephemeral` 块时直接忽略。
- `[auto]` Given API `GenerationService.history`，When 目标任务 `message.blocks` 已含非空普通正文块且客户端从 `after=0` 请求补洞，Then 返回 `mode: 'snapshot'` 防止正文丢失；当尚无正文块且持久事件连续时仍返回 `mode: 'events'`。
- `[auto]` Given `RetentionCleanupService.cleanupOnce`，When 在替身事务中获锁执行清理，Then 按保留期与批上限分别仅清理过期已发布/死信 `outbox_event`、已终结过期 `generation_event` 与 `analysis_state_draft`，不触碰活跃任务与 `message`/`query_artifact`/`analysis_state`；当咨询锁未获取时安全跳过返回 `{ skipped: true }`。
- `[auto]` Given API 与 Worker 健康检查逻辑，When PG 与 Redis 探针均成功时返回 `200` 且 `status: 'ok'`；When 任一探针抛错或超时时抛出 `503 ServiceUnavailableException` 且 `status: 'degraded'`。
- `[auto]` Given `pnpm check` 离线验证流水线，When 执行全量构建、类型检查、单测与 `eval --dry-run`，Then 全部通过。
- `[manual]` Given 本地启动完整栈并向 Agent 提问生成长篇图文分析，When 流式输出期间刷新浏览器或断网重连，Then 恢复显示完整内容且最终状态一致；访问 `GET /api/health` 与 Worker `GET /health` 返回 `200` 探测详情，停止 Redis 后返回 `503`。

## 8. 待定事项

无。
