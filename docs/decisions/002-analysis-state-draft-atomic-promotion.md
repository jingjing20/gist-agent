---
status: accepted
---

# ADR-002：分析状态采用单轮草稿隔离与完成事务原子提升

## 1. 背景与问题

多轮数据分析对话要求后续追问能够准确继承前序轮次已确立的时间范围、筛选条件、分析粒度与业务口径版本（`AnalysisState`）。但在真实运行中，某一轮 `Generation` 可能在中途修改了若干次状态后遭遇超时、模型协议报错、用户主动点击停止，或者极小概率下的并发重投。若工具在运行期直接原地覆写会话正式状态，失败或取消轮次的半成品条件与未证实假设就会污染后续正常对话。

## 2. 决策

将分析状态拆分为**会话级正式表 `analysis_state`**（每会话最多 1 行）与**任务级草稿表 `analysis_state_draft`**（每 `Generation` 最多 1 行）：

1. **运行期严格隔离**：每轮 `Generation` 启动时以当前 `analysis_state.revision` 作为 `base_revision`（首次为 `0`）初始化本轮 `analysis_state_draft`，同时在草稿行内冻结本轮数据源 `active` 正式口径快照（`memories`）。Agent 执行期间的所有 `update_analysis_state` 仅在校验 `writer_token` 后更新该草稿行。
2. **终态同事务原子提升（`promoteAnalysisDraft`）**：当且仅当 Worker `GenerationService.finalize` 将任务终结为 `completed` 时，在同一 PostgreSQL 事务内锁定 `conversation` 与 `analysis_state` 行，校验当前正式 `revision === draft.base_revision`，无冲突才将草稿 `UPSERT` 提升为最新 `analysis_state`；若任务终结为 `failed` 或 `cancelled`，不执行提升，正式状态保持原样；若发生版本冲突，整个 `completed` 事务回滚并降级记为 `failed`。

## 3. 权衡与代价

- **收益**：不用引入复杂的事件溯源或反向补偿回滚逻辑，即可保证正式上下文只包含成功完成轮次的干净状态；同时草稿行天然保留了失败轮次当时的状态快照与上下文裁剪报告（`context_reports`），便于事后排障。
- **代价**：多维护一张草稿表与终态行锁校验；历史已完成/已失败的 `analysis_state_draft` 记录不会自动删除，需在后续治理切片（[Roadmap R5](../product/roadmap.md)）补齐保留期清理策略。

## 4. 关联文档

- [分析状态草稿提升、证据适用性与收尾门禁契约](../modules/analysis/features/analysis-state-and-evidence-gate.md)
- [生成任务生命周期、租约与流式补洞契约](../modules/chat/features/generation-and-stream-delivery.md)
