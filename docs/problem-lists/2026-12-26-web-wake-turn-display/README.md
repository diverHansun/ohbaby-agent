# Web 唤醒轮的显示

本议题于 2026-12-26 开启，代码基线为 `feat/tool-activity-display@a1486176`。

后台任务或子代理结束后，如果主代理空闲，后端会新开一轮把它叫醒，本议题把这样的一轮叫作“唤醒轮”。Web 现在给每个唤醒轮加上 `Background task update` 或 `Subagent update` 标签、耗时、分割线和大段间距，把本来连着的回复切成了几段。本议题要让这些回复读起来像主代理接着往下说，`Total` 和折叠这一轮先不改。

---

## 1. 范围

**本轮做**：

- 后台任务和子代理两种唤醒轮在 Web 对话流里的来源标签。
- 没写出消息就失败的唤醒轮，提示放回它发生的位置。
- 分析 TUI 的同类问题，只记录，不改代码。
- 所有使用 `ConversationStream` 的地方一起生效。App 与 Web 用同一套前端，改一处即可。

**本轮不做**：

- 不改后端唤醒、SDK 协议和数据库。“一轮就是一次 run”的划分不变。
- 没有唤醒轮的普通提问和 goal 续跑，显示不变。
- 不改 `Total`、每轮的折叠和间距，原因见 [00 §2](./improve-1/00-discussion.md#2-已确认)。
- 不改 TUI 代码。

---

## 2. 轮次地图

| 轮次 | 开启日期 | 触发方式 | 聚焦范围 | 状态 |
| :--- | :--- | :--- | :--- | :--- |
| [improve-1](./improve-1/00-discussion.md) | 2026-12-26 | 首轮 | 唤醒轮的来源标签、失败提示的位置 | 已实施，用户已确认效果 |

---

## 3. 文档地图（`improve-1/`）

| 文档 | 内容 | 状态 |
| :--- | :--- | :--- |
| [00-discussion.md](./improve-1/00-discussion.md) | 已确认的结论和暂不处理的问题 | 已写 |
| [01-problem-analysis-and-current-state.md](./improve-1/01-problem-analysis-and-current-state.md) | 问题汇总、实测数据、代码位置，以及 TUI 的分析 | 已写 |
| `02-optimization-plan-and-change-scope.md` | 显示规则和改动面 | 未写，改动小，结论见 00 |
| `03-reference-projects.md` | 参考项目的做法与取舍 | 同上 |
| `04-test-and-acceptance.md` | 测试与验收 | 同上 |
| `05-implementation-acceptance.md` | 预留，实施后由验收会话写入 | — |

---

## 4. 实施约定

在 `.worktrees/web-wake-labels`（分支 `fix/web-wake-turn-labels`）里改，这个分支从 `feat/tool-activity-display` 切出，完成后合并回去。工具归组和常驻状态行在 `feat/tool-activity-display` 上，三者改的是同一块对话流代码。
