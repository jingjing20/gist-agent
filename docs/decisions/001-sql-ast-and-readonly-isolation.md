---
status: accepted
---

# ADR-001：Agent SQL 采用 AST 白名单校验与独立只读连接池双重隔离

## 1. 背景与问题

Gist Agent 的平台元数据（用户密码哈希、重置令牌、他人会话与私有源表）与用户上传的分析物理表存放在同一个 PostgreSQL 数据库实例中，而执行的 SQL 语句由大模型动态生成。一旦仅依赖提示词约束或简单的正则表达式过滤（如拦截 `DROP / DELETE / UPDATE` 关键字），模型输出或来自脏表内容的提示词注入极易通过 CTE（`WITH ... AS (DELETE ...)`）、注释混淆、多语句拼接、系统文件/网络函数（如 `pg_read_file`、`dblink`）或跨表查询导致数据篡改与越权泄露。

## 2. 决策

对所有 Agent 生成的 SQL 实施**应用层 AST 白名单校验 + 数据库层独立只读连接池**的双重纵深防御，缺一不可：

1. **AST 结构级白名单（`SqlExecutor.validate`）**：
   - 使用 `node-sql-parser`（PostgreSQL 方言）将输入解析为抽象语法树；无法解析的语句直接拒绝，不落入数据库执行。
   - 强制仅允许单条顶层 `SELECT` 语句；递归遍历所有 CTE 与子查询，拒绝任何 `INSERT / UPDATE / DELETE`、`SELECT INTO`、锁定读（`FOR UPDATE / SHARE`）及 `gist_data` 以外的跨 Schema 表引用（含 `public.*`）。
   - 递归拦截高危内置与扩展函数黑名单（`pg_read_file`、`dblink`、`lo_import/export`、`set_config`、`pg_terminate_backend` 等）。
   - 对照当前数据源 `datasource_table_catalog`（`schema_name = 'gist_data' AND is_agent_visible = TRUE`）校验所有非 CTE 表名，并按 `datasource_column_policy` 拦截 `deny` 列、约束 `mask` 列仅可作为简单 `SELECT` 的直接投影列以便执行层内存脱敏。
   - 通过 `sqlify` 重新序列化后包裹外层 `SELECT * FROM (...) AS "__gist_result" LIMIT 1001` 精确探测 1000 行截断边界。
2. **数据库物理 Schema 与只读角色隔离（`DatabaseClient.queryReadOnlyWithFields` + `gist_data`）**：
   - 所有分析物理表统一存放于专用 `gist_data` Schema，与 `public` Schema 的 23 张平台表物理分离。
   - 配置独立的 `agentPool`（生产环境强制要求独立最小权限账号 `AGENT_DB_USER`，禁止与 `DB_USER` 同名或半配置）；`init-db` 彻底回收 `AGENT_DB_USER` 及 `PUBLIC` 在 `public` Schema 下的权限，仅对 `gist_data` 授予 `USAGE` 及登记分析表的 `SELECT`。
   - 每次查询显式执行 `BEGIN READ ONLY`、`SET LOCAL statement_timeout = '15000ms'` 与 `SET LOCAL search_path = gist_data`，支持通过 `AbortSignal` 触发 `pg_cancel_backend(pid)` 中断慢查询，并在 `finally` 中无条件 `ROLLBACK`。

## 3. 权衡与代价

- **收益**：彻底消除了正则过滤无法处理嵌套语法与注释绕过的安全隐患；即使应用层 AST 存在未知函数漏网之鱼，底层只读事务与 `AGENT_DB_USER` 权限也能兜底阻止任何写副作用。
- **代价**：`node-sql-parser` 对部分生僻 PostgreSQL 方言特性（如特定复杂窗口/JSON 操作符或未加双引号的保留字别名）支持有限，解析失败时需将行列号反馈给模型改写为标准 SQL；此外同一 `gist_data` Schema 内不同逻辑数据源之间的横向表隔离仍由应用层目录白名单（`datasource_table_catalog`）强制把关。

## 4. 关联文档

- [全局技术架构](../architecture/overview.md)
- [分析引擎与证据模块概要设计](../modules/analysis/overview.md)
