# 聊天文件链接与 Markdown 本地图片

本议题于 2026-11-29 开启。它要把主会话和 Sidechat 回复里的文件引用接到右侧 `Files` 面板：点一下就能在 Files 里打开对应文件。同时补上 Files 预览 Markdown 文档时的本地图片显示。后来追加了图片需求：对话里直接显示本地和网络图片，提示词告诉模型可以插图，TUI 显示图片地址。

> **文档性质**：本目录是规划期交付物，用来指导后续开发与验收，本会话不写代码。

## 范围

| 范围内 | 范围外 |
|---|---|
| Web 前端：聊天回复里的文件链接、Files 预览里的 Markdown 本地图片、聊天回复里的图片 | TUI 里的链接可点、TUI 渲染图片本身 |
| agent 提示词：规定 agent 怎么写文件引用、怎么插图 | Files 打开任意文件夹（议题 B，单独规划） |
| 现有两个根目录：`Workspace` 和 Session `scratch/` | 新增浏览根、修改 `FileRoot` 协议 |
| improve-2：两个根之外的单个文件只读预览、根外图片显示（只在 daemon 绑定本机地址时） | 根外目录、文件树里的根外条目 |
| TUI：图片写法显示为文字和地址 | Files 预览和命令结果弹窗自动加载远程图 |

## 轮次地图

| 轮次 | 开启日期 | 触发事件 | 状态 |
|---|---|---|---|
| [improve-1](improve-1/00-discussion.md) | 2026-11-29 | 首轮 | Stage 1–4 已实现，验收通过（分支 `codex/dual-workspace-files`），见 [05](improve-1/05-implementation-acceptance.md) |
| [improve-2](improve-2/00-discussion.md) | 2026-11-30 | 复发返修：工作区外的文件在 Files 里看不了 | 已实现，自动化测试和 macOS 内置浏览器主要场景已验证，Windows 实机待验收，见 [05](improve-2/05-implementation-acceptance.md)。修改了 improve-1 的 A5 第 4 条、A7 第 1 条 |

## improve-1 文档地图

| 文档 | 内容 | 状态 |
|---|---|---|
| [00-discussion.md](improve-1/00-discussion.md) | 讨论记录与已确认决策 | 已定稿 |
| [01-problem-analysis-and-current-state.md](improve-1/01-problem-analysis-and-current-state.md) | 现状分析与代码锚点 | 已写 |
| [02-optimization-plan-and-change-scope.md](improve-1/02-optimization-plan-and-change-scope.md) | 方案、改动面、风险与回滚（实施契约） | 已写 |
| [03-reference-projects.md](improve-1/03-reference-projects.md) | Codex、Claude Code 桌面版、OpenCode、DSH、Kimi Code、ZCode 的做法对比 | 已写 |
| [04-test-and-acceptance.md](improve-1/04-test-and-acceptance.md) | 测试场景与验收标准 | 已写 |
| [05-implementation-acceptance.md](improve-1/05-implementation-acceptance.md) | 实施与验收结果 | 已写 |

## improve-2 文档地图

| 文档 | 内容 | 状态 |
|---|---|---|
| [00-discussion.md](improve-2/00-discussion.md) | 根外文件预览的讨论记录与已确认决策 | 已定稿 |
| [01-problem-analysis-and-current-state.md](improve-2/01-problem-analysis-and-current-state.md) | 现状与代码锚点 | 已写 |
| [02-optimization-plan-and-change-scope.md](improve-2/02-optimization-plan-and-change-scope.md) | 方案、改动面、风险与回滚（实施契约） | 已写 |
| [03-reference-projects.md](improve-2/03-reference-projects.md) | 七个参考项目对根外文件的处理 | 已写 |
| [04-test-and-acceptance.md](improve-2/04-test-and-acceptance.md) | 测试场景与验收标准 | 已写 |
| [05-implementation-acceptance.md](improve-2/05-implementation-acceptance.md) | 实施与验收结果 | 已写，含浏览器走查记录 |

## 实施契约

实施在新会话中进行：按 02 分 Stage 改代码，按 04 自测。实施完成后，再用验收模式对照 02、04 写 05。

## 相关议题

- [双工作区文件系统与 Files 面板（2026-11-27）](../2026-11-27-dual-workspace-files/README.md)：本议题的前置。它建好了 Files 面板，留好了 `openFile(ref)` 入口，并在上一轮明确禁用了 Markdown 预览里的图片。
- 议题 B（Files 打开任意文件夹）：从本议题拆出，尚未建目录。
