# 长会话记忆增强与会话内回忆

本议题于 2026-12-05 开启，当前代码基线为 `main@946e5adb`（2026-12-07），总开发分支为 `Hansunmac26/session-memory-improve`。

目标是分批补齐多轮压缩后的记忆断层：
- **本批次（先做 · 三点优化，`improve-1` ~ `improve-3`）**：打通本归属会话 `tool-results/` 只读免审批回查与结构化回执、跨次压缩继承 `<read-files>` / `<modified-files>`、强化 `session-scratch` 团队白板防失忆与并行交接前缀（含压缩后活动态后台任务指针）。
- **后续独立批次（暂缓实施 · 核心新增）**：会话内回忆（`history_search` + `history_read` 后端优先，Web/TUI 暂缓），待进一步调研并单独通过 `plan-module-design` + `plan-code-improvement` 定稿后再实施。
- **独立后续议题**：`/rewind files`（文件回滚），与本批次彻底解耦。

---

## 1. 分轮方式说明（方案 C：显式预拆三轮）

> **关于 `plan-code-improvement` 0.4 分轮规则的显式说明**：按默认规则，议题通常先立 `improve-1/`，后续轮次在上轮 `05` 验收后再建目录。因本批次「三点优化」横跨 `sandbox`、`tool-scheduler`、`session-storage`、`context`、`reminder` 与 `subagents` 多条正交链路，经用户 2026-12-07 显式拍板采用**方案 C**：先一次性产出 `improve-1/`、`improve-2/`、`improve-3/` 三套完整规划文档（含 `00`–`04` 及受影响模块级 `improve-N/`），交由 **Opus-5-5 High** 与 **Codex GPT-6.2-Astra High** 双模型联合评审并修订通过后，按 `improve-1 → improve-2 → improve-3` 顺序各自拉独立子分支实施、每轮完成后由 Codex GPT-6.2-Astra High 独立测试并合并回开发总分支，各自产出独立 `05-implementation-acceptance.md`。`improve-3` 合入后执行全量测试、内置浏览器 E2E 与 `tests/models-4-tests.md` 真实模型端到端压测，终审通过后合并回 `main`。

---

## 2. 轮次地图

| 轮次 | 开启日期 | 触发方式 | 聚焦范围 | 主战场模块 | 状态 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| [improve-1](./improve-1/00-discussion.md) | 2026-12-07 | 首轮 | **优化 2**：owner 级 `tool-results/` 受控只读免审批（`read`/`grep`/`glob`/`list`/`view_image`）+ 双层 `spillExempt` + 结构化落盘回执 | `sandbox`、`core/tool-scheduler`、`tools`、`utils`、`services/session-storage` | 规划评审中（待实施与 `05` 验收） |
| [improve-2](./improve-2/00-discussion.md) | 2026-12-07 | 方案 C 显式预拆（接续 `improve-1`） | **优化 1**：跨次压缩继承 typed `fileOps`（`<read-files>` / `<modified-files>`）+ 终态/`dry_run` 清洗 + 读写互斥 + `bash` `simpleReadPath` 精准元数据 + 条数/字节双限 | `core/context`、`tools/bash` | 规划评审中（待实施与 `05` 验收） |
| [improve-3](./improve-3/00-discussion.md) | 2026-12-07 | 方案 C 显式预拆（接续 `improve-2`） | **优化 3**：`session-scratch` 宿主分配 `handoffs/<executionId>/` 前缀 + 有界防卡顿扫描 + 每代压缩一次 `scratch-manifest` 提醒 + 活动态后台任务/子代理指针（空闲 0 字节） | `services/session-storage`、`services/reminder`、`agents/subagents`、`core/system-prompt`、`adapters/ui-runtime` | 规划评审中（待实施与 `05` 验收） |

---

## 3. 文档地图

### 总览与前期调研

| 文档 | 内容 |
| :--- | :--- |
| [方向讨论与初步记录](overview-direction-and-decisions.md) | 现状基线、已确认决定（D1–D9）、Codex GPT-6.2-Astra 对核心回忆 A1–A6 的后端裁决归档与后续批次路线 |
| [参考项目对标核查记录](reference-projects.md) | 9 个 `code-cli/` 同类项目的逐项源码核查证据与对抗性结论 |

### `improve-1/`（优化 2：`tool-results/` 受控只读免审批与结构化回执）

| 文档 | 内容 |
| :--- | :--- |
| [00-discussion.md](./improve-1/00-discussion.md) | 已确认决策、owner 共享边界与不做的事 |
| [01-problem-analysis-and-current-state.md](./improve-1/01-problem-analysis-and-current-state.md) | `trusted-roots`、`lease`、`scheduler`、双层 spill 与文档差距现状诊断 |
| [02-optimization-plan-and-change-scope.md](./improve-1/02-optimization-plan-and-change-scope.md) | 分阶段改造契约、安全红线、双层 `spillExempt` 与关键改动清单 |
| [03-reference-projects.md](./improve-1/03-reference-projects.md) | Claude Code / Kimi-Code / OpenCode / Codex / MiniMax Code 源码对标与取舍 |
| [04-test-and-acceptance.md](./improve-1/04-test-and-acceptance.md) | 安全反例、双层 spill、单测/集成与发布门禁 |
| `05-implementation-acceptance.md` | *预留：本轮实施完成后由验收模式写入* |

### `improve-2/`（优化 1：跨次压缩继承 `<read-files>` / `<modified-files>`）

| 文档 | 内容 |
| :--- | :--- |
| [00-discussion.md](./improve-2/00-discussion.md) | 已确认决策、50 条 / 8 KiB 上限、旧会话策略与 `/rewind files` 解耦边界 |
| [01-problem-analysis-and-current-state.md](./improve-2/01-problem-analysis-and-current-state.md) | `file-ops.ts`、`context-manager.ts`、`bash.ts` 与 `edit`/`write` 现状诊断 |
| [02-optimization-plan-and-change-scope.md](./improve-2/02-optimization-plan-and-change-scope.md) | typed `fileOps` 持久化、合并规则、候选快照一致性与关键改动清单 |
| [03-reference-projects.md](./improve-2/03-reference-projects.md) | Pi / Step-Code / Claude Code / Kimi-Code / ZCode / OpenCode 对标与取舍 |
| [04-test-and-acceptance.md](./improve-2/04-test-and-acceptance.md) | 多轮压缩确定性召回、脏数据过滤与发布门禁 |
| `05-implementation-acceptance.md` | *预留：本轮实施完成后由验收模式写入* |

### `improve-3/`（优化 3：`session-scratch` 白板防失忆、并行交接与活动态指针）

| 文档 | 内容 |
| :--- | :--- |
| [00-discussion.md](./improve-3/00-discussion.md) | 已确认决策、`handoffs/<executionId>/` 约定、有界 I/O 与活动态指针边界 |
| [01-problem-analysis-and-current-state.md](./improve-3/01-problem-analysis-and-current-state.md) | 双工作区、`listSessionFiles` 全树遍历风险、reminder 与提示词现状诊断 |
| [02-optimization-plan-and-change-scope.md](./improve-3/02-optimization-plan-and-change-scope.md) | 有界扫描、`scratch-manifest` & `active-work` provider、交接前缀与关键改动清单 |
| [03-reference-projects.md](./improve-3/03-reference-projects.md) | Claude Code / Codex / ZCode / OpenCode / Step-Code 对标与取舍 |
| [04-test-and-acceptance.md](./improve-3/04-test-and-acceptance.md) | 4 并行子代理 + 5 次压缩、万文件冷路径、浏览器及真实模型端到端验收门禁 |
| `05-implementation-acceptance.md` | *预留：本轮实施完成后由验收模式写入* |

---

## 4. 受影响模块级改进文档（双向链接）

| 模块 | 模块级改进目录 | 对应本议题轮次 |
| :--- | :--- | :--- |
| Sandbox（`packages/ohbaby-agent/src/sandbox/`） | [docs/sandbox/improve-3/](../../sandbox/improve-3/02-change-spec.md) | `improve-1` |
| Tool Scheduler（`packages/ohbaby-agent/src/core/tool-scheduler/`） | [docs/core/tool-scheduler/improve-4/](../../core/tool-scheduler/improve-4/02-change-spec.md) | `improve-1` |
| Session Storage（`packages/ohbaby-agent/src/services/session-storage.ts`） | [docs/services/session-storage/improve-1/](../../services/session-storage/improve-1/02-change-spec.md) | `improve-1`、`improve-3` |
| Context（`packages/ohbaby-agent/src/core/context/`） | [docs/core/context/improve-10/](../../core/context/improve-10/02-change-spec.md) | `improve-2`、`improve-3` |

---

## 5. 不在本批次实施内（明确界定）

- **核心新增 · 会话内回忆（`history_search` + `history_read`）**：已由 Codex GPT-6.2-Astra 完成 A1–A6 初审并归档于 `overview-direction-and-decisions.md`，后续需进一步调研，独立通过 `plan-module-design` + `plan-code-improvement` 立项设计（后端先行，Web/TUI 暂缓），不在 `improve-1` ~ `improve-3` 实施范围内。2026-12-08 已拆出为独立议题 [会话内历史回忆（`history` 工具）](../2026-12-08-in-session-history-recall/README.md)，以该议题的讨论结论为准。
- **`/rewind files`（文件撤销回滚）**：与 `<modified-files>` 压缩清单彻底解耦，后续独立开题。
- **通用 `bash` 命令路径解析**：误报漏报严重，已明确否决。
- **跨会话记忆与跨会话检索**：不在本议题内。
- **破坏前缀缓存的在线微压缩 / 事后 prune / 压缩后自动重读 Top-5 源码文件 / 后台第二模型 `SessionMemory`**：明确不做，严守前缀不可变纪律。

---

## 6. 相关议题

| 议题 | 关系 |
| :--- | :--- |
| [Goal 模式压缩后恢复](../2026-12-03-goal-mode-optimization/README.md) | 确立了基于 `latestCompactionId` 的每代压缩只发一次 `ReminderProvider` 范式（`services/reminder/goal.ts`），`improve-3` 直接复用 |
| [双工作区文件体系](../2026-11-27-dual-workspace-files/README.md) | 确立了 Workspace / `session-scratch` / `/tmp` 三空间分工，`improve-3` 在此基础上补跨压缩可见性与交接前缀 |
| [工具输出与协议加固](../2026-12-01-tool-output-and-protocol-hardening/README.md) | 确立了 64 KiB 安全网与落盘机制，并将 `tool-results/` 免审批留待本议题 `improve-1` 承接 |
| [压缩摘要质量优化](../2026-12-01-compact-summary-quality/README.md) | 确立了 6 节滚动摘要与摘要前言，`improve-2` 在此基础上补跨代文件轨迹 |
| [Agent Loop 加固](../2026-12-01-agent-loop-hardening/README.md) | 落地了 `<earlier_user_messages>` 用户原话轨迹 |
| [对话撤销](../2026-11-04-conversation-undo/README.md) | 实现了基于 `rewound_at` 的消息撤销 |
| [会话内历史回忆](../2026-12-08-in-session-history-recall/README.md) | 本议题「后续独立批次」拆出的独立议题 |
