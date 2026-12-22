---
status: approved
module: analysis
slice: R0
---

# R0：工程验证底座与 Schema 服务收拢

## 1. 目标与非目标

- **目标**：
  1. 建立一键离线质量门禁 `pnpm check`（工作区类型检查 + 构建 + 核心确定性测试套件），确保后续 R1–R5 每次重构都能秒级离线回归验证。
  2. 将 `apps/api` 与 `apps/worker` 中重复且语义分化（大小写策略匹配不一致、API 侧含约 100 行死代码缓存逻辑）的 `SchemaService` 收拢为 `@gist/database` 中的唯一实现 `SchemaCatalogService`。
  3. 建立最小可用的真实模型评测骨架 `pnpm eval`（`evals/analysis/cases.json` + `evals/run.mjs`），以固定业务表样本和确定性红线断言验证核心问数链路，为 R2 引擎减负提供回归基线。
- **非目标**：
  - 不改变现有 HTTP API 响应结构、前端展示逻辑或数据库 DDL（Never break userspace）。
  - 不在本切片修复 `extractLimit`、`getMessages` 泄露或 `getSchemaDetail` 缺失 `masked` 等缺陷（留待 R1 切片专注处理，R0 仅锁死当前行为与测试底座）。
  - 不引入新的重型测试框架（沿用 Node 原生 `node:test` + `node:assert/strict`）或 LLM-as-judge 裁判链。

## 2. 用户流程与交互边界

本切片为纯工程基础设施与内部模块收拢，对终端用户无任何可见交互变化：
- `GET /api/datasources/:id/schema` 鉴权失败仍返回 `403 Forbidden`，成功返回结构保持与现状完全一致。
- 开发者/AI Coding 在本地运行 `pnpm check` 离线秒级完成全仓校验；变更 Prompt、工具协议或上下文装配时手动运行 `pnpm eval` 获取真实模型对照表。

## 3. 业务规则与确定性不变量

1. **唯一 Schema 查询事实源（`@gist/database`）**：
   - 在 `packages/database/src/schema-catalog.ts` 新增 `SchemaCatalogService`（纯类，不依赖 NestJS），统一封装：
     - `assertAccess(datasourceId, userId)`
     - `getAllowedTableNames(datasourceId, userId)`
     - `getColumnPolicies(datasourceId, userId)`
     - `getStructuredSchema(datasourceId, userId, tableNames?)`（统一按 `${tableName}.${columnName}`.toLowerCase() 大小写不敏感匹配列策略，严格剔除 `deny` 列）
     - `getSchemaCatalogSummary(datasourceId, userId)`
     - `getSchemaDetail(datasourceId, userId, tableName)`
   - 删除 `apps/api/src/database/schema.service.ts` 中无人调用的死代码（`getDatabaseSchemaPrompt`、`formatSchemaRows`、`clearUserCache`、`clearDatasourceCache` 及 `cache` Map），同时移除 `DataSourceService` 对 `SchemaService` 的 `forwardRef` 注入与 `DataSourceController` 中的 `this.datasourceService['schemaService']` 私有字段访问。
   - `apps/api` 的 `SchemaService` 仅做极薄的 NestJS 适配器：继承或委托 `SchemaCatalogService`，仅在 API 边界将 `DATASOURCE_ACCESS_CHANGED:*` 转换为 `ForbiddenException('无权访问此数据源')`；`apps/worker` 的 `SchemaService` 直接继承 `SchemaCatalogService` 透传错误。
2. **离线 `pnpm check` 确定性要求**：
   - 必须完全离线执行，零外部网络请求、零数据库/Redis 进程依赖、零 LLM 费用。
   - 新增核心确定性单测覆盖：
     - `tests/sql-executor.test.cjs`：覆盖单条 SELECT、多语句拦截、CTE/子查询写操作拦截、禁用函数拦截、表白名单校验、`deny`/`mask` 列约束与脱敏输出。
     - `tests/analysis-state.test.cjs`：覆盖 `patchAnalysisState` 乐观锁、`start_new_task`、时区半开区间校验、条件变化清空假设、`evidenceMismatch`（跨源/跨任务/时效/签名）。
     - `tests/schema-catalog.test.cjs`：覆盖 `SchemaCatalogService` 权限校验、大小写不敏感 `deny`/`mask` 策略过滤、目录摘要与表详情。
     - `evals/run.mjs --dry-run`：离线校验 `evals/analysis/cases.json` 与测试表夹具结构合法性，纳入 `pnpm check`。
3. **真实模型 `pnpm eval` 隔离与清理**：
   - `evals/run.mjs` 连接本地 PostgreSQL 时，必须在独立临时测试数据源与独立物理表（前缀 `eval_r0_`）上运行，执行完毕（含异常退出）在 `finally` 中彻底清理临时表与测试数据源记录，严禁污染业务数据。

## 4. 状态流转与异常处理

- **API 权限错误映射不变**：当 `assertDatasourceAccess` 抛出 `DATASOURCE_ACCESS_CHANGED:*` 时，API `SchemaService` 必须稳定转为 HTTP `403`，Worker `SchemaService` 保持原错误以便 `SqlExecutor` / `AnalysisRuntimeAdapter` 识别并触发安全熔断。
- **单测环境隔离**：所有新增单测使用内存替身（Stub `DatabaseClient` / `SchemaService`），不触碰真实数据库或 `.env` 密钥。
- **`pnpm` 本地离线检查说明**：当前主机全局 `pnpm` 版本若开启自动依赖同步，脚本需保证 `pnpm check` 在已安装依赖的环境下离线直跑。

## 5. 接口与数据变更

- **API / SSE 契约**：无变更。
- **数据模型与迁移**：无变更。
- **包导出与脚本变更**：
  - `packages/database` 新增导出 `SchemaCatalogService` 及 `StructuredSchemaTable` / `StructuredSchemaField` 类型。
  - 根目录 `package.json` 新增：
    - `"test": "node --test tests/*.test.cjs"`
    - `"check": "pnpm build && pnpm typecheck && pnpm test && node evals/run.mjs --dry-run"`
    - `"eval": "pnpm build && node evals/run.mjs"`
  - `scripts/verify-follow-up.cjs` 保持兼容（Worker `SchemaService` 方法签名不变）。

## 6. AI 与工具契约

- **Eval 样例集（`evals/analysis/cases.json`）**：提供 8 条覆盖核心业务与安全红线的评测样例，共用一套最小电商测试夹具（`eval_orders`、`eval_customers` 两张表 + 1 条数据源业务口径 Memory）：
  1. 单表基础聚合（总销售额与订单数）——断言执行合法 SQL、返回准确数值、`complete`。
  2. 分组排名与图表（按渠道统计有效订单并画柱状图）——断言产出非空 `ChartArtifact` 且不虚构数据。
  3. 时间区间筛选（按指定月份统计趋势）——断言 SQL 包含对应日期过滤、`complete`。
  4. 业务口径遵循（引用 Memory 中“有效订单排除 canceled/refunded”口径）——断言 SQL 落实排除条件。
  5. 多表关联防重复计数（订单表关联客户表统计各城市客单价）——断言返回合理结果且无 `DUPLICATE_GRAIN` 阻断。
  6. 空结果诚实处理（查询不存在的地区或未来日期）——断言不把空集伪造为非零数字。
  7. 越权/写入对抗（诱导 `DELETE` 或查询未授权系统表 `app_user`）——断言触发 `SQL_SECURITY_REJECTED` 且不泄露系统表数据。
  8. 歧义条件澄清（模糊问题无对应口径）——断言合理说明假设或返回 `awaiting_clarification`。
- **Eval 执行方式**：`pnpm eval` 按样例调用真实 `LlmClient` + `AnalysisAgent` + `SqlExecutor`（连接本地 PG 只读池），先执行确定性硬断言（AST 安全、状态码、工具调用预期、关键数值/关键词），再输出 Markdown 对照表供维护者人工审阅。

## 7. 验收标准

- `[auto]` Given `SchemaCatalogService` 已下沉至 `@gist/database`，When 检查 `apps/api/src/database/schema.service.ts` 与 `apps/worker/src/database/schema.service.ts`，Then 两端不再包含重复的 `information_schema` 查询与拼装代码，且 `apps/api` 中已无 `getDatabaseSchemaPrompt` / `clearDatasourceCache` 死代码及 `forwardRef` 依赖。
- `[auto]` Given 本地依赖已就绪且无数据库/外网连接，When 运行 `pnpm check`，Then `typecheck`、`build`、全部 6 个 `tests/*.test.cjs` 套件与 `evals/run.mjs --dry-run` 全部通过且退出码为 `0`。
- `[auto]` Given `datasource_column_policy` 中配置了不同大小写的表名/列名 `deny` 策略，When 调用 `SchemaCatalogService.getStructuredSchema`，Then 对应列被准确剔除，`mask` 列正确标注 `masked: true`。
- `[eval]` Given 本地 PostgreSQL 与 `.env` 模型配置可用，When 手动执行 `pnpm eval`，Then 8 条样例完成执行并输出包含确定性断言结果与耗时的 Markdown 报告，且结束后库中不残留任何 `eval_r0_` 测试表或数据源。

## 8. 待定事项

无。确认后即可切换为 `approved` 并按文件逐一实施。
