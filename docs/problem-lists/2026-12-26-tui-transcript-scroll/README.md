# TUI 会话滚动

本议题于 2026-12-26 开启，代码基线为 `feat/tool-activity-display@a1486176`。

在 TUI 里翻看之前的内容时，有时卡顿，而且翻不到更早的消息。本议题解决这两个问题。

---

## 1. 范围

**本轮做**：

- 滚到顶部附近时，自动加载更早的消息，并保持阅读位置。
- 输入框为空时，PageUp / PageDown 直接翻页。
- 降低滚动和流式输出时的重绘开销。

**本轮不做**：

- 不改滚轮一格两行的步长。
- 不增加滚动条、提示文字或新的快捷键。
- 不改非全屏输出。

---

## 2. 轮次地图

| 轮次 | 开启日期 | 触发方式 | 聚焦范围 | 状态 |
| :--- | :--- | :--- | :--- | :--- |
| [improve-1](./improve-1/01-problem-analysis-and-current-state.md) | 2026-12-26 | 首轮 | 翻看历史、滚动性能 | 已实施并提交，待验收 |
| [improve-2](./improve-2/README.md) | 2026-12-26 | 下滚回弹 | 保留轮次之间的阅读位置，合并同批滚轮事件的定位 | 待实机验收 |

---

## 3. 文档地图（`improve-1/`）

| 文档 | 内容 |
| :--- | :--- |
| [01-problem-analysis-and-current-state.md](./improve-1/01-problem-analysis-and-current-state.md) | 实测数据和根因 |
| [02-optimization-plan-and-change-scope.md](./improve-1/02-optimization-plan-and-change-scope.md) | 方案、参考项目与改动面 |
| [04-test-and-acceptance.md](./improve-1/04-test-and-acceptance.md) | 前后对比与验收项 |
| `05-implementation-acceptance.md` | 预留，由验收会话写入 |

没有单独的讨论记录（00）。参考项目只涉及翻页按键，写在 02 中，因此跳过 03。

相关议题：[Web / App 流式输出不同步](../2026-12-26-web-stream-lag/README.md)。
