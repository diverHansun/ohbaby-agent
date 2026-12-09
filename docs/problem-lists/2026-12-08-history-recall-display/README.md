# 会话回忆的前端显示（Web / TUI）

本议题于 2026-12-08 开启，代码基线为 `main@215f842c`。

后端议题 [会话内历史回忆（`history` 工具）](../2026-12-08-in-session-history-recall/README.md) 给主代理加了一个只读工具 `history`。本议题只管这个工具在 Web 和 TUI 里怎么显示：不出工具卡片，只显示一行轻量的淡色文字，例如 `Recalling 2 session memories`。

前端与后端分开实施。recall 行的显示不依赖后端先落地：前端只按工具名识别 `history`，两边可以并行实施。Memory 设置页要等后端议题 Stage 3 的开关接口（`GET/PUT /v1/settings/history`）落地后才能联调；后端 Stage 3 会先在 Web 的 `DOMAIN_KINDS` 里加 `history: []` 保证编译通过，本议题再改成 `["history"]`。

---

## 1. 范围

**本轮做**：

- Web 和 TUI 中，`history` 的调用始终像 `todo` 一样在消息流里隐藏，不再显示成工具卡片或工具行。
- 运行中，把回查提示放进现有的活动状态槽：Web 替换 `Thinking` 显示 `Recalling x session memories`（配专属 `recalling` 点状动效与扫光，加约 300 ms 防闪保持，零高度跳动）；TUI 直接把底部 `WorkingSpinner` 文字切换成 `Recalling x session memories`。调用结束后自动切回 `Thinking` 或消失，不留静态行。
- Web 设置页在 Models 正下方新增 Memory 一栏，放「会话内记忆回顾」的开关（F10–F11）。

**本轮不做**：

- 让用户点开查看回查的参数和结果。
- 让用户自己搜索历史的界面（已有的全局会话搜索不受影响）。
- 全局记忆回顾的显示。文案已经预留成 `Recalling x global memories`，等那个功能出现时再做。

---

## 2. 轮次地图

| 轮次 | 开启日期 | 触发方式 | 聚焦范围 | 状态 |
| :--- | :--- | :--- | :--- | :--- |
| [improve-1](./improve-1/00-discussion.md) | 2026-12-08 | 首轮 | `history` 调用的活动状态槽显示与 Memory 设置页 | 已由 Opus-5-5 High 实施并自测，见 [05](./improve-1/05-implementation-acceptance.md) |

---

## 3. 文档地图（`improve-1/`）

| 文档 | 内容 |
| :--- | :--- |
| [00-discussion.md](./improve-1/00-discussion.md) | 已确认的方向 |
| [01-problem-analysis-and-current-state.md](./improve-1/01-problem-analysis-and-current-state.md) | Web 和 TUI 的工具显示现状 |
| [02-optimization-plan-and-change-scope.md](./improve-1/02-optimization-plan-and-change-scope.md) | 方案与改动面 |
| [03-reference-projects.md](./improve-1/03-reference-projects.md) | 参考项目的显示方式 |
| [04-test-and-acceptance.md](./improve-1/04-test-and-acceptance.md) | 测试与验收 |
| [05-implementation-acceptance.md](./improve-1/05-implementation-acceptance.md) | 实施验收：测试结果与浏览器走查截图 |

---

## 4. 实施契约

用户审查通过后，由后续开发会话按 `02` 实施、按 `04` 自测。规划会话不写代码。
