# Web / App 流式输出不同步

本议题于 2026-12-26 开启，代码基线为 `feat/tool-activity-display@a1486176`。

模型思考较长时，后台已经输出了很多内容，页面却停在旧内容上，刷新后才能看到。本议题定位原因，并让页面跟上输出。

---

## 1. 范围

**本轮做**：

- 合并流式文字的界面更新。Web、App 和 TUI 共用这部分代码，一起生效。
- 页面处理积压消息时，让浏览器有机会绘制。
- 修正密集更新时自动滚动被反复推迟的问题。

**本轮不做**：

- 不改后端推送和 SDK 协议。
- 不做消息列表虚拟化。修复后同样场景的主线程约 80% 时间空闲，暂不需要。

---

## 2. 轮次地图

| 轮次 | 开启日期 | 触发方式 | 聚焦范围 | 状态 |
| :--- | :--- | :--- | :--- | :--- |
| [improve-1](./improve-1/01-problem-analysis-and-current-state.md) | 2026-12-26 | 首轮 | 流式更新合并 | 已实施并提交，待验收 |

---

## 3. 文档地图（`improve-1/`）

| 文档 | 内容 |
| :--- | :--- |
| [01-problem-analysis-and-current-state.md](./improve-1/01-problem-analysis-and-current-state.md) | 复现方法、数据和根因 |
| [02-optimization-plan-and-change-scope.md](./improve-1/02-optimization-plan-and-change-scope.md) | 方案与改动面 |
| [04-test-and-acceptance.md](./improve-1/04-test-and-acceptance.md) | 前后对比与验收项 |
| `05-implementation-acceptance.md` | 预留，由验收会话写入 |

没有单独的讨论记录（00）。参考对象是 TUI 已有的合并器，写在 02 中，因此跳过 03。

相关议题：[TUI 会话滚动](../2026-12-26-tui-transcript-scroll/README.md)。
