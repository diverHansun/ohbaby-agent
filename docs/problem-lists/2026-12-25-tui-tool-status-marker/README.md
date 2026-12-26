# TUI 工具状态标记

本议题于 2026-12-25 开启，代码基线为 `main@b1222dbe`。

TUI 里正在执行的工具会各自转一个 spinner，同时底部短句也在扫光；工具结束后却没有任何标记，执行时耗时还可能飘到标题右侧很远的地方。本议题把工具行改成静态标记，用符号和颜色表示状态，并让耗时紧跟标题。

Web / App 的工具归组是另一个议题：[Web / App 工具调用归组](../2026-12-25-web-tool-call-grouping/README.md)。两者没有先后依赖。

---

## 1. 范围

**本轮做**：

- 主会话中工具行的状态标记、耗时位置和耗时显示条件。
- 侧边对话的工具行加上同样的标记；它现在不显示耗时，本轮也不加。
- 清理不再使用的 spinner 组件与主题字段。

**本轮不做**：

- 不做工具归组。
- 不改底部短句的扫光、文案和计时。
- 不改工具输出的截断规则和 Ctrl+O 展开。
- 不改子代理浏览器，它用文字写明状态，是查看原始记录的地方。
- 不改后端与 SDK。

---

## 2. 轮次地图

| 轮次 | 开启日期 | 触发方式 | 聚焦范围 | 状态 |
| :--- | :--- | :--- | :--- | :--- |
| [improve-1](./improve-1/00-discussion.md) | 2026-12-25 | 首轮 | 静态标记与耗时 | 已实施，已提交到 `feat/tool-activity-display`，待验收 |

---

## 3. 文档地图（`improve-1/`）

| 文档 | 内容 |
| :--- | :--- |
| [00-discussion.md](./improve-1/00-discussion.md) | 已确认的方向 |
| [01-problem-analysis-and-current-state.md](./improve-1/01-problem-analysis-and-current-state.md) | 现状与问题 |
| [02-optimization-plan-and-change-scope.md](./improve-1/02-optimization-plan-and-change-scope.md) | 方案与改动面 |
| [03-reference-projects.md](./improve-1/03-reference-projects.md) | 7 个参考项目的对比 |
| [04-test-and-acceptance.md](./improve-1/04-test-and-acceptance.md) | 测试与验收 |
| `05-implementation-acceptance.md` | 预留，实施后由验收会话写入 |

---

## 4. 实施契约

用户审查通过后新建分支，由后续开发会话按 `02` 实施、按 `04` 自测。规划会话不写代码。
