# Worker 分析链路接入（AgentScope）

本地联调版使用 Node.js 24 与 `@agent-scope/sdk@0.3.0`（支持 CommonJS + ESM 双模导出，0 运行时依赖）。SDK 尚未发布至 npm，仓库通过本地 tarball 消费（`*.tgz` 不进 Git）。新克隆在 `pnpm install` 前需从 `fe-agent-scope` 生成本地包：

```sh
mkdir -p apps/worker/vendor
(
  cd "${AGENT_SCOPE_REPO:?请先指定 AgentScope 根目录}" || exit 1
  corepack pnpm --filter @agent-scope/sdk build
  corepack pnpm --filter @agent-scope/sdk pack --out "$OLDPWD/apps/worker/vendor/agent-scope-sdk-0.3.0.tgz"
)
pnpm install
pnpm --filter @gist/worker... build
node --test tests/agent-scope.test.cjs
```

`@agent-scope/sdk@0.3.0` 同时提供 ESM、CommonJS 与经典 TypeScript `main`/`types`，`apps/worker` 保持原 `"module": "commonjs"` 无需额外编译配置。更新包后核对锁文件完整性，不直接引用源码路径代替打包产物。

## 启用与停用

在 `.env` 配置以下环境变量（在 AgentScope 控制台 `/projects/<id>/settings` 生成项目 Write Key）：

```env
AGENT_SCOPE_ENABLED=true
AGENT_SCOPE_ENDPOINT=http://127.0.0.1:4000
AGENT_SCOPE_API_KEY=as_wk_...
AGENT_SCOPE_SERVICE_NAME=gist-agent-worker
AGENT_SCOPE_ENVIRONMENT=development
AGENT_SCOPE_CAPTURE_CONTENT=true
AGENT_SCOPE_INCLUDE_USAGE=true
```

- 必须显式设置 `AGENT_SCOPE_ENABLED=true` 才会开启上报；设为 `false` 或移除后所有埋点自动退化为零开销直通。
- `AGENT_SCOPE_INCLUDE_USAGE=true` 让 `wrapOpenAI` 自动为流式请求补齐 `stream_options: { include_usage: true }`（若下游模型代理不支持该参数，设为 `false` 并重启即可，不会篡改原请求体）。
- 建议同时关闭 `LANGSMITH_TRACING=false` 与 `LANGFUSE_TRACING_ENABLED=false` 以避免重复采集。

## 业务接入点（零胶水文件）

当前接入不新增任何自定义适配器或脱敏文件，直接调用 `@agent-scope/sdk` 开箱 API：

1. **LLM 客户端自动包装**：[packages/llm/src/index.ts](../../packages/llm/src/index.ts) 用 `wrapOpenAI` 包裹 OpenAI 客户端，自动采集流式/非流式模型调用、模型参数、工具调用分片、TTFC 与用量。
2. **分析根与流式答复**：[analysis-runtime-adapter.ts](../../apps/worker/src/analysis/analysis-runtime-adapter.ts) 用 `observeAgent('gist-agent.analysis', ...)` 包裹一次分析任务（携带 `sessionId`、`generationId`、`datasourceId`），并在 SSE 发出 `text_chunk` 与结束时通过 `updateActiveSpan` 更新可见答复与终态。
3. **工具执行与参数校验**：[analysis-agent.ts](../../apps/worker/src/analysis/analysis-agent.ts) 在实际 `tool.execute` 处用 `observeTool` 包裹，工具业务失败与参数校验失败分别记录 `tool.business_failed` 与 `tool.validation_failed` 事件。`finish_analysis` 属于控制调用，不生成虚假 `TOOL` 节点。
4. **退出刷新**：[generation-worker.service.ts](../../apps/worker/src/chat/generation-worker.service.ts) 在 `onApplicationShutdown` 等待 BullMQ Worker 关闭后调用 `shutdown()` 刷新在途批次。

## 脱敏与故障隔离

- SDK 默认开启正文采集（单字段上限 256 KiB，超限安全截断而非整块丢弃），并内置敏感键名（`authorization`、`apiKey`、`password`、`token`、`secret` 等）及内联密钥（`Bearer ...`、`sk-...`、`as_wk_...`、`as_rt_...`）脱敏。
- 上报失败、断连或序列化异常均由 SDK 内部隔离，不会重复执行业务回调或改变原始返回值与异常。
- 如需关闭正文采集，设置 `AGENT_SCOPE_CAPTURE_CONTENT=false` 并重启 Worker，或在 AgentScope 控制台项目设置中关闭采集/清理历史正文。
