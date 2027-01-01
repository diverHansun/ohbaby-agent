# 会话内可交互解释图（visual）

本议题于 2026-12-31 开启，代码基线为 `main@d18ae84c`。

用户要求画图解释时，模型在回答里写一个 `visual` 代码块，内容是一小段 HTML，可以使用 SVG、Canvas 和 Three.js。Web 在回答完成后把它放进隔离的 iframe 运行，用户可以直接拖动和操作。

---

## 1. 范围

**本轮做**：

- Web 会话里运行 `visual` 代码块，支持 SVG、Canvas 2D 和 Three.js。
- Visual 和 Mermaid 的复制、切换按钮都悬浮在右上角。桌面端把鼠标移到按钮所在区域才显示。
- 在主代理的提示词里说明什么时候用 `visual`，什么时候用 Mermaid、公式或文件。
- TUI 和会话导出遇到 `visual` 时有合适的显示方式。

**本轮不做**：

- Files 面板的 HTML/SVG 预览。
- 用文件承载会话内的图、保存作品版本、把图里的操作状态传回模型。
- 改动 Mermaid 的绘图逻辑、公式和图片的现有渲染。

---

## 2. 轮次地图

| 轮次 | 开启日期 | 触发事件 | 状态 |
|---|---|---|---|
| improve-1 | 2026-12-31 | 首轮 | 规划已定稿（2026-12-31），尚未实施 |

---

## 3. 文档地图

| 文档 | 内容 | 状态 |
|---|---|---|
| [00-discussion.md](improve-1/00-discussion.md) | 已确认的决策、提示词和实测事实 | 完成 |
| [01-problem-analysis-and-current-state.md](improve-1/01-problem-analysis-and-current-state.md) | 现状与代码锚点 | 完成 |
| [02-optimization-plan-and-change-scope.md](improve-1/02-optimization-plan-and-change-scope.md) | 对现有代码的改动，实施契约 | 完成 |
| [03-reference-projects.md](improve-1/03-reference-projects.md) | Codex、ZCode、pi 等项目的做法 | 完成 |
| [04-test-and-acceptance.md](improve-1/04-test-and-acceptance.md) | 测试与验收标准 | 完成 |
| 05-implementation-acceptance.md | 实施后由验收模式写入 | 预留 |

隔离运行图的部分是新模块，设计文档在 [`docs/ohbaby-web/inline-visual/`](../../ohbaby-web/inline-visual/goals-duty.md)，和 Mermaid、公式的文档并列。本目录只写它怎样接入现有代码，不重复模块内部的设计。

实施时按 02 的阶段改代码，按 04 验收；模块细节以设计文档为准。

---

## 讨论过的问题

| 编号 | 问题 | 建议或结论 |
|---|---|---|
| Q1 | 回答还在输出时，`visual` 显示什么 | **已确认**，见 [00 第 2 节](improve-1/00-discussion.md#生成过程中的显示q1) |
| Q2 | 图画不出来时怎么办 | **已确认**，见 [00 第 2 节](improve-1/00-discussion.md#出错时的显示q2) |
| Q3 | 图的高度和 3D 数量怎么限制 | **已确认**，见 [00 第 2 节](improve-1/00-discussion.md#高度和-3d-数量q3) |
| Q4 | 在 TUI 里显示什么 | **已确认**，见 [00 第 2 节](improve-1/00-discussion.md#tui-里的显示q4) |
| Q5 | 导出的 HTML 里显示什么 | 源码折叠成一行，不运行图。按建议写入，随整套文档一起定稿，见 [00 第 2 节](improve-1/00-discussion.md#导出的-html-里的显示q5) |
| Q6 | 提示词怎么写 | **已确认**，见 [00 第 2 节](improve-1/00-discussion.md#提示词q6) |
