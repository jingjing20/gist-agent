# 产品迭代路线

> 状态：已生效（2026-12 治理基线，随版本演进持续维护）。本文是项目交付状态、架构债务治理切片（R0–R5）与新能力迭代（V1.1）的唯一权威账本。

## 1. V0 存量已交付基线

在本次工程治理前，项目已完成端到端核心功能探索落地（统称 **V0 基线**）：

| 领域 | 已落地能力摘要 | 当前状态 |
| --- | --- | --- |
| 账号与鉴权 | 邮箱注册/登录、JWT（含 `credentialsVersion` 密码变更失效机制）、SMTP 密码重置、昵称与密码修改、深浅色主题 | 已上线运行 |
| 数据源与导入 | 公共/私有/共享三级数据源权限、CSV/XLS/XLSX（多 Sheet）清洗建表、表目录管理、AI 字段注释建议与乐观锁保存、首页推荐问题缓存 | 已上线运行 |
| 异步对话与流式恢复 | `POST /api/chat` 幂等创建、PostgreSQL Outbox + BullMQ 异步队列、Worker 三级并发信号量与 `writer_token` 心跳租约、僵尸任务回收、Redis Streams 单用户 SSE 与按 `sequence` 补洞/快照恢复、主动取消与重试 | 已上线运行 |
| 分析 Agent 与证据链 | 单循环 `AnalysisAgent`、确定性上下文预算裁剪、分析状态草稿与原子提升、只读 SQL AST 校验 + `AGENT_DB_USER` 只读池、结果质量评估（`ResultQuality`）、`QueryArtifact` / `ChartArtifact` 六类图表与表格明细分页、回答后追问推荐 | 已上线运行 |
| 业务口径（Memory） | 数据源级正式口径增删改查与版本历史、相似口径 N-gram 提示、对话显式“记住”识别与 `propose_memory` 候选卡片确认、单轮固定快照召回 | 已上线运行 |

## 2. 现存核心设计问题诊断与改造方案

经全量源码审查，当前项目“难看懂、难维护、偶发诡异行为”并非缺少功能，而是**状态仪式过重、大量正则打补丁、数据导入地基粗糙以及流式通道写放大**所致。以下为六项核心问题及目标设计方案：

### 问题 A：`AnalysisState` 前置仪式过重，且与 SQL 真实语义脱节

- **代码现状**：`AnalysisRuntimeAdapter` 通过 `ensurePrepared()` 强制模型在执行 `execute_sql_query`、`read_query_artifact`、`generate_chart` 前，必须**单独耗费一轮模型调用**执行 `update_analysis_state`（且禁止与其他工具同批调用）。然而 `AnalysisState` 里的 `timeRange`、`filters`、`grain` 仅作 JSON 格式校验，**既不编译进 SQL，也不与 SQL AST 交叉核对**；同时 409 行的 `AnalysisRuntimeAdapter` 用巨型闭包把会话状态、工具包装、事件折叠和追问生成揉在单个方法内。
- **负面后果**：每次简单查数固定多出 1 轮 LLM 往返（增加 2–5 秒首屏延迟与输入 Token），模型填完形式化状态后依然可能在 SQL 中漏写 `WHERE`；维护者阅读 `ChatService -> AnalysisRuntimeAdapter -> AnalysisAgent -> analysisTools` 四层回调极易迷失。
- **设计方案（对应切片 R2）**：
  1. **解除单轮查数的前置阻塞**：允许模型在同一轮次内直接查数或将本轮条件变更与查询同批声明；把 `AnalysisState` 精简为跨轮继承所需的最小集（`taskId`、`timeRange`、`comparisonRange`、`filters`、`grain`、`memoryRefs`），移除形式化的 `hypotheses` 强制状态机。
  2. **建立 AST 级条件一致性软校验**：利用 `SqlExecutor` 已解析的 AST，确定性检查 SQL 是否覆盖了 `AnalysisState` 中声明的过滤表/列与时间列；若状态声明了过滤字段而 SQL 未引用，在 `ResultQuality.warnings` 中注入明确警告反馈给模型与前端，让状态真正发挥核验作用。
  3. **拆解巨型闭包**：移除 `AnalysisRuntimeAdapter` 胶水层，拆为无状态纯函数 `ContextBuilder`、独立的 `EventBlockReducer`、标准化的 `AnalysisToolSet` 与 `AnalysisRunner`。

### 问题 B：用脆弱正则替代确定性机制（多处隐蔽生产 Bug）

- **代码现状**：
  1. `SqlExecutor.ensureLimit` 在外层包裹 `SELECT * FROM (...) LIMIT 1000`，但 `extractLimit` 用 `/\bLIMIT\s+(\d+)\b/i` 匹配**整条 SQL 的第一个 `LIMIT`**。只要模型在内层子查询或原生语句写了 `LIMIT 5`（如“销量前 5 的商品”），返回 5 行就会满足 `rows.length >= 5`，被误判为 `isLimited = true`（结果被截断），进而被 `generate_chart` 拦截拒绝画图！
  2. `AnalysisAgent` 用正则 `visualOnly` 猜用户是不是“只需要图表不需要文字”，用正则 `expectsChinese` + `ResponseTextStream` 拦截流式英文前缀并偷偷塞入中文 `actionNarrative`。
  3. `parseMemoryIntent` 用 20 行复杂中文正则切分“请记住……顺便帮我查……”，在分析启动前直接写正式口径表，且独立于生成事务之外（分析失败或取消不会回滚）。
- **设计方案（对应切片 R1、R2、R4）**：
  1. **`LIMIT N+1` 精确截断探测（R1）**：外层统一包裹 `LIMIT 1001`；若实际返回 1001 行，裁取前 1000 行并置 `isLimited = true`，否则 `isLimited = false`。彻底删除 `extractLimit` 正则，修复 Top-N 查询无法画图的 Bug。
  2. **清理语言与收尾正则补丁（R2）**：语言一致性由 System Prompt 与 Eval 集保障；`finish_analysis` 仅校验“本轮已产出可见正文或已展示图表/表格”，删除 `visualOnly` 与英文流式截留器。
  3. **废除正则猜“记住”直写正式库（R4）**：对话内一切口径沉淀统一走 `propose_memory` 工具生成待确认候选卡片，由数据源所有者点击确认落库；消除复杂分词正则与无事务直写副作用。

### 问题 C：CSV/Excel 导入类型推断失真，且用户物理表与平台表混居 `public`

- **代码现状**：
  1. `DataSourceController.uploadTable` 在 Controller 层同步用内存 Buffer 解析整个 Excel/CSV，且 `inferMysqlType` 只识别 `BIGINT` 与 `DOUBLE`，**所有日期时间列、布尔列、带千分位以外符号的数值列全部退化为 `TEXT`**（下方 `pgType` 中的 `TIMESTAMPTZ / BOOLEAN` 分支实际不可达）。导致后续 Agent 对日期列做区间过滤、`DATE_TRUNC` 按月聚合时频繁发生类型错误或全表字符串扫描。
  2. `ensureUniqueColumnNames` 在特殊字符清洗与重复加 `_1` 后未做全局二次碰撞校验（如原表头 `a!`、`a?`、`a_1` 会生成重复的 `a_1`），也未处理 PostgreSQL 63 字节标识符截断碰撞。
  3. 所有上传表 `ut_*` 直接建在 `public` Schema，与 `app_user`、`password_reset_token` 同处一室；开发环境下若未配 `AGENT_DB_USER` 则默认回退复用主库高权限账号。
- **设计方案（对应切片 R3）**：
  1. **抽离 `TableImportService` 并重构类型推断**：识别整数、高精度小数（`NUMERIC`）、标准日期/时间戳（`DATE` / `TIMESTAMPTZ`）与布尔值，保留混杂列安全退回 `TEXT`；支持上传前/上传后返回推断列类型摘要，并修复 63 字节安全列名去重算法。
  2. **独立 `gist_data` Schema 物理隔离**：用户上传表统一创建在专用 `gist_data` Schema；`AGENT_DB_USER` 彻底回收 `public` Schema 权限，仅授予 `gist_data` 的只读权限，从 PostgreSQL 内核层根除越权读取平台表的可能。

### 问题 D：接口数据泄露、重复服务与半成品列策略

- **代码现状**：
  1. `ConversationService.getMessages` 执行 `SELECT m.*`，将包含完整内部工具协议与模型原始 `reasoning_content` 的 `llm_messages` 字段全量下发到浏览器。
  2. `apps/api` 与 `apps/worker` 各维护了一套高度重复的 `SchemaService`；且 Worker 的 `getSchemaDetail` 漏掉了 `masked` 字段标记，导致模型在不知情时对脱敏列执行 `WHERE/GROUP BY`，直接触发 `SQL_SECURITY_REJECTED` 终止整轮分析。
  3. `cancel_requested` 状态写入后，Worker 的 `assertWritable` 只放行 `starting | running`，在 500ms 取消轮询生效前可能先抛 `WRITER_OWNERSHIP_LOST`；前端 `startRealtime` 在收到本地未知 `generationId` 且 `sequence > 1` 的首帧时，`resync` 因本地无状态直接跳过，导致丢帧。
  4. `datasource_column_policy` 在执行层与证据指纹层写了百余行校验代码，但没有任何管理 API 或 UI 入口，属于无法配置的悬空特性。
- **设计方案（对应切片 R0、R1、R3）**：
  1. **下沉唯一 `SchemaCatalogService` 至 `@gist/database`（R0）**，消除双端重复代码。
  2. **收口安全与状态竞态（R1）**：`getMessages` 显式指定返回列剔除 `llm_messages`；`getSchemaDetail` 补齐 `access: 'allow' | 'mask'` 提示；统一 `cancel_requested` 在写入栅栏中的错误归一化；修复前端未知任务首帧补洞。
  3. **补齐列策略最小管理闭环或显式裁剪（R3）**：在表字段注释弹窗中提供所有者可配置的列访问级别（允许 / 脱敏 / 禁止），让既有安全引擎真正可用。

### 问题 E：逐 Chunk 写 PG 事务放大与事件表无限膨胀

- **代码现状**：流式输出期间，每个合并后的 `text_chunk` 都要开启一次 PG 事务（行锁更新 `generation.last_sequence` + 插入 `generation_event` + 插入 `outbox_event`），再由 API 每 250ms 轮询写入 Redis；且 `generation_event`、`outbox_event`、`analysis_state_draft` 无任何生命周期清理机制。
- **设计方案（对应切片 R5）**：
  1. **控制面与高频数据面分离**：任务入队、工具边界结构化事件（`analysis_activity / sql / table / chart`）与终态 `done` 保持 PG + Outbox 强一致持久化；高频纯文本增量 `text_chunk` 直接由 Worker 写入 Redis Streams，依靠工具边界与终态的 `message.blocks` 快照兜底断线恢复，将单轮 PG 写事务次数降低一个数量级。
  2. **定期保留期清理**：对已终结超过保留期（如 7 天）的 `outbox_event`、`generation_event` 与未提升/历史 `analysis_state_draft` 执行自动批量清理，不影响永久保留的 `message` 与 `query_artifact`。

### 问题 F：AI 问数缺少数据画像（Data Profiling）与语义自动召回

- **代码现状**：模型调用 `get_schema` 只能看到列名、物理类型和人工注释，看不到基数、枚举取值和时间范围，遇到枚举筛选只能盲猜或额外花一轮跑 `SELECT DISTINCT`；数据源口径（Memory）超过 20 条后需模型手工分页查找。
- **设计方案（对应版本 V1.1）**：
  1. **表级轻量数据画像（Table Profiling）**：在表导入或手动刷新时自动统计总行数、各列空值率、唯一值基数、低基数枚举值列表（Top Values）及时间/数值列 `min/max`，随 `get_schema` 直接注入上下文。
  2. **口径相关性自动预召回**：支持为 Memory 绑定关联表或利用关键词检索，在上下文装配阶段自动将高相关口径排入首屏目录，降低漏用率与工具往返轮次。

---

## 3. 治理与重构路线（V1.0 稳定化阶段：R0–R5）

遵循“先立门禁、先修真 Bug、再做架构减法”的顺序，按 6 个独立可验收的纵向切片推进：

| 切片 | 目标与交付内容 | 核心验收标准 | 涉及模块 | 状态 |
| --- | --- | --- | --- | --- |
| **R0 工程验证底座与共享收拢** | 建立一键离线 `pnpm check`（build + typecheck + 核心确定性单测套件 + eval dry-run）；建立 `evals/` 真实模型评测骨架与首批 8 条标准问数样本；将 API/Worker 重复的 `SchemaService` 收拢至 `@gist/database` | `pnpm check` 离线秒级全绿；API 与 Worker 无重复 Schema 查询实现；`pnpm eval` 可针对测试数据源跑通确定性断言 | 工程基础、DataSource、Analysis | 已完成 |
| **R1 正确性、安全与竞态缺陷修复** | `SqlExecutor` 改用 `LIMIT 1001` 探测彻底修复 Top-N `isLimited` 误判；`getMessages` 剔除 `llm_messages` 泄露；`getSchemaDetail` 透传 `masked` 标记；修复 `cancel_requested` 与 `WRITER_OWNERSHIP_LOST` 竞态及前端未知任务首帧补洞 | Top-5 带 `LIMIT` 查询可正常生成图表；消息接口响应不含 `llm_messages`；主动取消稳定收敛为 `cancelled`；补齐对应 `[auto]` 单测 | Analysis、Chat、Web | 已完成 |
| **R2 分析引擎减负与 AST 条件核验** | 取消查数前强制独立一轮 `update_analysis_state` 阻塞，精简 `AnalysisState` 结构；在 `SqlExecutor / ResultQuality` 增加状态声明字段与 SQL AST 的一致性警告；拆解 `AnalysisRuntimeAdapter` 巨型闭包并移除 `visualOnly` / 语言流截留正则补丁 | 简单单表问数最少 2 轮模型调用即可完成（较现状减少至少 1 轮 RTT）；状态声明过滤列未出现在 SQL 时自动产出质量警告；`eval` 准确率不退化 | Analysis | 待启动 |
| **R3 数据导入重构、物理 Schema 隔离与列策略闭环** | 抽离 `TableImportService`，补齐 `DATE / TIMESTAMPTZ / BOOLEAN / NUMERIC` 推断与 63 字节防碰撞列名算法；新建独立 `gist_data` Schema 存放分析表并收紧 `AGENT_DB_USER` 权限（物理隔离 `public` 平台表）；在表结构管理中开放列级 `allow / mask / deny` 配置及存量表迁移脚本 | 包含日期与布尔列的 CSV 导入后可直接执行 `DATE_TRUNC` 聚合；`AGENT_DB_USER` 直查 `public.app_user` 被 PG 权限层拒绝；前端可配置脱敏列并立即生效 | DataSource、Database | 待启动 |
| **R4 业务口径（Memory）链路简化** | 废弃 `parseMemoryIntent` 复杂中文正则及对话前无事务直写正式库逻辑；统一收敛为 `propose_memory` 候选提议 + 所有者卡片确认/管理页直接维护 | 包含“记住”字样的复合提问不再产生非预期正式库写入或误切分；所有对话来源口径均经候选确认原子落库 | Memory、Analysis | 待启动 |
| **R5 流式投递瘦身与存储生命周期清理** | 高频 `text_chunk` 改为直推 Redis Streams（保留工具边界快照与终态 Outbox 强一致）；新增过期 `outbox_event`、`generation_event` 与历史 `analysis_state_draft` 定时清理机制；完善 `/health` 数据库与 Redis 连通性探针 | 单轮长回答的 PG 写事务数下降 80% 以上；断线刷新恢复行为保持不变；历史事件与草稿按保留期自动回收 | Chat、Worker | 待启动 |

## 4. 产品能力演进规划（V1.1 数据智能增强）

在完成 R0–R4 核心治理、地基稳固后，进入 **V1.1 数据分析质量提升** 阶段：

| 切片 | 交付内容 | 预期用户价值 | 状态 |
| --- | --- | --- | --- |
| **V1.1-1 表级数据画像（Data Profiling）** | 表导入后与手动触发时采集行数、空值率、基数、低基数枚举值（Top Values）及时间/数值区间，注入 `get_schema` 与数据源抽屉预览 | 显著减少模型猜错枚举值查出 0 行的概率，省去试探性 `SELECT DISTINCT` 轮次 | 规划中 |
| **V1.1-2 口径按表关联与智能预召回** | 为 `DatasourceMemory` 增加可选关联表标签与全文检索，在每轮上下文装配时按问题与候选表自动召回 Top 相关口径 | 数据源积累数十条业务口径后，模型无需手工翻页即可精准命中核心指标定义 | 规划中 |
| **V1.1-3 导入预览与结果导出** | CSV/Excel 上传前展示列类型推断预览并允许人工微调类型；支持将 `QueryArtifact` 结果一键导出为 CSV | 解决脏表头/特殊格式导入返工问题，打通分析结果二次分发最后一公里 | 规划中 |

上游：[产品概要设计](overview.md)、[全局技术架构](../architecture/overview.md)。执行规范见 [项目开发规范](../architecture/conventions.md)。
