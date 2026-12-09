# 3. 参考项目借鉴

> 2026-12-08 由子代理阅读 `/Users/hansun025/Projects/code-cli/` 下各项目的前端代码整理而成。行号为当时的快照。

---

## 3.1 各家怎么显示「内部类」工具

| 项目 | 历史或记忆回查 | todo / 计划 | 显示方式由谁决定 |
| :--- | :--- | :--- | :--- |
| Claude Code | 折成「动词 + 计数」的一行，如 `Recalling 2 memories`（`src/components/messages/CollapsedReadSearchContent.tsx:442`） | 隐藏 | 工具自带的渲染函数，以及前端按路径判断 |
| opencode | 通用的一行工具调用，运行中扫光 | Web 端隐藏 | 前端按工具名 |
| deepseek-harness | 普通工具行，标题为 `Search sessions` | 卡片 | 前端注册表 |
| codex | 记忆工具不发界面事件，用户完全看不到 | `Updated Plan` 卡片 | 后端不发事件 |
| ZCode | 专用会话卡片，运行中显示「读取中」 | 卡片 | 前端 |
| minimax | 走兜底的一行 | 隐藏 | 前端定义表 |

---

## 3.2 取舍

| 做法 | 取舍 |
| :--- | :--- |
| Claude Code 的「动词 + 计数」一行 | **采纳**，文案按用户要求改为 `session memories`（F2） |
| 前端按工具名决定显示方式，后端不加标记 | **采纳**（F8） |
| codex 完全不显示 | **不采纳**：用户看不到 agent 查过历史，agent 突然提到早先的细节时会让人困惑 |
| opencode、deepseek-harness 的普通工具行 | **不采纳**：用户明确不要显示调用细节（F1） |
