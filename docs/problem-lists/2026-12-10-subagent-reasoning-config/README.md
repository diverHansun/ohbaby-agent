# 子代理思考配置

本议题于 2026-12-10 开启，代码基线为 `main@f4de7c02`（v0.1.23）。

子代理可以单独选模型。用户希望子代理也能单独设置思考开关和强度，交互方式与主模型一致：能关闭的模型有开关，开启后才显示强度。

本议题依赖 [思考开关与强度分离](../2026-12-10-reasoning-toggle/README.md)：那边先把主模型的开关和强度分开，这边再把同样的模式用到子代理上。相关议题：[上下文窗口识别](../2026-12-10-context-window-detection/README.md)。

---

## 1. 范围

**本轮做**：

- Web 设置页子代理那一行改成三个控件：模型、思考开关、强度。显示规则与主模型设置页一致。
- 没单独设置时跟随所选模型；选「Follow chat」时不显示开关和强度。

**本轮不做**：

- TUI 的子代理设置。
- 后端新逻辑：现有的保存与生效路径已经够用。
- 按子代理角色分别配置（沿用 [2026-11-20 子代理模型](../2026-11-20-subagent-model/README.md) 的「一个全局设置」）。

---

## 2. 轮次地图

| 轮次 | 开启日期 | 触发方式 | 聚焦范围 | 状态 |
| :--- | :--- | :--- | :--- | :--- |
| [improve-1](./improve-1/00-discussion.md) | 2026-12-10 | 首轮 | 子代理的思考开关与强度 | 规划完成，待用户审查 |

---

## 3. 文档地图（`improve-1/`）

| 文档 | 内容 | 状态 |
| :--- | :--- | :--- |
| [00-discussion.md](./improve-1/00-discussion.md) | 现状与已确认的方向 | 已完成 |
| [01-problem-analysis-and-current-state.md](./improve-1/01-problem-analysis-and-current-state.md) | 现状与问题分析 | 已完成 |
| [02-optimization-plan-and-change-scope.md](./improve-1/02-optimization-plan-and-change-scope.md) | 方案与改动面 | 已完成 |
| 03-reference-projects.md | 跳过：参考项目的做法已在[思考开关议题 03](../2026-12-10-reasoning-toggle/improve-1/03-reference-projects.md) 和 [2026-11-20 子代理模型 03](../2026-11-20-subagent-model/improve-1/03-reference-projects.md) 中整理，本议题没有新的外部参考 | 跳过 |
| [04-test-and-acceptance.md](./improve-1/04-test-and-acceptance.md) | 测试与验收 | 已完成 |
| 05-implementation-acceptance.md | 实施验收，实施完成后由验收模式写入 | 预留 |

---

## 4. 实施契约

用户审查通过后，由后续开发会话按 `02` 实施、按 `04` 自测。规划会话不写代码。
