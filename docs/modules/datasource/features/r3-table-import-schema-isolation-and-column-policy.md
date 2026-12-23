---
status: approved
module: datasource
slice: R3
---

# R3：数据导入重构、物理 Schema 隔离与列策略管理闭环

## 1. 目标与非目标

- **目标**：彻底治理数据源导入地基、数据库物理隔离与列级访问策略三项核心债务：
  1. **抽离 `TableImportService` 并重构类型推断与列名去重**：将 `DataSourceController` 内嵌的 CSV/Excel 解析、清洗、类型推断与列名规范化逻辑下沉至独立领域服务 `TableImportService`；重构类型推断支持 `BOOLEAN`、`BIGINT`、`NUMERIC`、`DATE`、`TIMESTAMPTZ` 并对混杂列与前导零编码安全保留 `TEXT`；修复 `DataSourceService.uploadTable` 将 `DATE` 误建为 `TIMESTAMPTZ` 的缺陷；重写符合 PostgreSQL 63 UTF-8 字节上限且消除二次碰撞与数字开头非法列名的去重算法。
  2. **独立 `gist_data` Schema 物理隔离与 `AGENT_DB_USER` 权限收口**：所有用户分析表统一存放于专用 `gist_data` Schema，与 `public` Schema 的 23 张平台元数据表物理隔离；`AGENT_DB_USER` 彻底回收 `public` Schema 权限，仅授予 `gist_data` 的 `USAGE` 与登记表 `SELECT`，并在只读查询会话中强制 `SET LOCAL search_path = gist_data`；提供幂等的存量表迁移逻辑（`migrate:database`）与 `init-db` 角色授权更新。
  3. **打通 `datasource_column_policy` 管理闭环**：提供数据源所有者专属的列策略查询/保存接口与前端配置弹窗，使既有 `SqlExecutor` / `SchemaCatalogService` / `accessFingerprint` 的 `allow / mask (redact | last4 | hash) / deny` 安全引擎端到端可用。
- **非目标**：
  - 不实现上传前交互式列类型预览与人工覆盖（规划于 `V1.1-3`）。
  - 不实现表级数据画像统计（行数、空值率、Top 枚举值，规划于 `V1.1-1`）。
  - 不引入流式/异步后台导入队列或改变 `20 MiB` / `50,000` 行同步导入上限。
  - 不修改业务口径（Memory）链路（留待 R4）与流式 Outbox 投递链路（留待 R5）。

## 2. 用户流程与交互边界

- **CSV / Excel 上传导入**：
  - 用户通过现有上传弹窗上传 `.csv / .xlsx / .xls`，前端交互与请求格式保持完全不变。
  - 日期列（如 `2026-01-15` 或 Excel 日期单元格）导入后物理类型为 `DATE`，日期时间列为 `TIMESTAMPTZ`，高精度小数为 `NUMERIC`，布尔列为 `BOOLEAN`，前导零编号（如 `00123`、邮编、手机号）与混杂列安全落为 `TEXT`。
  - 上传响应保持原有 `DataSourceTable[]` 字段结构，并附加 `columns` 摘要字段（`{ name, originalName, type }[]`），兼容现有前端，无破坏性变更。
- **物理 Schema 隔离对用户透明**：
  - 业务用户和 Agent 编写 SQL 时仍可直接引用表名（如 `SELECT * FROM ut_xxx`）或显式限定 `gist_data.ut_xxx`；任何尝试访问 `public.app_user` 等平台表的查询在应用层 AST 校验与数据库层权限校验双双被拒。
- **列级访问策略管理（仅私有数据源创建者可见可操作）**：
  - 数据源创建者在「数据表列表」弹窗点击某表的「访问策略」按钮，打开列访问策略弹窗，逐列设置 `允许（allow）`、`脱敏（mask：掩码 / 保留后4位 / 哈希）` 或 `禁止（deny）` 并点击保存。
  - 保存后立即生效：设为 `deny` 的列不再出现在 Agent Schema、字段注释抽样与首页推荐问题中，SQL 引用直接报 `SQL_SECURITY_REJECTED`；设为 `mask` 的列在侧边栏 Schema 抽屉显示脱敏标记、在 `get_schema` 返回 `masked: true` 并在查询结果中按所选脱敏方式转换；同时因 `accessFingerprint` 变化，旧证据快照自动失效，强制重新查询。

## 3. 业务规则与确定性不变量

### 3.1 `TableImportService` 解析、类型推断与列名规范化

1. **Excel 与 CSV 解析边界**：
   - 保持 `20 MiB` 单文件大小限制与单表 `50,000` 行上限；Excel 解析启用 `cellDates: true`，使 Excel 日期单元格直接转为 `Date` 而非序列号数字。
   - 值归一化：清除零宽字符（`\u200B`）、BOM（`\uFEFF`）与不换行空格（`\u00A0`）并去首尾空白；空白串统一为 `null`；标准千分位数字字符串（`^-?\d{1,3}(,\d{3})+(\.\d+)?$`）去除逗号。
2. **列类型推断优先级（按全部非空归一化值判定；全空列为 `TEXT`）**：
   - `BOOLEAN`：全部非空值为 JS `boolean` 或大小写不敏感的 `'true' | 'false'`（不将 `0/1` 或中文 `是/否` 隐式转布尔，保留其数值聚合与原文筛选语义）。
   - `BIGINT`：全部非空值为整数且不含前导零多位数（如 `'00123'`、'`-01`' 视为文本编号，`'0'` 合法），且处于 PostgreSQL 有符号 64 位整数范围 `[-9223372036854775808, 9223372036854775807]` 内。
   - `NUMERIC`：全部非空值为有限整数或小数（不含前导零多位整数，`'0.5'` / `'-0.25'` 合法）；含超 64 位整数或任意小数位时落入 `NUMERIC`，写入时以精确规范数字字符串绑定，不经 `parseFloat` 丢精度。
   - `DATE`：全部非空值为合法公历日期字符串（`YYYY-MM-DD` 或 `YYYY/MM/DD`，严格校验闰年与月日合法性，拒绝 `2026-02-30`）或无时间分量的 `Date` 对象；写入时统一归一化为 `YYYY-MM-DD`。
   - `TIMESTAMPTZ`：全部非空值为合法公历日期或日期时间字符串（`YYYY-MM-DD[ T]HH:mm(:ss(.sss)?)?(Z|[+-]HH:?MM)?` 或 `YYYY/MM/DD HH:mm(:ss)?`）或 `Date` 对象，且至少存在一个含时间分量的值；写入时归一化为 PostgreSQL 可无歧义解析的时间戳字符串（带显式时区者保留偏移，无时区者规范为 `YYYY-MM-DD HH:mm:ss(.sss)`）。
   - `TEXT`：其余所有情况（含混杂类型列）安全回退为 `TEXT`，所有非空值转为字符串写入。
3. **PostgreSQL 63 字节安全列名去重算法**：
   - 将非 `[a-zA-Z0-9_\u4e00-\u9fff]` 字符替换为 `_` 并折叠/裁剪首尾 `_`；若为空则取 `col`；若首字符为数字 `[0-9]` 则加前缀 `col_`（确保满足 `SAFE_COLUMN_NAME` 正则）。
   - 按 UTF-8 字节长度（`Buffer.byteLength(name, 'utf8') <= 63`）在完整 Unicode 码点边界安全截断，绝不切碎多字节中文字符。
   - 使用全局不区分大小写集合 `usedLowerCase` 判重：若候选名已存在，按序尝试 `_1, _2, ...`，并将基础名截断至 `63 - bytes('_n')` 后拼接后缀，直到在 `usedLowerCase` 中全局唯一，彻底消除 `['a!', 'a?', 'a_1']` 二次碰撞及超长中文列名截断碰撞。

### 3.2 `gist_data` 物理 Schema 隔离与只读角色权限

1. **单一数据 Schema 常量**：`@gist/database` 导出 `DATA_SCHEMA = 'gist_data'`；平台 23 张元数据表留在 `public`，所有分析物理表统一位于 `gist_data`。
2. **上传与删表边界**：
   - `DataSourceService.uploadTable` 在 `gist_data` 创建 `ut_*` 表、写入 `COMMENT ON TABLE/COLUMN`、向 `datasource_table_catalog` 登记 `schema_name = 'gist_data'`，并向 `AGENT_DB_USER` 执行 `GRANT SELECT ON TABLE gist_data."<table>"`。
   - `deleteTable` 与 `remove` 依据 `datasource_table_catalog.schema_name` 删除物理表及对应 `datasource_column_policy`，不再硬编码 `'public'`。
3. **目录、策略与证据查询统一指向 `gist_data`**：
   - `getAgentVisibleCatalogTables`、`queryDatasourceColumnPolicies`、`SchemaCatalogService.fetchRawSchemaRows` 与 `getSchemaDetail` 统一使用 `DATA_SCHEMA`（不再使用应用主连接的 `current_schema()` 或硬编码 `'public'`）。
   - `AnalysisArtifactController` 复用 `@gist/database` 的 `queryDatasourceColumnPolicies`，移除重复 SQL。
4. **AST + 只读事务 + 数据库角色三层收口**：
   - `SqlExecutor.validateTableScopes` 仅允许未限定表名或 `gist_data.<table>`（忽略大小写）；`public.*`、`pg_catalog.*`、`information_schema.*` 等一律抛出 `SQL_SECURITY_REJECTED`。
   - `DatabaseClient.queryReadOnly` / `queryReadOnlyWithFields` 在 `BEGIN READ ONLY` 后显式执行 `SET LOCAL search_path = gist_data`。
   - `init-db` 对 `AGENT_DB_USER` 回收 `public` Schema 权限（`REVOKE ALL ON SCHEMA public FROM PUBLIC, <agent_role>`、`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM PUBLIC, <agent_role>`，并确保应用账号 `DB_USER` 保留 `public` 与 `gist_data` 的 `USAGE, CREATE`），仅对 `gist_data` 授予 `USAGE` 及可见目录表的 `SELECT`，并设置 `ALTER ROLE <agent_role> SET search_path = gist_data`。
   - `agentDatabaseConfig()` 校验：禁止半配置（只配 `AGENT_DB_USER` 或只配 `AGENT_DB_PASSWORD`），禁止 `AGENT_DB_USER === DB_USER`；`NODE_ENV === 'production'` 缺失时强报错；非生产环境两者均未配置时打印告警并仍通过 `BEGIN READ ONLY` + `SET LOCAL search_path = gist_data` 兜底。

### 3.3 列级访问策略管理规则

1. **权限边界**：`GET` 与 `PUT` 列访问策略严格限制为数据源创建者（`data_source.created_by === userId`）；公共默认数据源（`created_by IS NULL`）与被授权协作者均返回 `403 Forbidden`。
2. **输入精确校验**：
   - `policies` 必须为数组（允许空数组？不，至少 1 项且上限 500 项，仅允许 `columnName`、`access`、`maskType` 三个键，拒绝未知字段与重复 `columnName`）。
   - 每个 `columnName` 必须存在于目标物理表 `pg_attribute`（未删除的用户列）。
   - `access === 'mask'` 时 `maskType` 必须为 `'redact' | 'last4' | 'hash'`；`access === 'allow' | 'deny'` 时 `maskType` 必须为 `null`。
3. **稀疏落库与派生分级**：
   - `access === 'allow'` 时删除 `datasource_column_policy` 对应行（缺省即允许，避免无意义默认行污染指纹）。
   - `access === 'mask'` 写入 `classification = 'sensitive'`；`access === 'deny'` 写入 `classification = 'restricted'`。
   - 保存事务内同步删除该数据源的 `datasource_suggestions` 缓存。

## 4. 状态流转与异常处理

| 场景 | 触发条件 | 确定性行为 |
| --- | --- | --- |
| 上传表头含非法字符、数字开头、重复或超长中文 | `['2024金额', 'a!', 'a?', 'a_1', '超长中文...']` | 自动规范化为合法且 <= 63 字节的全局唯一列名，原始表头完整写入 `COMMENT ON COLUMN` |
| 上传列含混杂值或异常日期（如 `2026-02-30`、`00123`） | 扫描列非空值发现不满足强类型条件 | 安全退回 `TEXT`，不丢失前导零，不因强转失败中断上传 |
| `AGENT_DB_USER` 直接查询 `public.app_user` | 绕过应用或经 SQL 执行 | 应用层 `SqlExecutor` 抛 `SQL_SECURITY_REJECTED`；即使直连 PG 也被数据库权限层拒绝（`permission denied`） |
| 存量表迁移发现同名冲突 | `public."t"` 与 `gist_data."t"` 同时存在 | `migrate:database` 事务中止并抛出明确冲突错误，不覆写或丢弃任何表 |
| 非数据源创建者访问或修改列策略 | 协作者或无关用户调用 `/column-policies` | 返回 `403 Forbidden`（`仅数据源创建者可管理列访问策略`） |
| 列策略提交非法组合 | `access = 'mask'` 且 `maskType = null`，或 `access = 'deny'` 且 `maskType = 'last4'`，或列名不存在 | 返回 `400 Bad Request`，不修改任何策略 |
| 列策略变更后读取旧 `QueryArtifact` | `accessFingerprint` 与当前策略集合不匹配 | 既有 `AnalysisArtifactController` 返回 `409 Conflict` 要求重新查询 |

## 5. 接口与数据变更

### 5.1 API 契约

- **变更现有接口（向后兼容增量字段）**：
  - `POST /api/datasources/:id/tables`：响应项 `DataSourceTable` 新增 `columns?: Array<{ name: string; originalName: string; type: 'BIGINT' | 'NUMERIC' | 'DATE' | 'TIMESTAMPTZ' | 'BOOLEAN' | 'TEXT' }>`，且 `schema_name` 返回 `'gist_data'`。
- **新增接口**：
  - `GET /api/datasources/:id/tables/:tableId/column-policies`
    - 权限：仅数据源创建者（`created_by === userId`）。
    - 响应：`TableColumnPolicyItem[]`，每项含 `{ columnName, columnType, comment, access, maskType }`（按物理列序 `attnum` 排列，未配置策略的列返回 `access: 'allow', maskType: null`）。
  - `PUT /api/datasources/:id/tables/:tableId/column-policies`
    - 权限：仅数据源创建者（`created_by === userId`）。
    - 请求体：`{ policies: Array<{ columnName: string; access: 'allow' | 'mask' | 'deny'; maskType: 'redact' | 'last4' | 'hash' | null }> }`。
    - 响应：更新后的完整 `TableColumnPolicyItem[]`。

### 5.2 数据模型与迁移

- **Schema DDL（`packages/database/src/schema.ts`）**：
  - 新增 `CREATE SCHEMA IF NOT EXISTS gist_data;`。
  - `datasource_table_catalog.schema_name` 与 `datasource_column_policy.schema_name` 默认值调整为 `'gist_data'`。
- **幂等迁移脚本（`scripts/migrate-database.mjs`）**：
  - 执行 `CREATE SCHEMA IF NOT EXISTS gist_data` 与默认值更新。
  - 查询 `datasource_table_catalog WHERE schema_name = 'public'`（排除全部 23 张平台表名作为安全兜底）：
    - 对每张存在于 `public` 的物理表执行 `ALTER TABLE public."<table>" SET SCHEMA gist_data`；若目标已存在同名表则报错中止事务。
    - 同步更新 `datasource_table_catalog` 与 `datasource_column_policy` 中对应记录的 `schema_name = 'gist_data'`。
  - 若环境变量已配置 `AGENT_DB_USER`，提示或配合 `pnpm init-db` 刷新角色对 `gist_data` 的 `SELECT` 授权并回收 `public` 权限。
- **初始化脚本同步**：
  - 更新 `apps/api/scripts/init-db.ts`、`scripts/init-local-db.mjs` 及 `evals/run.mjs` 全部适配 `gist_data` Schema。

## 6. AI 与工具契约

- **Schema 呈现变更**：`get_schema` 与 `SchemaCatalogSummaryV1` 中 `schema` 字段变为 `'gist_data'`；其余工具名称、参数与输出结构不变。
- **SQL 安全校验变更**：`SqlExecutor.validateTableScopes` 将唯一允许的显式 Schema 从 `'public'` 切换为 `'gist_data'`；未限定表名通过 `SET LOCAL search_path = gist_data` 解析到 `gist_data`。
- **Eval 样例**：`evals/run.mjs` 将测试夹具表建在 `gist_data` Schema 中，确保所有现有 8 条评测用例（含越权查询 `app_user` 拒绝用例）与新 Schema 隔离完全兼容。

## 7. 验收标准

- `[auto]` Given 包含整数、高精度小数（如 `12345.678901`）、带前导零编码（`00123`）、千分位金额（`1,234.50`）、`YYYY-MM-DD` 日期、带时间的时间戳、布尔值与混杂文本列的输入数据，When 经 `TableImportService` 推断并转换，Then 分别准确推断为 `BIGINT`、`NUMERIC`、`TEXT`、`NUMERIC`、`DATE`、`TIMESTAMPTZ`、`BOOLEAN`、`TEXT`，且无效公历日期（如 `2026-02-30`）与超 64 位整数安全回退不报错。
- `[auto]` Given 包含特殊字符、数字开头、二次碰撞（`['a!', 'a?', 'a_1', '2024金额']`）及超 63 UTF-8 字节多组中文表头的列名数组，When 调用 `ensureUniqueColumnNames`，Then 全部输出满足 `SAFE_COLUMN_NAME`、UTF-8 字节数 `<= 63` 且大小写不敏感全局唯一，无截断乱码。
- `[auto]` Given `SqlExecutor.validate` 配置白名单表 `['orders']`，When 校验 `SELECT * FROM orders` 与 `SELECT * FROM gist_data.orders`，Then 校验通过；When 校验 `SELECT * FROM public.app_user` 或 `SELECT * FROM public.orders`，Then 均抛出 `SQL_SECURITY_REJECTED`。
- `[auto]` Given `SchemaCatalogService` 查询数据源目录与结构，When 表登记在 `gist_data` 且列策略包含 `deny` 与 `mask`，Then `getStructuredSchema`、`getSchemaCatalogSummary` 与 `getSchemaDetail` 均基于 `gist_data` 返回，剔除 `deny` 列并标记 `masked: true`。
- `[auto]` Given `ColumnPolicyService` 与测试替身数据库，When 数据源创建者提交合法的 `allow / mask(last4) / deny` 策略，Then `allow` 执行删除、`mask/deny` 执行 upsert 并清空推荐缓存；When 非创建者操作或提交 `mask` 缺 `maskType` / `deny` 带 `maskType` / 未知列，Then 分别抛出 `403` 与 `400`。
- `[auto]` Given `pnpm check` 离线验证流水线，When 执行全量构建、类型检查、单测与 `eval --dry-run`，Then 全部通过。
- `[manual]` Given 本地已运行 `pnpm migrate:database` 与 `pnpm init-db`，When 使用 `AGENT_DB_USER` 直连 PostgreSQL 执行 `SELECT * FROM public.app_user`，Then 被 PostgreSQL 权限层拒绝；When 上传含日期与布尔列的 CSV 后向 Agent 提问按月聚合（`DATE_TRUNC`），Then 正常查询出数；When 在前端表列表打开「访问策略」将手机号设为 `mask (last4)` 或 `deny` 后再次提问，Then 脱敏与禁止策略立即生效。

## 8. 待定事项

无（已确认采用方案 A：生产环境强制独立 `AGENT_DB_USER`，开发环境禁止半配置与与主库同账号，全缺省时告警并配合只读事务与 `search_path = gist_data` 兜底）。
