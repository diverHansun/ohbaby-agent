# 3. 参考项目对标与取舍（improve-3：session-scratch 白板防失忆、并行交接与活动态指针）

> 源码核查基线：`/Users/hansun025/Projects/code-cli/` 下的 `claude-code`、`codex`、`ZCode`、`opencode`、`Step-Code`。

| 参考项目 | 源码锚点 | 做法亮点 | 本轮取舍 |
| :--- | :--- | :--- | :--- |
| **Codex** | `codex/codex-rs/ext/history-notes/src/extension.rs:31,98,139`；`tools.rs:97` | 提供有界的 `notes.thread_hint`（≤4 KB，空或失败不注入）提醒模型已有笔记；按 agent 划分相对路径命名空间防碰撞。 | **借鉴**：借鉴有界、空则省略的 `thread_hint` 思路（本轮收紧为每代压缩仅 1 次、≤2 KiB 防前缀抖动）；**不照搬**：Codex 的虚拟私有 notes 与 `ohbaby-agent` 用户可见 Files 面板契约不同，不造新笔记 CRUD 工具。 |
| **ZCode** | `ZCode/apps/zcode-cli/packages/core/src/workflow/scheduler/node-runner.ts:140`；`workflow/expert/prompts.ts:62,81` | 按安全化 `node.id` 生成确定性路径 `artifacts/exec/<node>.md`，后续节点直接消费磁盘产物路径。 | **借鉴**：宿主给并行子代理分配确定性 `handoffs/<sanitizedExecutionId>/` 前缀，彻底避免并行同名角色碰撞。 |
| **OpenCode (V2)** | `opencode/packages/core/src/session/compaction-subagents.ts:13,34,65`；`compaction-background.ts:10,21` | 压缩时实时采集直接子代理（running 优先、最多 20 条）和本会话后台作业（最多 20 条，命令 ≤200 字符），标明是压缩时刻的状态快照。 | **借鉴（放大器 3）**：做成独立 `active-work` provider，仅在确有未完成子代理或 shell job 时于压缩首轮注入有界指针，全空闲时 0 字节。 |
| **Claude Code** | `claude-code/src/coordinator/coordinatorMode.ts:104`；`src/utils/permissions/filesystem.ts:384,404` | 单会话 `0o700` `scratchpad` 目录由主/子代理共享读写，作为跨 worker 持久知识区。 | **一致**：保留 `ohbaby-agent` 现有共享 `session-scratch` 架构，重点补上跨压缩发现能力。 |
| **Step-Code** | `Step-Code/packages/coding-agent/docs/context-management.md:3,9,15`；`live-context/manager.ts:261` | 实验性 CLM（可编辑工作上下文镜像）实测 930K 会话每轮 47–72 秒（原生摘要 16–19 秒）且仅省 ~12%；其状态通知“留在初次插入位、状态变化才追加”原则很实用。 | **拒绝 CLM，借鉴通知稳定性**：继续严守 reminder 原位锚定与 `previousKey` 短路。 |
