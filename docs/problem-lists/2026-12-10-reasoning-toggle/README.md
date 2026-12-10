# 思考开关与强度分离

本议题于 2026-12-10 开启，代码基线为 `main@f4de7c02`（v0.1.23）。

起因是在 Windows 机器 hansun-desktop 上，ohbaby 通过 Magpie 网关使用 Basalt 本地推理（Qwen4-35B-A3B）。Magpie 的模型目录声明了 `none`、`low`、`high`、`xhigh` 四个档位，但 ohbaby 只识别出 `low`、`high`、`xhigh`，界面上没有关闭思考的选项。讨论中用户进一步决定：「关闭思考」和「思考强度」在交互上彻底分开，开关放在模型设置里，输入框只管强度。

相关议题：[上下文窗口识别](../2026-12-10-context-window-detection/README.md)、[子代理思考配置](../2026-12-10-subagent-reasoning-config/README.md)（同一次排查中提出，分开规划）。

---

## 1. 范围

**本轮做**：

- 模型设置页新增「思考」开关。关闭时不显示强度；开启时显示该模型支持的各个档位。
- 输入框（Web 的模型菜单、TUI 的 `/effort`）不放开关。思考关闭时不显示强度；开启时照常显示并可调整。
- 补上关闭能力的识别，让目录里声明了 `none` 的路由能显示开关。

**本轮不做**：

- 针对 Basalt 或任何单一后端的档位适配。
- Magpie 侧的问题，到时候给 Magpie 提 issue。
- 子代理单独选思考开关与强度：设置页子代理那一行本轮保持现状，另开议题。

---

## 2. 轮次地图

| 轮次 | 开启日期 | 触发方式 | 聚焦范围 | 状态 |
| :--- | :--- | :--- | :--- | :--- |
| [improve-1](./improve-1/00-discussion.md) | 2026-12-10 | 首轮 | 思考开关进设置页，输入框只显示强度 | 规划完成，待用户审查 |

---

## 3. 文档地图（`improve-1/`）

| 文档 | 内容 | 状态 |
| :--- | :--- | :--- |
| [00-discussion.md](./improve-1/00-discussion.md) | 已确认的方向 | 已完成 |
| [01-problem-analysis-and-current-state.md](./improve-1/01-problem-analysis-and-current-state.md) | 现状与问题分析 | 已完成 |
| [02-optimization-plan-and-change-scope.md](./improve-1/02-optimization-plan-and-change-scope.md) | 方案与改动面（三个 Stage：后端与 SDK、Web、TUI） | 已完成 |
| [03-reference-projects.md](./improve-1/03-reference-projects.md) | 参考项目的思考开关设计 | 已完成 |
| [04-test-and-acceptance.md](./improve-1/04-test-and-acceptance.md) | 测试与验收 | 已完成 |
| 05-implementation-acceptance.md | 实施验收，实施完成后由验收模式写入 | 预留 |

---

## 4. 实施契约

用户审查通过后，由后续开发会话按 `02` 实施、按 `04` 自测。规划会话不写代码。
