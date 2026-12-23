# 全局技术架构设计

> 状态：已生效（基于当前代码库真实架构整理，随重构演进同步更新）。本文定义部署拓扑、Workspace 包职责、数据库双连接隔离、23 张平台表的写入归属、异步任务与事件投递链路及安全防线。现存架构缺陷与改造计划见 [产品迭代路线]( ../product/roadmap.md)。

## 1. 架构目标与核心取舍

Gist Agent 的架构围绕四个核心工程诉求构建：
1. **长耗时 AI 任务与 Web 连接解耦**：单轮数据分析包含多步工具调用与 SQL 查询（耗时数秒至数十秒），浏览器刷新、弱网抖动或切走页面绝不能导致后台分析中断或状态损坏。
2. **模型不可信假设（Zero-Trust for LLM）**：大模型输出被视为不可信输入——SQL 必须经 AST 校验与只读数据库事务双重隔离，图表必须引用真实查询证据而不能手写数据点，正式口径不得由模型静默覆盖。
3. **跨轮状态一致性**：失败或被取消的分析轮次不得污染会话的正式分析条件，状态升级必须与任务成功终结同事务原子完成。
4. **单仓库低运维成本**：采用 `pnpm` Monorepo 统一管理前端、API、Worker 与共享契约，基础设施仅依赖 PostgreSQL 与 Redis。

## 2. 部署拓扑与 Workspace 结构

```mermaid
flowchart LR
    Browser["Vue 3 Web (apps/web)"] -->|"REST + 单用户 SSE"| API["NestJS API (apps/api)"]
    API -->|"读写事务 / Outbox"| PG[("PostgreSQL 17")]
    API <-->|"Outbox Relay 投递\n& XREAD 订阅流"| Redis[("Redis 7\nBullMQ + Streams")]
    Redis -->|"BullMQ Job"| Worker["NestJS Worker (apps/worker)"]
    Worker -->|"租约 / 状态 / 证据 / 事件"| PG
    Worker -->|"专用只读连接池\n(AGENT_DB_USER)"| PG
    Worker -->|"Chat Completions Stream"| LLM["OpenAI-Compatible LLM"]
    API -->|"字段注释建议 / 首页推荐"| LLM
    API -->|"密码重置邮件"| SMTP["SMTP Server"]
```

| 工作区单元 | 技术栈 | 职责边界 |
| --- | --- | --- |
| `apps/web` | Vue 3、Pinia、Vue Router、Tailwind、reka-ui、ECharts、`sql-formatter` | 页面路由、流式消息块归并渲染、SSE 游标维护与断线补洞、图表渲染与数据源/口径管理交互 |
| `apps/api` | NestJS、Passport JWT、Multer、`csv-parser`、`xlsx` | 鉴权与账号、数据源 CRUD 与文件导入建表、列注释增强、口径管理、会话与任务创建（`202 Accepted`）、Outbox Relay 投递器、用户级 SSE 流与证据分页读取 |
| `apps/worker` | NestJS、BullMQ、`node-sql-parser` | 消费生成队列、三层并发信号量租约、`writer_token` 心跳续期、僵尸任务回收、`AnalysisAgent` 工具决策循环、只读 SQL 执行、结果质量评估、证据落库与追问推荐 |
| `packages/contracts` | 纯 TypeScript | 跨端共享状态枚举、错误码、SSE 事件协议、Artifact / AnalysisState / Memory 契约与队列载荷运行时校验 |
| `packages/config` | `dotenv` | 统一加载工作区环境变量，收敛主库连接、Agent 只读连接、Worker 并发/租约参数与生产环境 `JWT_SECRET` / `AGENT_DB_USER` 强制校验 |
| `packages/database` | `pg` | 双连接池封装（读写池 + `BEGIN READ ONLY` 只读池）、`? -> $n` 参数占位符转换、23 张平台表 DDL 与启动列校验、数据源权限查询、Memory 仓库、事件与草稿提升事务助手 |
| `packages/llm` | `openai`、`langsmith` | OpenAI 兼容流式客户端（支持可选 `thinking` / `reasoning_effort` 参数透传与 LangSmith 包装）、辅助任务 Prompt 与结构化 JSON 解析 |

## 3. 数据库架构与模块写入归属

### 3.1 双 Schema 物理隔离与双连接池

平台 23 张元数据表位于 `public` Schema，所有用户上传产生的物理分析表（命名形如 `ut_<timestamp>_<random>`）统一位于专用 `gist_data` Schema 中，实现平台表与业务数据表的物理隔离。`data_source` 是**逻辑表目录与权限边界**，并非独立数据库连接。

`DatabaseClient` 维护两套物理隔离的连接池：
- **平台读写池（`DB_USER`）**：供 API 与 Worker 读写 `public` 下的 23 张平台表，以及在 `gist_data` 中导入/删除用户上传表。
- **Agent 只读池（`AGENT_DB_USER`）**：专供 `SqlExecutor` 执行模型生成的查询。`AGENT_DB_USER` 在数据库层不具备 `public` Schema 权限，仅对 `gist_data` 登记表拥有 `SELECT` 权限；每次查询强制开启 `BEGIN READ ONLY` 事务、设置 `SET LOCAL statement_timeout = '15000ms'` 与 `SET LOCAL search_path = gist_data`，并在 `AbortSignal` 触发时通过 `pg_cancel_backend(pid)` 中断底层查询，结束后无条件 `ROLLBACK`。生产环境强制要求配置独立的最小权限 `AGENT_DB_USER`（详见 [ADR-001](../decisions/001-sql-ast-and-readonly-isolation.md)）。

### 3.2 平台表写入职责边界

仓库不引入重型 ORM，采用参数化原生 SQL + 短事务直写。各模块必须遵守以下权威写入归属：

| 数据表 | 权威写入方 | 职责说明 |
| --- | --- | --- |
| `app_user`、`password_reset_token` | `api/auth`、`api/user` | 用户身份、密码哈希与 15 分钟一次性重置令牌摘要 |
| `data_source`、`datasource_table_catalog`、`datasource_permission` | `api/datasource`、`init-db` | 数据源元数据、可见物理表白名单注册与用户共享授权（同时执行物理 `CREATE/DROP TABLE` 与 `COMMENT ON`） |
| `datasource_column_policy` | `api/datasource`（`ColumnPolicyService` 与删表清理） | 数据源创建者维护的列级 `allow / mask / deny` 访问与脱敏策略（稀疏存储，`allow` 删除策略行） |
| `datasource_suggestions` | `api/datasource`（`SuggestionService`） | 按 `(datasource_id, user_id)` 缓存带 Schema Hash 校验的首页推荐问题 |
| `conversation` | `api/conversation`、`api/chat` | 会话创建/删除；首次发消息时由 `createTurn` 同事务自动更新默认标题与绑定数据源 |
| `message` | `api/chat`（建空行）、`worker/chat`（更新快照） | 用户提问与助手回答消息；Worker 在工具边界 `checkpoint` 与终态 `finalize` 写入 `blocks / content / llm_messages` |
| `conversation_turn` | `api/chat`（建 `pending`）、`worker/chat`（写终态） | 一问一答轮次账本；仅 `completed` 轮次的 `final_answer` 供后续分析上下文召回 |
| `generation`、`generation_attempt` | `api/chat`（创建/请求取消）、`worker/chat`（认领/心跳/终结/僵尸回收） | 生成任务状态机、幂等键、`writer_token` 互斥写入锁、事件序号与运行时版本快照 |
| `generation_event` | `worker/chat`（经 `@gist/database`） | 任务内严格单调递增（`UNIQUE(generation_id, sequence)`）的持久化流式事件日志，供断线补洞回放 |
| `outbox_event` | `api/chat` & `worker/chat`（写）、`api/chat` Relay（消费标记）、`api/conversation`（删会话清理） | 跨 PostgreSQL 与 Redis（BullMQ / Streams）的事务性发件箱（详见 [ADR-003](../decisions/003-transactional-outbox-and-dual-event-log.md)） |
| `generation_metric`、`generation_trace_span` | `worker/chat`、`worker/analysis` | 单次任务的 LLM/工具/SQL 调用计数、估算 Token 与关键步骤/错误耗时记录 |
| `analysis_state`、`analysis_state_draft` | `worker/analysis`（写草稿）、`worker/chat`（终态事务提升） | `draft` 承载单轮运行中条件与口径快照；仅 `finalize(completed)` 同事务调用 `promoteAnalysisDraft` 升级至 `analysis_state`（详见 [ADR-002](../decisions/002-analysis-state-draft-atomic-promotion.md)） |
| `query_artifact`、`chart_artifact` | `worker/chat`（工具落库） | 查询结果证据与图表映射定义；`api/analysis-artifact` 严格只读并重验权限指纹 |
| `datasource_memory`、`datasource_memory_revision`、`datasource_memory_candidate` | `@gist/database`（`MemoryRepository`，被 `api/memory` 与 `worker/analysis` 调用） | 数据源正式业务口径、不可变版本历史与待确认候选提议 |

## 4. 异步生成与可靠流式通信模式

系统将一次自然语言提问拆解为**创建入队、互斥执行、可靠投递、客户端补洞**四个闭环阶段：

```mermaid
sequenceDiagram
    participant Web as Vue Web
    participant API as NestJS API
    participant PG as PostgreSQL
    participant Relay as OutboxRelay (API)
    participant Redis as Redis (BullMQ + Streams)
    participant Worker as NestJS Worker

    Web->>API: POST /api/chat (Idempotency-Key)
    API->>PG: 事务写入 message×2 + generation(pending) + turn + outbox(enqueue)
    API-->>Web: 202 Accepted {generationId, responseMessageId}
    Relay->>PG: SKIP LOCKED 认领 outbox(enqueue)
    Relay->>Redis: BullMQ queue.add(jobId=generationId)
    Redis->>Worker: 投递 Job
    Worker->>Redis: 获取全局/供应商/用户三级并发租约
    Worker->>PG: claim(pending -> starting -> running, writer_token)
    loop Agent 工具循环与流式输出
        alt 持久控制/证据事件 (activity/sql/table/chart/error)
            Worker->>PG: 校验 writer_token + 递增 last_sequence + 写 generation_event & outbox(event)
            Worker->>Redis: 快路径幂等 Lua 推入单用户 Stream (OutboxRelay 兜底重试)
        else 高频正文增量 (text_chunk, 32ms 合并)
            Worker->>Redis: 直推 XADD 单用户 Stream (ephemeral=true, 零 PG 写入)
        end
        Redis-->>API: XREAD BLOCK 推送帧
        API-->>Web: SSE event (含 streamId、sequence / ephemeral)
    end
    Worker->>PG: finalize 事务 (generation 终态 + promoteAnalysisDraft + message + turn + done 事件)
    Worker->>Redis: 快路径幂等 Lua 推入 done 事件
```

关键可靠性保障：
- **写入权栅栏（Writer Fencing）**：Worker 认领任务时生成随机 `writer_token` 并每 5 秒续期数据库心跳与 Redis 信号量租约；每次写草稿、存 Artifact、写 `checkpoint`、发持久事件与 `finalize` 均在 SQL `WHERE` 条件核验 `writer_token`，杜绝网络分区或队列重投引发的双写脑裂。
- **僵尸回收、保留期清理与健康探针**：Worker 内置 `ZombieGenerationMonitorService` 回收失联/超时任务，内置 `RetentionCleanupService`（基于 PG 咨询锁）定期分批清理超期已发布/死信 `outbox_event` 及已终结 `generation_event` / `analysis_state_draft`；API `GET /api/health`（公开）与 Worker `GET /health` 提供 2 秒超时的 PostgreSQL 与 Redis 真实连通性探针。
- **客户端双游标恢复**：浏览器以 Redis `streamId` 作为 SSE 连接游标，对持久事件按独立 `sequence` 检测丢包，对 `ephemeral: true` 的 `text_chunk` 直接追加渲染并在终态后忽略迟到块；发生跳号或页面刷新时调用 `/api/chat/sync` 与 `/api/chat/generations/:id/events` 按阶段返回事件增量或权威 `message.blocks` 快照恢复。

## 5. AI 分析引擎与确定性安全边界

Worker 内部严禁模型直接操作数据库或自由拼装前端图表数据，采用**受控单循环 Agent + 确定性工具网关**：

1. **上下文预算装配（`assembleContext`）**：在模型窗口上限内扣除响应预留与 10% 安全余量，按固定优先级（系统规则与当前问题 > 本轮状态与口径快照 > 最新工具调用批次 > 历史工具批次 > 最近 4 轮已完成问答 > 目录摘要）确定性裁剪，保证 `assistant.tool_calls` 与 `tool` 结果成对出现，绝不截断半截工具帧。
2. **数据与指令隔离**：表目录、查询返回行、历史口径与分析状态全部包裹在显式的不可信数据声明（如 `<untrusted-analysis-data>`、`untrustedDataNotice`）中注入，防止表中脏文本触发提示词注入。
3. **五层 SQL 安全防线**：
   - 目录白名单：仅 `datasource_table_catalog`（`schema_name = 'gist_data' AND is_agent_visible = TRUE`）且当前用户有权访问的表可被解析。
   - AST 白名单（`node-sql-parser`）：仅放行单条 `SELECT`，递归拦截 `INSERT/UPDATE/DELETE`、`SELECT INTO`、`FOR UPDATE`、`gist_data` 之外的跨 Schema 引用（含 `public.*`）及 `pg_read_file / dblink / set_config` 等危险函数。
   - 列级访问与脱敏策略：拦截 `deny` 字段与含受限表时的 `SELECT *`；`mask` 字段禁止用于 `WHERE / GROUP BY / ORDER BY / JOIN` 或表达式推导，仅允许原样查出后在内存脱敏（`redact / last4 / hash`）。
   - 外层硬限行探测：统一改写包裹 `SELECT * FROM (...) AS "__gist_result" LIMIT 1001`，返回超过 1000 行时截断为 1000 行并标记 `isLimited = true`。
   - 物理只读会话：`AGENT_DB_USER` + `BEGIN READ ONLY` + `SET LOCAL search_path = gist_data` + `15s statement_timeout`。
4. **证据门槛与反幻觉约束**：模型只能收到最多 16,000 字符的行预览，全量结果存入 `query_artifact`；`generate_chart` 只接受 `queryArtifactId` 与轴字段名，由服务端校验字段存在性与数值类型，且当结果被截断（`isLimited`）或存在阻断性质量问题时直接拒绝出图。

## 6. 架构治理与后续演进

V1.0 稳定化阶段的六项架构治理切片（R0–R5：验证底座与共享 Schema 收拢、正确性与安全竞态修复、分析引擎减负与 AST 条件核验、导入类型推断与 `gist_data` 物理隔离及列策略闭环、业务口径链路简化、流式投递瘦身与保留期清理及健康探针）已全部落地。下一阶段（V1.1 数据智能增强：表级数据画像、口径按表关联预召回、导入预览与 CSV 导出）规划见 [产品迭代路线](../product/roadmap.md#4-产品能力演进规划v11-数据智能增强)。
