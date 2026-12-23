# 设计文档索引

本目录保存 Gist Agent 的权威设计资产。文档用于指导维护者与 AI Coding 理解业务主干、架构边界与模块契约；存量交付基线与后续重构/功能进度统一以仓库代码、Git 历史及 [产品迭代路线](product/roadmap.md) 为准。

## L1 · 全局概要设计

| 文档 | 权威职责 | 适合何时阅读 |
| --- | --- | --- |
| [产品概要设计](product/overview.md) | 产品定位、核心数据分析闭环、领域概念模型、功能地图与非目标 | 理解项目全貌或评估产品需求边界 |
| [产品迭代路线](product/roadmap.md) | V0 已交付基线、现存架构问题诊断、R0–R5 治理重构切片与 V1.1 演进计划 | 选择下一个开发/重构任务或核对进度 |
| [全局技术架构](architecture/overview.md) | 进程与包分层、数据库双连接隔离、23 张表写入归属、异步事件流与安全基线 | 跨模块设计、排查全链路问题、评审架构变更 |
| [项目开发规范](architecture/conventions.md) | L1–L3 文档分层、Spec 状态门禁、代码规范、`check` / `eval` 双轨验证与交付标准 | 任何设计、重构或功能开发任务开始前 |

## L2 · 模块概要设计

位置：`docs/modules/<module>/overview.md`。定义各业务模块的职责边界、核心流程、权威数据归属、关键不变量、跨模块契约及现存待治理问题。

| 模块 | 文档 | 核心职责范围 | 状态 |
| --- | --- | --- | --- |
| 账号与用户体系（Auth） | [auth/overview.md](modules/auth/overview.md) | 注册登录、JWT 凭据版本校验、SMTP 找回密码、个人资料 | `approved` |
| 数据源与 Schema（DataSource） | [datasource/overview.md](modules/datasource/overview.md) | 数据源三级权限、CSV/Excel 导入建表、列注释 AI 增强、列访问策略、首页推荐问题 | `approved` |
| 会话与流式交付（Chat） | [chat/overview.md](modules/chat/overview.md) | 会话与消息管理、Generation 生命周期、写入权租约、Outbox -> Redis Streams -> SSE 实时流与补洞 | `approved` |
| 分析引擎与证据（Analysis） | [analysis/overview.md](modules/analysis/overview.md) | 单循环 AnalysisAgent、上下文预算装配、只读 SQL AST 执行器、结果质量评估、Query/Chart Artifact 与追问推荐 | `approved` |
| 业务口径与记忆（Memory） | [memory/overview.md](modules/memory/overview.md) | 数据源级正式记忆、版本历史、模型候选提议确认、轮次固定快照召回 | `approved` |

## L3 · 功能与核心机制详细设计

位置：`docs/modules/<module>/features/<feature>.md`，统一遵循 [功能详细设计模板](templates/feature-spec.md)。存量功能仅对跨表/跨进程高复杂度核心机制保留基线 L3；后续所有重构切片（R0–R5）与新功能切片在编码前按需建立 L3，仅 `approved` 状态允许进入业务编码。

| 归属模块 | 切片 / 基线 | 功能规范 | 状态 |
| --- | --- | --- | --- |
| 会话与流式交付 | V0 基线 | [生成任务生命周期、租约与流式补洞契约](modules/chat/features/generation-and-stream-delivery.md) | `approved` |
| 分析引擎与证据 | V0 基线 | [分析状态草稿提升、证据适用性与收尾门禁契约](modules/analysis/features/analysis-state-and-evidence-gate.md) | `approved` |
| 分析引擎与证据 | R0 | [工程验证底座与 Schema 服务收拢](modules/analysis/features/r0-verification-and-schema-consolidation.md) | `approved` |
| 分析引擎与证据 | R1 | [正确性、安全与竞态缺陷修复](modules/analysis/features/r1-correctness-security-and-race-fixes.md) | `approved` |
| 分析引擎与证据 | R2 | [分析引擎减负与 AST 条件核验](modules/analysis/features/r2-analysis-engine-simplification-and-ast-check.md) | `approved` |
| 数据源与 Schema | R3 | [数据导入重构、物理 Schema 隔离与列策略管理闭环](modules/datasource/features/r3-table-import-schema-isolation-and-column-policy.md) | `approved` |
| 业务口径与记忆 | R4 | [业务口径（Memory）链路简化](modules/memory/features/r4-memory-pipeline-simplification.md) | `approved` |
| 会话与流式交付 | R5 | [流式投递瘦身、存储生命周期清理与 `/health` 探针](modules/chat/features/r5-stream-slimming-retention-and-health.md) | `approved` |

## ADR · 架构决策记录

位置：`docs/decisions/`。记录跨模块、安全关键或有显著工程代价的架构取舍。

| 编号 | 决策主题 | 文档 | 状态 |
| --- | --- | --- | --- |
| ADR-001 | Agent SQL 采用 AST 白名单校验与独立只读连接池隔离 | [001-sql-ast-and-readonly-isolation.md](decisions/001-sql-ast-and-readonly-isolation.md) | `accepted` |
| ADR-002 | 分析状态采用单轮草稿隔离与完成事务原子提升 | [002-analysis-state-draft-atomic-promotion.md](decisions/002-analysis-state-draft-atomic-promotion.md) | `accepted` |
| ADR-003 | 跨进程任务与流式事件采用 PostgreSQL Outbox 双层投递 | [003-transactional-outbox-and-dual-event-log.md](decisions/003-transactional-outbox-and-dual-event-log.md) | `accepted` |

## 阅读与维护约定

1. **新成员 / 新会话上手顺序**：[产品概要设计](product/overview.md) → [全局技术架构](architecture/overview.md) → [产品迭代路线](product/roadmap.md) → 目标任务的 L2 模块文档与对应源码。
2. **契约变更方式**：修改业务规则、状态机、表结构或工具协议前，先原地修订对应 L2/L3 文档并经维护者确认，不另建过程性报告或追加文末补丁。
3. **运维部署参考**：生产容器编排、环境变量与数据库初始化操作见根目录 [README.md](../README.md) 与 [DEPLOY.md](../DEPLOY.md)。
