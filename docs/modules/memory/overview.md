---
status: approved
module: memory
---

# 业务口径与数据源记忆模块概要设计（Memory）

## 1. 模块定位与职责

本模块负责按数据源维度沉淀、版本化管理与跨会话复用长期业务知识（如核心指标计算公式、有效订单过滤口径、业务枚举含义与默认统计周期约定），并通过“候选提议 + 所有者确认”机制守住知识库质量边界。

- **负责**：正式口径（`datasource_memory`）的增删改查、不可变版本历史（`datasource_memory_revision`）记录、基于二元字符 N-gram 的相似口径冲突提示（`relatedMemories`）、分析过程中的口径候选提议（`datasource_memory_candidate`）与所有者确认/编辑/拒绝闭环、单轮分析启动时的固定版本快照读取。
- **不负责**：表与列的物理注释存储（归属 DataSource 的 PostgreSQL `COMMENT`）、仅限当前对话任务生效的临时口径约定（归属 Analysis 的 `AnalysisState.temporaryNotes`）。

## 2. 核心业务流程与机制

### 2.1 三类口径承载物的边界

系统严格区分三种不同寿命的业务语义，防止临时假设污染全局口径：
1. **字段物理注释（PG `COMMENT`）**：解释单张表某个字段的物理含义与取值格式，随 `get_schema` 自动提供。
2. **数据源正式记忆（`DatasourceMemory`）**：跨表、跨会话长期生效的业务规则与指标口径（结构为 `{ name, description }`），归属整个 `DataSource`。
3. **本任务临时约定（`temporaryNotes`）**：用户在当前对话临时指定的统计口径（如“这次先不算退款单”），存入 `AnalysisState`，仅在当前 `taskId` 内跨轮继承，切换新任务即清空。

### 2.2 口径写入的两条路径

1. **管理页手动维护（`/memories` -> `MemoryController`）**：
   - 数据源所有者可直接新建、按 `expectedVersion` 乐观锁编辑或软删除（`status = 'deleted'`）正式口径。
   - 编辑前前端可调用 `POST /api/memories/related` 计算同名、同内容或相似度 `>= 0.55` 的既有活跃口径（最多 5 条），辅助人工排查重复或矛盾定义。
2. **对话内口径捕获与候选确认**：
   - **前置显式意图分流（现状实现，`prepareConversationMemory`）**：分析启动前用正则匹配以“记住……”开头的用户消息；若边界清晰、不含复合查询指令且不含“修改/改成”等变更词，若当前用户恰好是数据源所有者则直接写入正式记忆（`source = 'conversation'`），否则降级创建 `pending` 候选或返回 `review_required` 交由模型处理。
   - **模型提炼候选（`ProposeMemoryTool`）**：模型在对话中识别到可复用口径时调用 `propose_memory`（绝无直接修改或删除正式记忆的工具能力），写入 `datasource_memory_candidate`。
   - **所有者卡片决策（`CandidateController`）**：仅当所属 `generation.status = 'completed'` 后，数据源所有者可在回答下方候选卡片中选择“确认保存”（支持编辑文本或指定替换既有 `memoryId + expectedMemoryVersion`）、“拒绝”或“仅本次使用”（拒绝候选并自动发送一条临时口径追问）。

### 2.3 轮次固定快照召回

每轮 `Generation` 启动时调用 `MemoryRepository.snapshot` 一次性读取当前数据源全部 `active` 正式口径存入 `analysis_state_draft.memories`。本轮内 `list_memories`、`read_memory` 与 `update_analysis_state(memoryRefs)` 均严格针对该固定快照工作——即使管理页在分析途中编辑了某条口径，也只会在下一轮新任务生效，保证单轮证据链与所引用口径版本（`id + version`）绝对自洽。

## 3. 数据归属与关键不变量

- **权威写入表**：`datasource_memory`、`datasource_memory_revision`、`datasource_memory_candidate`（仓库逻辑集中于 `packages/database/src/memory-repository.ts`）。
- **核心不变量**：
  - **所有者独占写权限**：任何具有数据源访问权的用户均可读取正式口径并在对话中触发候选提议，但**创建、修改、软删除正式口径及确认/拒绝候选严格要求 `data_source.created_by = userId`**；公共数据源（`created_by IS NULL`）禁止普通用户写入正式口径。
  - **同源活跃标题唯一与版本只增不改**：`normalized_name`（NFKC + 小写 + 空白折叠）在同一数据源 `status = 'active'` 记录中唯一；每次新增、编辑、软删除均使 `version + 1` 并追加一行不可变 `datasource_memory_revision`。
  - **溯源存活于会话生命周期之外**：`datasource_memory_revision.source_message_id` 故意不建指向 `message(id)` 的级联外键——删除源对话后，已转正的数据源口径及其历史版本永久保留；而尚未转正的 `datasource_memory_candidate` 随源对话/消息级联清理。

## 4. 跨模块协作契约

- **与 Analysis 证据链绑定**：模型选用的口径以 `{ id, version }` 记录进 `AnalysisState.memoryRefs`，并在每次 SQL 执行落库时连同口径全文快照写入 `query_artifact.analysis_context.memories`；当后续轮次口径版本升级导致 `conditionSignature` 变化时，旧证据自动被识别为条件不匹配，触发重新查询。

## 5. 现存设计问题与演进方向（对应 Roadmap R4 / V1.1-2）

1. **`parseMemoryIntent` 正则直写逻辑复杂且破坏事务边界（R4）**：`packages/database/src/memory-policy.ts` 用多层中文正则拆分“记住……另外帮我查……”，既容易误判自然语言边界，又在分析尚未完成前直接落库正式口径（任务失败或取消无法回滚），与候选确认机制形成双轨冗余。R4 切片将废除前置正则直写，统一收敛为模型 `propose_memory` 候选 + 人工一键确认。
2. **口径规模增长后的翻页召回瓶颈（V1.1-2）**：首屏目录仅注入前 20 条口径摘要（截断至 200 字），缺少按表关联或全文检索预召回能力。

上游：[产品概要设计](../../product/overview.md)、[全局技术架构](../../architecture/overview.md)、[产品迭代路线](../../product/roadmap.md)。
