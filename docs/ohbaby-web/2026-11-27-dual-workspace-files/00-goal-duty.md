# 00-goal-duty（目标与职责）

> 关联总纲：[00-discussion.md](../../problem-lists/2026-11-27-dual-workspace-files/improve-1/00-discussion.md)

## 1. 产品目标

让用户在聊天过程中，不必跳出 `ohbaby-web`，就能像使用 Codex App 或 Claude Desktop App 一样，在右侧栏清爽地查看项目代码（`Workspace`）与当前会话的试验产物（`Session` 下的 `scratch/`），实时看到 agent 和外部编辑器的文件变化，并一键用外部编辑器打开或将文件引用进聊天输入框。

## 2. 核心用户任务

1. **在双工作区之间快速切换浏览**：有工作区时一键切换查看正式项目树与会话 `scratch/` 树；无工作区时只看本会话文件树，不被无关概念干扰。
2. **边聊边对照预览文件**：在右侧 `Files` Tab 内左看文件原版（Markdown 渲染、代码/文本、图片）、右选文件树；需要同时看两个文件时直接点 `+` 再开一个 `Files` Tab。
3. **无感感知本地文件更新**：agent 写完代码或用户在 VS Code / Cursor 里保存后，文件树与预览内容自动刷新，无需手动点刷新。
4. **低风险查看类快捷操作**：右键一键复制路径/内容、下载、在已安装的 VS Code / Cursor 中打开或在 Finder / Explorer 中定位，以及（Stage 4）把文件一键引用进聊天输入框。

## 3. 前端职责（Duties）

1. **双栏自适应布局与多 Tab 状态**：在 `SidePanel` 的 `files` Tab 内实现“左预览 + 右文件树”结构、`ResizeObserver` 实测窄栏降级及每 Tab 独立的 `{ root?, workspaceDirectory?, preview?, expandedByRoot?, treeOpen?, narrowView? }` 状态（切 Tab 或收起侧栏不丢状态）。
2. **懒加载文件树与安全预览呈现**：按需展开加载子目录（默认隐藏 `.git`/`.DS_Store`），提供目录优先排序、一键折叠全部文件夹、Markdown（拦截相对链接、禁远程/相对图片）/代码纯文本（本期不引第三方高亮库）/魔数栅格图（SVG 走文本）/不可预览兜底态呈现。
3. **实时订阅编排与无闪烁更新**：在 `AppController` 维护共享目录缓存与 `FileWatchCoordinator`，仅监听当前侧栏打开且激活的那个 `Files` Tab，消费 SSE `files.changed`、既有 `run.updated`、终端创建与窗口聚焦事件自动刷新，文本与图片均零闪烁。
4. **一级分组右键菜单与外部打开适配**：对齐 `Menu.tsx` 渲染带分割线的一级查看类菜单（`Copy` 三项、`Open in VS Code / Cursor`、`Show in Finder / Explorer`）及认证 `fetch` 下载（200 MiB 上限），并补齐 `Shift+F10` 与行悬停 `⋯` 入口。
5. **非破坏性上下文引用（Stage 4）**：通过 `AppController.attachToComposer()` 将无歧义引用（`Workspace` 相对路径、`Session` 绝对路径、含空格用反引号包裹）插入聊天输入框且不覆盖已有草稿或 `/skill` 徽章。
6. **预留全局打开入口**：暴露统一 `openFile(ref: FileRef)` 动作，为后续 `Cmd+K` 文件搜索与对话路径点击直接打开预览留好接口。

## 4. 非职责（Non-Duties）

1. **不做文件编辑、重命名、删除或新建**：本面板严格只读，不提供任何写盘控件。
2. **不内嵌重复的文件搜索框**：搜索统一复用现有全局 `Cmd+K` 搜索框（本轮仅预留 `openFile(ref)`，文件搜索本身放后续议题）。
3. **不在单 `Files` Tab 内做二次文件小 Tab 栏**：多文件并排阅读复用右侧栏顶部的 `+` 多开 `Files` Tab。
4. **不展示 `subagents/` 或 `tool-results/`**：仅展示 `scratch/`。
5. **不做 `Ask in side chat`**：留到后续议题。
