# Gist Agent

<img src="./apps/web/public/gist-agent-banner.png" width="600" alt="Gist Agent" />

面向业务人员的证据驱动型 AI 数据分析助手：上传 CSV / Excel，用自然语言提问，Agent 执行受控只读 SQL，流式输出表格、图表与可查证的分析结论。

[English](README.en.md) · 简体中文

## 当前状态与项目入口

- **当前阶段**：V0 核心能力闭环已上线，已完成顶层设计分层与工程治理规划，当前按 **R0–R5 稳定化重构切片** 推进。详见 [产品迭代路线](docs/product/roadmap.md)。
- [设计文档索引](docs/README.md)：L1 全局设计、L2 模块设计、L3 功能规范与 ADR 的权威入口。
- [AGENTS.md](AGENTS.md)：AI Coding 的仓库级硬门禁与协作入口。
- [项目开发规范](docs/architecture/conventions.md)：设计分层、Spec 状态门禁、代码规范与 `check` / `eval` 验证标准。
- [全局技术架构](docs/architecture/overview.md)：进程拓扑、双连接池隔离、23 张表写入归属与异步流式投递架构。
- [部署与运维指南](DEPLOY.md)：Docker Compose 生产编排、环境变量、数据库迁移与排障。

## 快速启动

环境要求：Node.js 22、pnpm 9.15.9、PostgreSQL 17、Redis 7。

### 1. 安装与环境配置

```bash
pnpm install
test -e .env || cp .env.example .env
```

在 `.env` 中配置支持流式 Tool Calling 的 OpenAI 兼容模型（`OPENAI_API_KEY`、`OPENAI_BASE_URL`、`OPENAI_MODEL`）、数据库凭据、独立有效 `JWT_SECRET`（生产环境不少于 32 字符）、`APP_ORIGIN` 以及独立只读查询账号 `AGENT_DB_USER` / `AGENT_DB_PASSWORD`。

### 2. 一键开发启动（任选一种）

| 方式 | 启动命令 | 访问地址 | 停止方式 |
| --- | --- | --- | --- |
| 本机 Homebrew 数据库 + 应用热更新 | `pnpm dev:local` | http://localhost:5173 | `Ctrl+C`（同步停止应用与 Homebrew PG/Redis） |
| Docker 数据库容器 + 本机应用热更新 | `pnpm dev:docker` | http://localhost:5173 | `Ctrl+C`（停止应用与数据库容器，保留数据卷；也可单独执行 `pnpm stop:docker`） |

- `dev:local` 自动检查并启动本机 PostgreSQL 17 / Redis，初始化表结构与只读角色后并发启动 Web / API / Worker（需 `.env` 端口与本机服务一致）。
- `dev:docker` 仅在 Docker 中拉起 PostgreSQL（宿主机 `15432`）与 Redis（宿主机 `16379`），自动覆盖本次运行的连接地址并在宿主机热更新运行应用，无需手工改 `.env`。
- 两种方式的数据相互独立。首次进入后注册账号、创建私有数据源并上传 CSV/Excel（公共默认本地数据源禁止上传文件）。

## 工程结构与常用命令

| 目录 | 职责 |
| --- | --- |
| `apps/web` | Vue 3 + Pinia + ECharts，聊天流式渲染、证据抽屉、数据源与口径管理 |
| `apps/api` | NestJS REST API、JWT 鉴权、文件导入、任务创建、Outbox Relay 与单用户 SSE |
| `apps/worker` | NestJS + BullMQ Worker、并发租约、`AnalysisAgent`、只读 SQL 执行器与证据落库 |
| `packages/contracts` | 跨端共享状态机、SSE 事件、Artifact / AnalysisState / Memory 契约 |
| `packages/config` | 环境变量加载与生产安全配置校验 |
| `packages/database` | PostgreSQL 双连接池、23 张平台表 DDL、权限查询与记忆仓库 |
| `packages/llm` | OpenAI 兼容流式客户端、LangSmith 包装与辅助任务提示词 |
| `scripts` / `tests` | 本地启动、数据库迁移脚本与确定性单元/集成测试 |

| 命令 | 用途 |
| --- | --- |
| `pnpm dev` | 同时热更新启动 API、Worker、Web（需数据库与 Redis 已就绪） |
| `pnpm dev:api` / `pnpm dev:worker` / `pnpm dev:web` | 单独启动对应进程 |
| `pnpm typecheck` | 全工作区 TypeScript / Vue 严格类型检查 |
| `pnpm build` | 按拓扑顺序构建全部共享包与应用 |
| `node --test tests/*.test.cjs` | 运行确定性测试套件（需先 `pnpm build`） |
| `pnpm init-db` | 初始化平台表结构、默认本地数据源与 `AGENT_DB_USER` 只读角色 |
| `pnpm migrate:database` | 执行存量数据库结构升级（详见 [DEPLOY.md](DEPLOY.md)） |

## 许可证

[MIT](LICENSE)
