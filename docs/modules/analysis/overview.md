---
status: approved
module: analysis
---

# 分析引擎、SQL 执行与证据模块概要设计（Analysis Engine & Artifacts）

## 1. 模块定位与职责

本模块是 Gist Agent 的核心 AI 推理与数据查询引擎。它在执行壳层提供的租约与超时边界内，围绕用户问题组装有界上下文、驱动单循环工具决策、在严格只读与列级策略下执行 PostgreSQL 查询、评估数据质量、持久化查询与图表证据（Artifacts），并在分析完成后生成上下文相关的后续追问建议。

- **负责**：`AnalysisAgent` 决策循环、Token 预算估算与确定性上下文裁剪（`assembleContext`）、会话级 `AnalysisState` 草稿读写与证据适用性比对（`evidenceMismatch`）、11 个分析工具定义与参数严格校验、`SqlExecutor` AST 安全校验与只读执行、`assessResultQuality` 数据质量诊断、`QueryArtifact` / `ChartArtifact` 持久化与只读分页查询接口、回答后追问推荐（`generateSuggestions`）。
- **不负责**：队列消费、心跳租约与 SSE 传输（归属 Chat）、物理表导入与注释编辑（归属 DataSource）、正式口径审批管理（归属 Memory）。

## 2. 核心业务流程与机制

### 2.1 单循环 Agent 与工具集

`AnalysisAgent` 采用单一原生 Tool Calling 循环（禁止工具内隐式嵌套子 Agent），模型在每步可流式输出面向用户的阶段说明正文并调用以下确定性工具：

| 工具类别 | 工具名称 | 核心行为与硬约束 |
| --- | --- | --- |
| 状态管理 | `get_analysis_state`、`update_analysis_state` | 读取或按 `expectedRevision` 乐观锁更新当前分析草稿（模式：`patch` 追问演进 / `start_new_task` 切换新任务）；**现状要求独立一轮调用成功后才解锁数据查询与图表工具** |
| 结构与口径探索 | `list_schema`、`get_schema`、`list_memories`、`read_memory` | 按每页 20 条分页查阅已授权表目录、表字段详情及本轮锁定的正式口径快照，避免一次性塞满大库 Schema |
| 数据查询与证据回读 | `execute_sql_query`、`list_analysis_evidence`、`read_query_artifact` | 执行单条只读 `SELECT` 并自动落库 `QueryArtifact`（向模型返回最多 16,000 字符行预览）；或按 `current / comparison` 模式分页回读同会话历史证据 |
| 可视化与口径提议 | `display_query_table`、`generate_chart`、`propose_memory` | 显式在消息流渲染数据表格或六类图表（仅传 `queryArtifactId` 与轴字段名）；向用户提议可复用的长期口径候选 |
| 收尾门禁 | `finish_analysis` | 独立调用声明业务完成度（`complete / partial / awaiting_clarification / unable_to_complete`）及缺失项说明，校验通过后退出循环 |

防死循环保护：同一 `(SQL, errorCode)` 连续失败 2 次即锁定禁止重复提交；完全相同的工具名与参数连续重复 3 次直接抛出 `ANALYSIS_NO_PROGRESS` 终止。

### 2.2 只读 SQL 执行与结果质量评估

1. **AST 校验与改写（`SqlExecutor`）**：用 `node-sql-parser` 解析 PostgreSQL 语法（解析失败返可恢复的 `SQL_VALIDATION_FAILED` 供模型改写；多语句、非 `SELECT`、越权表、禁用系统函数、违规引用 `deny/mask` 列直接抛不可重试的 `SQL_SECURITY_REJECTED` 停止本轮）；校验通过后包裹外层 `LIMIT 1000`，交由 `AGENT_DB_USER` 只读连接池在 `15s` 超时内执行，并对数值精度无损转换、对 `mask` 列执行脱敏。 PostgreSQL 常见语法/列名/表名/聚合/超时错误（`42601 / 42703 / 42P01 / 42803 / 42702 / 57014`）转化为结构化提示交还模型自我修正。
2. **质量诊断（`assessResultQuality`）**：针对返回结果自动计算各列空值率、时间跨度、预期粒度（`expectedGrain`）重复键冲突、多表 `JOIN` 扇出风险、空结果集与截断状态，生成分级警告（`info / warning / blocking`）随工具结果与 `QueryArtifact` 一并保存。

### 2.3 证据驱动的可视化与跨轮复用

- **禁止无证据出图**：`generate_chart` 与 `display_query_table` 强制要求目标 `queryArtifactId` 已在本轮被查询或 `read_query_artifact` 观察过（存在于 `session.observed`），且 `evidenceMismatch` 校验数据源、权限指纹（`accessFingerprint`）、任务 ID、时间/过滤/粒度条件签名（`conditionSignature`）及 `freshness` 时效要求全部匹配。
- **质量红线阻断**：若 `QueryArtifact` 的 `isLimited = true` 或含 `severity = 'blocking'` 的质量警告，程序直接拒绝生成图表或将其作为 `supported / refuted` 假设的依据。
- **前端证据检视（`AnalysisArtifactController`）**：前端表格与证据抽屉通过 `GET /api/analysis-artifacts/:id` 与 `/:id/rows` 分页读取已保存结果；接口每次实时重算数据源当前可见表与列策略的 `accessFingerprint`，一旦表被隐藏或列权限收紧，立即返回 `409 Conflict` 阻止旧结果泄露受限字段。

详细状态草稿提升、证据适用性与收尾校验规则见 L3 [分析状态草稿提升、证据适用性与收尾门禁契约](features/analysis-state-and-evidence-gate.md)。

## 3. 数据归属与关键不变量

- **权威写入表**：`analysis_state`、`analysis_state_draft`、`query_artifact`、`chart_artifact`。
- **核心不变量**：
  - **执行状态与业务完成度解耦**：当模型缺少必要口径向用户反问时，业务结果为 `awaiting_clarification`，但程序执行正常完成（`generation.status = 'completed'`），本轮草稿正常提升以便下一轮衔接用户补充的条件。
  - **单结果集硬上限**：单份 `QueryArtifact` 最多保存 `1000` 行且序列化 JSON 不得超过 `5 MiB`（超限抛 `ARTIFACT_RESULT_TOO_LARGE`）。
  - **追问推荐失败隔离**：主分析完成后异步调用 `generateSuggestions` 生成最多 3 条后续问题（写入 `generation_trace_span` 诊断记录）；推荐超时、解析失败或无合适建议时静默跳过，绝不回滚已完成的分析回答。

## 4. 跨模块协作契约

- **依赖 DataSource 模块**：实时核验数据源访问权、表目录、字段详情与列脱敏策略。
- **依赖 Memory 模块**：分析开始前在 `analysis_state_draft.memories` 固化当前数据源全部 `active` 正式口径快照；对话内通过 `ProposeMemoryTool` 创建待确认候选。
- **向 Chat 模块输出标准化事件**：通过 `emitter` 输出 `analysis_activity`、`log / log_update`、`sql`、`table`、`chart_loading / chart`、`text_chunk`、`text(analysis)` 与 `suggestions` 事件，并在每轮工具批次结束后触发 `checkpoint()` 落盘消息块。

## 5. 现存设计问题与演进方向（对应 Roadmap R1 / R2 / V1.1）

1. **`extractLimit` 正则误杀带内层 `LIMIT` 的查询（R1 高优 Bug）**：`SELECT ... LIMIT 5` 被外层包裹 `LIMIT 1000` 后，`extractLimit` 抓到内层 `5` 导致 `5 >= 5` 误标 `isLimited = true`，致使所有 Top-N 查询无法调用 `generate_chart` 画图。
2. **前置强制独立调用 `update_analysis_state` 拖慢首屏且未校验 SQL（R2）**：每次简单查询多耗一轮 LLM 调用，且状态中的过滤条件未与 SQL AST 做一致性核对；`AnalysisRuntimeAdapter`（409 行）职责过重。
3. **语言与 `visualOnly` 正则补丁脆弱（R2）**：流式拦截英文前缀并拼接机械动作旁白、用正则猜用户是否“只要图表”增加了大量状态分支与心智负担。

上游：[产品概要设计](../../product/overview.md)、[全局技术架构](../../architecture/overview.md)、[ADR-001](../../decisions/001-sql-ast-and-readonly-isolation.md)、[ADR-002](../../decisions/002-analysis-state-draft-atomic-promotion.md)。
