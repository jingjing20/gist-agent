---
status: approved
module: datasource
---

# 数据源、目录与 Schema 治理模块概要设计（DataSource & Schema）

## 1. 模块定位与职责

本模块管理逻辑数据源生命周期、用户共享授权、CSV/Excel 文件清洗导入建表、Agent 可见表目录与列级访问策略、AI 辅助字段注释增强以及数据源首页推荐问题。

- **负责**：`data_source` CRUD 与三级访问权限判定、CSV/XLS/XLSX 解析清洗与物理建表/删表、`datasource_table_catalog` 白名单维护、从 PostgreSQL `information_schema` 与 `pg_description` 组装受控 Schema 视图、字段注释 AI 建议生成与乐观锁保存、按 `(datasource_id, user_id)` 生成并缓存首页推荐问题。
- **不负责**：执行用户自然语言查询（归属 Analysis `SqlExecutor`）、管理数据源级自由文本业务口径（归属 Memory）。

## 2. 核心业务流程与机制

### 2.1 三级访问权限与写操作细分

数据源不是独立数据库连接，而是同一 PostgreSQL 内的逻辑表集合。权限严格区分“可读/可分析”与“可管理”：

| 操作 | 公共源（`created_by IS NULL` / `is_local = 1`） | 私有源创建者（`created_by = userId`） | 被授权协作者（存在于 `datasource_permission`） |
| --- | --- | --- | --- |
| 查看结构 / 发起对话分析 / 查看推荐问题 | 允许 | 允许 | 允许 |
| 上传 CSV / Excel 建表 | 禁止（`is_local = 1` 显式拦截） | 允许 | 允许 |
| 删除上传表 / 修改该表字段注释 | 仅表上传者（若有） | 允许（任意表） | 仅限本人上传的表 |
| 编辑源名称描述 / 删源 / 授予或撤销他人权限 / 写正式 Memory | 禁止 | 允许 | 禁止 |

当会话未绑定 `datasource_id` 时，`resolveCatalogDatasourceId` 自动回退解析到 `is_local = 1` 的默认本地数据源。

### 2.2 CSV / Excel 文件导入建表链路

1. **边界限制**：仅接受 `.csv / .xlsx / .xls`，单文件最大 `20 MiB`，单个 CSV 或单个 Excel Sheet 最多 `50,000` 行；Excel 支持一次勾选多个 Sheet 批量建表。
2. **值清洗与列名规范化**：去除 BOM/零宽字符与千分位逗号，空白串统一转为 `null`；列名将非字母数字下划线中文替换为 `_`，同名列追加 `_1, _2` 后缀。
3. **物理建表与授权（单事务）**：生成随机安全物理表名 `ut_<timestamp>_<random>`，创建物理表并按每批约 `60000 / 列数` 参数上限批量参数化 `INSERT`；通过 `COMMENT ON TABLE / COLUMN` 写入业务表名与原始表头注释；注册进 `datasource_table_catalog (source_type = 'uploaded', is_agent_visible = TRUE)`；若配置了 `AGENT_DB_USER`，同事务执行 `GRANT SELECT`。
4. **推荐失效**：写入或删表成功后，异步触发首页推荐问题失效重算。

### 2.3 字段注释 AI 增强与首页推荐问题

- **字段注释增强（`SchemaEnrichmentService`）**：读取目标表结构与每列最多 5 个非空样本值（自动跳过 `deny` 与 `mask` 受限列），调用 LLM 生成 JSON 数组 `{ column, suggestedComment, basis, needsVerification }` 并经运行时严格字段校验返回前端预览；用户审核勾选后提交保存，服务端校验 `originalComment` 与数据库当前 `col_description` 一致（防止并发覆写）后再写入 `COMMENT ON COLUMN`。
- **首页推荐问题（`SuggestionService`）**：计算当前用户可见结构化 Schema 的 SHA-256 摘要，与语言及 Prompt 版本组合成缓存键存入 `datasource_suggestions`；Schema 未变化时直接命中返回，变化或上传删表后后台刷新 4 条业务提问建议。

## 3. 数据归属与关键不变量

- **权威写入表**：`data_source`、`datasource_table_catalog`、`datasource_permission`、`datasource_column_policy`、`datasource_suggestions` 及用户上传产生的 `ut_*` 物理表与 PG `COMMENT`。
- **核心不变量**：
  - **目录即唯一可见边界**：未登记在 `datasource_table_catalog` 或 `is_agent_visible = FALSE` 的物理表（包括全部 23 张平台表）对 Agent 绝对不可见。
  - **仅允许删除 `uploaded` 物理表**：删表或删数据源时，仅对 `source_type = 'uploaded'` 的表执行 `DROP TABLE IF EXISTS`，绝不误删预置表（`preset`）或外部登记表（`external`）。
  - **列级策略优先于 Schema 暴露**：`datasource_column_policy` 中 `agent_access = 'deny'` 的列在 `getStructuredSchema` 阶段直接剥离，不出现在模型可见字段列表、注释抽样或推荐问题上下文中。

## 4. 跨模块协作契约

- **向 Analysis / Worker 提供受控 Schema 与权限核验**：提供 `assertDatasourceAccess`、`getAllowedTableNames`、`getColumnPolicies`、`getSchemaCatalogSummary` 与 `getSchemaDetail`，并在每次工具调用及 Artifact 读取时重算 `(可见表集合 + 列策略集合)` 的权限指纹（`accessFingerprint`）。
- **向 Memory 提供所有权依据**：Memory 模块依据 `data_source.created_by = userId` 判定正式业务口径的写权限。

## 5. 现存设计问题与演进方向（对应 Roadmap R0 / R1 / R3 / V1.1）

1. **`getSchemaDetail` 丢失 `masked` 标记（R1）**：API 与 Worker 的重复 `SchemaService` 已在 R0 收拢为 `@gist/database` 中的唯一 `SchemaCatalogService`；但 `getSchemaDetail` 仍未透传 `masked` 标记，导致模型无法预知某列受脱敏限制而盲目写进 `GROUP BY / WHERE` 触发安全熔断。
2. **文件解析堆在 Controller 且类型推断退化（R3）**：`DataSourceController` 内嵌 150 行文件解析逻辑，且 `inferMysqlType` 只返回 `BIGINT / DOUBLE / TEXT`，导致日期列与布尔列全部建为 `TEXT`；列名清洗后加后缀未做二次防撞与 63 字节截断校验。
3. **物理表混居 `public` Schema 且列策略无配置入口（R3）**：`ut_*` 表与平台表同处 `public`，需迁入独立 `gist_data` Schema 实现数据库角色级物理隔离；`datasource_column_policy` 需在表结构界面补齐所有者配置入口。
4. **缺少列级数据画像（V1.1-1）**：当前 Schema 仅含列名、类型与注释，模型缺少枚举值分布与时间跨度信息。

上游：[产品概要设计](../../product/overview.md)、[全局技术架构](../../architecture/overview.md)、[产品迭代路线](../../product/roadmap.md)。
