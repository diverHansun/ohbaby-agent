# 会话内历史回忆（`history` 工具）

本议题于 2026-12-08 开启，代码基线为 `main@215f842c`。

长会话经过多次压缩后，agent 只剩下摘要、用户原话轨迹（`<earlier_user_messages>`）和读写文件清单，看不到自己早先做过什么：当时的具体决定、报错原文、派给子代理的任务。压缩摘要的前言（`packages/ohbaby-agent/src/core/context/compression-prompt.ts:55`）要求模型「细节冲突时以原始消息为准」，但压缩后模型拿不到原始消息。

本议题给主代理加一个只读的 `history` 工具，让它在需要时按需、分层地回看自己被压缩掉的工作轨迹。

本议题从 [长会话记忆增强与会话内回忆](../2026-12-05-session-memory-and-recall/README.md) 的「后续独立批次」拆出，单独立题。原议题 `overview-direction-and-decisions.md` §3 中的 A1–A6 初审方案（FTS5、`history_position` 序号表等）仅作参考，以本议题的讨论结论为准。

---

## 1. 范围

**本轮做**：

- 主代理专用的 `history` 工具，含 `search` 和 `read` 两个 action，只搜本会话主代理已被压缩出去的轨迹。
- 默认关闭的开关，以及开启后的开放条件和使用约束（只靠提示词，不做限流）。
- 开关的读写接口，供 Web 设置页的 Memory 一栏使用；开关从下一次新的对话请求开始生效，不用重启。

**本轮不做**：

- 跨会话检索（以后可能做，本轮只保证检索逻辑可替换）。
- Web / TUI 界面，包括 Memory 设置页。前端与后端分开实施，见 [会话回忆的前端显示](../2026-12-08-history-recall-display/README.md)。
- 子代理使用该工具，或主代理检索子代理会话内容。

---

## 2. 轮次地图

| 轮次 | 开启日期 | 触发方式 | 聚焦范围 | 状态 |
| :--- | :--- | :--- | :--- | :--- |
| [improve-1](./improve-1/00-discussion.md) | 2026-12-08 | 首轮 | 主代理 `history` 工具（search / read） | 已通过 Neon + Opus-5-5 High 联合预审并经用户拍板定稿，进入后端实施 |

---

## 3. 文档地图（`improve-1/`）

| 文档 | 内容 | 状态 |
| :--- | :--- | :--- |
| [00-discussion.md](./improve-1/00-discussion.md) | 已确认决定（C1–C28）与授权定稿的工程细节 | 已完成 |
| [01-problem-analysis-and-current-state.md](./improve-1/01-problem-analysis-and-current-state.md) | 现状诊断 | 已完成 |
| [02-optimization-plan-and-change-scope.md](./improve-1/02-optimization-plan-and-change-scope.md) | 方案、分阶段实施与接口 | 已完成 |
| [03-reference-projects.md](./improve-1/03-reference-projects.md) | opencode、deepseek-harness、Step-Code、kimi-code、Claude Code、Pi 的借鉴与取舍 | 已完成 |
| [04-test-and-acceptance.md](./improve-1/04-test-and-acceptance.md) | 测试场景与验收标准 | 已完成 |
| `05-implementation-acceptance.md` | 预留：实施完成后由验收模式写入 | — |

---

## 4. 实施契约

`02` 和 `04` 定稿并经用户审查后，由后续开发会话按 `02` 实施、按 `04` 自测。规划会话不写代码。

---

## 5. 相关议题

| 议题 | 关系 |
| :--- | :--- |
| [长会话记忆增强与会话内回忆](../2026-12-05-session-memory-and-recall/README.md) | 本议题的来源。其 `improve-1` 放开了本会话 `tool-results/` 的免审批只读，本议题回查大输出时直接复用 |
| [压缩摘要质量优化](../2026-12-01-compact-summary-quality/README.md) | 确立了 6 节滚动摘要与摘要前言，摘要前言要求「细节冲突时以原始消息为准」，本议题让模型能真正拿到原始消息；按 C25，本议题不改动摘要内容 |
| [Agent Loop 加固](../2026-12-01-agent-loop-hardening/README.md) | 落地了 `<earlier_user_messages>` 用户原话轨迹，本议题补的是 agent 自己的轨迹 |
| [会话回忆的前端显示](../2026-12-08-history-recall-display/README.md) | 本议题的前端部分，单独实施 |
