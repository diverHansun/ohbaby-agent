# Web / App 工具调用归组

本议题于 2026-12-25 开启，代码基线为 `main@b1222dbe`。

一轮对话里常有几十次工具调用，现在每次调用占一行，把模型中途说的话冲得很散。本议题把连续的工具调用和思考收成一行，展开后再看细节。App 与 Web 用同一套前端，改一处即可。

TUI 的工具状态标记是另一个议题：[TUI 工具状态标记](../2026-12-25-tui-tool-status-marker/README.md)。两者没有先后依赖。

---

## 1. 范围

**本轮做**：

- 消息流里连续的工具调用与思考归成一组，默认只显示一行汇总。
- 主会话、历史定位页、侧边对话和子代理会话都生效，它们共用 `ConversationStream`。
- 展开一组后，仍是一行一个工具，点开能看 Input / Output。
- 运行期间，消息流末尾始终有一行状态，说明现在在做什么（2026-12-26 补充）。

**本轮不做**：

- 不改后端、SDK 协议和数据库。
- 不改 TUI 的工具显示，也不在 TUI 做归组。
- 不改“共用时”这一层整轮折叠的规则。
- 不加“是否归组”的设置项。

---

## 2. 轮次地图

| 轮次 | 开启日期 | 触发方式 | 聚焦范围 | 状态 |
| :--- | :--- | :--- | :--- | :--- |
| [improve-1](./improve-1/00-discussion.md) | 2026-12-25 | 首轮 | 归组规则与显示、常驻状态行 | 已实施，已提交到 `feat/tool-activity-display`，待验收 |

---

## 3. 文档地图（`improve-1/`）

| 文档 | 内容 |
| :--- | :--- |
| [00-discussion.md](./improve-1/00-discussion.md) | 已确认的方向 |
| [01-problem-analysis-and-current-state.md](./improve-1/01-problem-analysis-and-current-state.md) | 现状、消息字段与数据 |
| [02-optimization-plan-and-change-scope.md](./improve-1/02-optimization-plan-and-change-scope.md) | 归组规则、显示和改动面 |
| [03-reference-projects.md](./improve-1/03-reference-projects.md) | 参考项目的做法与取舍 |
| [04-test-and-acceptance.md](./improve-1/04-test-and-acceptance.md) | 测试与验收 |
| `05-implementation-acceptance.md` | 预留，实施后由验收会话写入 |

---

## 4. 实施契约

用户审查通过后新建分支，由后续开发会话按 `02` 实施、按 `04` 自测。规划会话不写代码。
