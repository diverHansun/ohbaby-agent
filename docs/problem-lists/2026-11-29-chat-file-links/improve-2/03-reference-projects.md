# 3. 参考项目借鉴

> 2026-11-30 用两个子代理核对 `code-cli/` 下各项目的本地源码。路径相对于 `code-cli/`，行号是当时的快照。本地 checkout 可能与发行版不同：Codex 的版本号是 0.0.0，Claude Code 的 checkout 只有 TUI 源码。

## 3.1 总览

| 项目 | 点工作区外的文件 | 读接口有没有根限制 | 打开目录 |
|---|---|---|---|
| Codex | 侧栏只读预览 | 没有，读文件不经过沙箱 | 不支持 |
| ZCode | 直接预览 | 没有；Web 版不支持读文件 | 以临时外部目录打开文件树 |
| DeepSeek Harness | 右侧栏预览 | 读文件不限根，列目录限根 | 不导航 |
| Kimi Code | 绝对路径直接预览；`~/`、`..` 写法被拒 | 预览接口不限；会话文件系统限根，`/add-dir` 可扩展 | — |
| OpenCode | 侧栏打开 | 客户端把父目录当根读取，等于不限 | — |
| Claude Code（TUI） | 交给系统默认程序打开 | 不检查 | — |
| pi | 路径不变成链接 | 只认 cwd 内的相对路径 | — |

七家里六家能打开根外文件，主流做法是“预览单个文件，不顺带开目录”。

## 3.2 逐个说明

### Codex

- 侧栏文档链接接受绝对路径、相对路径和本地 `file://`，拒绝 `~`、`//`、带 `?` 的地址和远程主机，不检查是否在工作区内（`codex-rs/tui/src/markdown_render/local_links.rs:54-82`）。
- 读取走 `fs/readFile`，服务端传的沙箱是 `None`（`codex-rs/app-server/src/request_processors/fs_processor.rs:64-74`），唯一限制是操作系统权限。失败时提示 “Permission denied” 或 “File not found”（`app/sidebar_document/open_error.rs:25-34`）。
- 借鉴：只读预览、不加确认，与本轮 B1、B2 一致。

### ZCode

- `handleOpenMarkdownFileLink`（`packages/ui/src/app-shell/WorkspaceShellLayout.tsx:2029-2104`）先 `stat`：文件就在 CodeViewer 里预览；目录就找所属工作区，找不到则以 `temporaryExternalDirectory` 打开文件树。
- `readTextFile` 没有根限制（`packages/services/src/file/fileService.ts:550-575`）；Web 版把它做成“不支持”（`packages/web/src/main.tsx:622`）。设计文档说临时外部目录不暴露给 Web Remote 和手机端（`docs/ui/workspace-file-tree.md:36`）。
- 借鉴：根外能力只给本机，与 B4 思路一致。打开目录的部分属于议题 B。

### DeepSeek Harness

- 助手回复里的文件链接在右侧栏预览，绝对路径用会话自己的文件系统权限读（`packages/client/ui-chat/README.md:41`）。
- `read`、`readBytes`、`stat` 不限工作区，只有 `list` 和目录监听限工作区（`packages/api/workspace-files/README.md:41、88`）。最终是软链接的路径会被拒（同文件第 55 行）。
- 借鉴：“读单个文件不限根，列目录限根”正是本轮的划分。

### Kimi Code

- 绝对路径走 `readHostFileContent` 直接预览（`packages/app-client/src/composables/useFilePreview.ts:219-243`）。`~` 和 `..` 写法被拒，提示 “Only files inside the current project can be previewed”。
- `GET /api/v1/fs:content` 没有根白名单，按绝对路径读主机上的文件（`packages/kap-server/src/routes/workspaceFs.ts:118-138`）。
- 借鉴：本轮的 `absolutePath` 参数和它的 `fs:content` 是同一种做法，但本轮多了本机地址判断和会话鉴权。

### OpenCode

- 非 http 链接和反引号路径都进侧栏文件标签（`packages/gui-plugins/src/file/renderer.tsx:980-1010`）。
- 客户端读根外文件时，把文件所在目录当作 `location.directory`（`packages/app/src/workspaces/files/model.tsx:162-172`），服务端不设白名单。
- 借鉴：“文件所在目录当临时根”就是本轮 `resolveHostFile` 的思路。区别是本轮在服务端换算，不让客户端随意指定根目录，也不给列目录用。

### Claude Code（TUI）

- 文件路径输出为 `file://` 超链接，全屏模式下点击用 `open` / `xdg-open` 交给系统默认程序（`src/components/FullscreenLayout.tsx:321-339`、`src/utils/browser.ts:24-37`），不检查是否在工作目录内。
- 借鉴：本轮的 “Open in” 是同类能力，但由用户显式选择应用。

### pi

- 聊天 Markdown 只给 http(s) 和 mailto 生成链接（`apps/p2/src/web/Markdown.tsx:171-175`）。工作区接口只接受 cwd 内的相对路径（`apps/p2/plugins/workspace/contract.ts:113-121`）。
- 七家里最保守，也是唯一点了没反应的。本轮不采用。

## 3.3 更正此前的说法

此前一次会话对三个项目的描述与源码不符：

- pi：checkout 里没有 `docs/agents/files-and-access.md`、`/api/files`、`allowFileRoot()`，也没有 “Allow browsing”。
- Codex：预览根外文件时不检查读权限，也不先确认。
- Kimi Code：不拒绝根外的绝对路径，被拒的只有 `~/` 和 `..` 写法。

## 3.4 与哦宝的差异和结论

- 哦宝多了两道参考项目大多没有的门：会话鉴权和 `fileGeneration`（沿用现有 `access()`），以及本机地址判断（B4）。
- 哦宝不在客户端指定根目录：OpenCode 让客户端传父目录，本轮只让客户端传文件的绝对路径，由服务端换算，列目录和监听接口不接受。
- 结论：本轮方案与 Codex、DSH、Kimi Code 的主流做法一致，打开目录留给议题 B，届时再参考 ZCode 的临时外部目录。
