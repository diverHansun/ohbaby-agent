# 讨论记录与已确认要点

> 2026-12-26 与用户讨论。K5 改过两次，下面是最后的结论。

---

## 1. 背景与动机

用户在一个有三个后台任务的会话里看到，每个任务结束后，对话里都多出一行 `Background task update · Total Xs`。用户认为这行没有必要显示在 Web 端，而且把消息割裂开了。`Subagent update` 是同样的问题。

## 2. 已确认

| 编号 | 结论 |
| :--- | :--- |
| K1 | `Background task update` 和 `Subagent update` 一起处理，用同一套规则 |
| K2 | 在 `feat/tool-activity-display` 的现有基础上改，实施用从它切出的 worktree 分支 `fix/web-wake-turn-labels` |
| K3 | 先写文档汇总问题，再讨论方案和实施 |
| K4 | 唤醒轮不再显示来源标签，成功和失败都一样。标签会割裂会话布局，用户也不需要知道这一轮是被什么叫醒的 |
| K5 | `Total` 和每轮的折叠先不改，保持现状 |
| K6 | 失败或中断的唤醒轮保留完整提示 |
| K7 | 没写出消息就失败的唤醒轮，提示会沉到对话底部，这个问题一起修 |
| K8 | TUI 本轮不改，但要分析它的问题，见 [01 §1.7](./01-problem-analysis-and-current-state.md#17-tui-的同类问题) |

K5 改过两次。先定的是整串收成一个 `Total`，对照参考项目后改成每轮收起行写“做了什么”、`Total` 只在最后出现一次。第二种做法写成代码后，用户在页面上看过，认为不如现状：唤醒轮大多只有思考，收起行几乎都是“Thought”，点开后下一行还是“Thought”。那次的分支没有提交，已经删除。

## 3. 暂不处理

以后如果再改 `Total`，从这几条接着讨论：

- 每轮都有一行 `Total`，两段回复之间仍有 86 px 左右的间距，见 [01 §1.2](./01-problem-analysis-and-current-state.md)。去掉标签不会改变间距。
- 两轮之间至少要留 46 px，因为悬停时复制按钮显示在这块位置。
- 收起行不能只写“思考过程”，否则和展开后的第一行重复。

## 4. 与既有决定的关系

| 既有决定 | 关系 |
| :--- | :--- |
| [后台任务 README](../../../ohbaby-web/background-tasks/README.md) 的 D6：主会话不显示任务结束通知，用户不需要被告知结束 | 一致。现在的标签反而违背了它 |
| [后台任务 04 §2.5](../../../ohbaby-web/background-tasks/04-interaction-and-states.md)：唤醒轮沿用 `Background task update` 小标签 | 被 K4 取代，原文已在实施分支更新 |
| [轮次投影 02 §2.2](../../2026-11-06-turn-projection/improve-1/02-optimization-plan-and-change-scope.md)：子代理触发的轮次带标签 | Web 部分被 K4 取代。按 run 划分轮次的规则不变 |
| [Web 布局与样式](../../../ohbaby-web/redesign-2026-10/03-ui-layout-and-style.md)：子代理叫醒的轮次前面加 `Subagent update · ` | 被 K4 取代，原文已在实施分支更新 |
