# TUI 工具归组与留白

本议题于 2026-12-26 开启，代码基线为 `feat/tool-activity-display@86fa9e00`。

一轮对话里常有几十次工具调用。TUI 现在每次读取、搜索都单独占一行，每一步后面还空一行，底部计时又在“这一步”和“整轮”之间来回跳。本议题统一计时、去掉工具之间的空行，并把连续的查看类工具收成一行。

相关议题：[TUI 工具状态标记](../2026-12-25-tui-tool-status-marker/README.md)、[Web / App 工具调用归组](../2026-12-25-web-tool-call-grouping/README.md)。

---

## 1. 范围

**本轮做**：

- 底部计时统一为整轮用时。
- 连续的工具之间不空行。
- 连续的查看类工具归为一组，Ctrl+O 展开。

**本轮不做**：

- 不归组命令、修改、子代理等工具。
- 不改底部短句的文案和扫光。
- 不改侧边对话和子代理浏览器的工具显示。
- 不改后端、SDK 和会话数据。

---

## 2. 轮次地图

| 轮次 | 开启日期 | 触发方式 | 聚焦范围 | 状态 |
| :--- | :--- | :--- | :--- | :--- |
| [improve-1](./improve-1/00-discussion.md) | 2026-12-26 | 首轮 | 计时、空行、归组 | 已实施，未提交，待验收 |

---

## 3. 文档地图（`improve-1/`）

| 文档 | 内容 |
| :--- | :--- |
| [00-discussion.md](./improve-1/00-discussion.md) | 已确认的方向 |
| [01-problem-analysis-and-current-state.md](./improve-1/01-problem-analysis-and-current-state.md) | 现状与问题 |
| [02-optimization-plan-and-change-scope.md](./improve-1/02-optimization-plan-and-change-scope.md) | 方案与改动面 |
| [03-reference-projects.md](./improve-1/03-reference-projects.md) | 参考项目的做法 |
| [04-test-and-acceptance.md](./improve-1/04-test-and-acceptance.md) | 测试与验收 |
| `05-implementation-acceptance.md` | 预留，由验收会话写入 |
