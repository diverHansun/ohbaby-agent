# 3. 参考项目借鉴

> 本文对照 `code-cli/` 下几个项目的同类做法，说明哦宝哪些照搬、哪些改着用、哪些不用。源码锚点是 2026-11-29 本地仓库的快照，路径相对 `code-cli/`。Claude Code 桌面版没有源码，只能看它给模型的提示词。

## 3.1 总览

| 项目 | 看的是什么 | 结论 |
|---|---|---|
| Codex | 提示词里的 File References 规则；TUI 的本地链接解析 | 借鉴行号写法和“不许 URI”；不用后缀匹配 |
| Claude Code 桌面版 | 提示词要求的链接格式 | 借鉴“写成 Markdown 链接”；目标改成绝对路径 |
| OpenCode | Markdown 组件与宿主之间的接口；反引号路径判定；图片读取 | 借鉴宿主接口分工和 ObjectURL 释放；不做存在检查 |
| DSH | 点击后在右栏打开、行号作参数、目录不可点 | 借鉴 `openFile(path, { line })` 和复用标签 |
| Kimi Code | 按本轮工具路径推断相对路径；`data-file-path`；按扩展名清单认路径 | 借鉴把目标放进 `data-*` 和扩展名清单；不用工具路径推断 |
| ZCode | 在安全层之前改写本地链接和图片目标 | 借鉴“先改写、再清理”的顺序 |

图片需求的对照单独放在 §3.5。

## 3.2 逐个说明

### Codex

**做法**

- 提示词要求用反引号包住路径，接受绝对路径、相对路径、`a/`、`b/` diff 前缀和只写文件名或后缀；行号写 `:line[:column]` 或 `#Lline[Ccolumn]`；不许行号范围，不许 `file://`、`vscode://` 等 URI（`codex/codex-rs/core/gpt_5_2_prompt.md:198-206`）。
- TUI 的 `sidebar_file_link` 拒绝以 `~` 开头、以 `/` 结尾、带 `?`、带远程主机的 `file://` 和不是位置的 `#` 片段；行号范围只取起点，列号默认 1（`codex/codex-rs/tui/src/markdown_render/local_links.rs:54-83`）。
- 行号后缀只认结尾，这样 Windows 的 `C:/` 不会被当成行号（同文件 `:174-178`）。

**取舍**

| 照搬 | 改着用 | 不用 |
|---|---|---|
| 行号只认结尾的 `:N`、`:N:M`、`#LN`；不许 URI | 列号能解析但丢掉（哦宝只定位到行） | 后缀匹配和只写文件名的模糊查找：同一写法可能打开不同文件（A2） |
| 拒绝 `~/`、目录形式的目标 | 反引号路径只作兜底，主写法是 Markdown 链接 | 接受 `file://`：哦宝的 DOMPurify 和 TUI 都不需要它 |

### Claude Code 桌面版

**做法**：本会话的系统提示词要求把文件写成 Markdown 链接，目标是相对工作目录的路径，可带 `:line`。没有源码可看，只能确认提示词这一层。

**取舍**：照搬“用 Markdown 链接、文字和目标都带行号”；目标改成绝对路径。原因是哦宝的会话可以换项目，相对路径在旧回复里会指向新项目（A3）。

### OpenCode

**做法**

- Markdown 组件通过 context 向宿主要三样东西：`readImage(path, signal) => Blob`、`openLocalFile(path)`、`localFileExists(path)`（`opencode/packages/session-ui/src/context/markdown.tsx:5-14`）。组件只认识路径，不认识根目录和接口。
- 反引号内容先做纯语法判断：有空白、URI 协议、`{}<>"'`;=|&*,` 等字符的不算路径；之后还要宿主确认文件存在，才显示成链接（`opencode/packages/session-ui/src/components/markdown-inline-code-kind.ts:19-31`）。
- 本地图片拒绝控制字符、`//` 开头和带主机的 `file:`；读取结果转成 ObjectURL，由状态机在替换或卸载时统一释放（`markdown-image.ts:12-35`、`:98`、`:135`，`markdown-image-machine.ts:150-167`）。

**取舍**

| 照搬 | 改着用 | 不用 |
|---|---|---|
| 组件只拿宿主给的函数，不碰根目录（A6 的 `loadImage`） | 只要 `loadImage`，打开文件放在容器的点击委托里，不进组件 | 渲染时检查文件是否存在：每段反引号都要发一次请求；哦宝改为点了再说明（A4、A5） |
| 反引号的纯语法排除规则 | 读图接口直接返回 ObjectURL，释放责任放在一方（02 Stage 3） | 接受 `file://localhost` 图片 |
| `AbortSignal` 取消读取 | — | — |

### DSH

**做法**

- 文件引用组件收到宿主给的 `openFile(path)`，失败时在引用旁弹出重试对话框；目录引用只显示成不可点的标签；文件和目录都要宿主先确认存在（`deepseek-harness/packages/client/ui-reference/src/client/FileReference.tsx:18-25`、`:34-38`、`:79-82`）。
- Markdown 代理层的打开接口是 `openFile(path, { line })`，行号是打开参数，不是路径的一部分（`deepseek-harness/packages/client/ui-primitives/src/markdown/MarkdownDelegate.tsx:15`、`:52-55`）。
- 00 记录的 Codex 会话提到：DSH 按点击时的工作目录解析，同一个文件换行号时复用同一个标签。

**取舍**

| 照搬 | 改着用 | 不用 |
|---|---|---|
| 行号作为打开参数；同一文件复用标签（A4） | 目录可以点：先当文件开，404 后查父目录，确认是目录就在树里展开（A5） | 渲染前确认存在 |
| 打开失败有说明 | 说明统一放 Files 预览区，不在聊天里弹窗（A5） | 重试对话框 |

### Kimi Code

**做法**

- 回复里的相对路径先在本轮工具调用的路径里找唯一匹配；找不到就按当前项目拼接，并标记为“推断”（`assumed: true`）（`kimi-code/packages/app-components/src/chat/turnFilePathIndex.ts:44`、`:70`、`:88`）。
- 预览时对推断出来的路径提示“此链接按当前项目解析”（`kimi-code/packages/app-i18n/src/locales/zh/filePreview.ts:16`）。
- 解析结果写进链接的 `data-file-path`；图片通过注入的 `resolveImage(src) => Promise<string>` 读取（`kimi-code/packages/app-markdown/src/Markdown.vue:70-86`、`:305`）。

**取舍**

| 照搬 | 改着用 | 不用 |
|---|---|---|
| 目标存进 `data-*` 属性，点击时读取（A4） | 存原始目标，点击时再解析，不在渲染时定死 | 按本轮工具路径推断：同一写法因本轮调用不同而打开不同位置（A2） |
| 宿主注入读图函数 | — | “按当前项目解析”提示：哦宝要求绝对路径，相对路径只是兜底 |

### ZCode

**做法**：聊天和文档预览共用同一个 Markdown 组件。安全插件 `rehype-harden` 会拦掉 `file://`，也会把裸文件名当成未知网址，所以 ZCode 在它之前加了一个插件，把 `<a href>` 和 `<img src>` 里的本地目标先改写成本地路径（`ZCode/packages/ui/src/components/ai-elements/message.tsx:815-841`）。

**取舍**

| 照搬 | 改着用 | 不用 |
|---|---|---|
| 先改写本地目标、再交给安全层 | 不改写 `href`，而是把原始目标搬进 `data-file-ref`、`data-file-src`，DOMPurify 之后照样留着（A4、A6） | 让安全层放行本地 `href`：会让中键打开假网址 |

## 3.3 与哦宝现有设计的冲突

| 借鉴点 | 冲突 | 处理 |
|---|---|---|
| OpenCode、DSH 的存在检查 | 哦宝的 Files 接口是按根和相对路径读，渲染时检查要为每个引用发请求 | 不做存在检查，点了再说明（A4、A5） |
| Codex、Kimi Code 的相对路径为主 | 哦宝的会话能换项目 | 目标用绝对路径（A3） |
| DSH 的目录标签 | 哦宝的预览接口对目录返回 404，没有类型信息 | 用父目录列表判断（A5） |

## 3.4 结论

1. 反引号识别：语法排除规则借 OpenCode；因为不做存在检查，再加上 Kimi Code 的做法，要求带目录的内容以认得的扩展名或固定文件名结尾，路径段允许 `()[]`（`kimi-code/packages/app-markdown/src/lib/filePathLinks.ts:12-57`、`:136-155`）。和 Kimi Code 不同的是，不带目录的 `名字.扩展名` 仍然可点，因为 `README.md`、`app.ts:42` 是常见写法；代价是 `node.js`、`res.json` 这类写法要靠一张小的排除清单挡掉。
2. 分工上和 OpenCode、Kimi Code 一致：Markdown 组件只负责识别和占位，打开和读取交给宿主。
3. 写法上取 Claude Code 桌面版的 Markdown 链接，加上 Codex 的行号规则，目标换成绝对路径。
4. 安全上取 ZCode 的顺序：在清理之前把本地目标存好，清理规则不放宽。
5. 不用 Codex 的后缀匹配和 Kimi Code 的工具路径推断，也不用 OpenCode、DSH 的渲染期存在检查。前两种会让同一写法打开不同文件，后一种要为每个引用发请求。

## 3.5 图片需求对照（2026-11-29）

| 项目 | 对话里的远程图 | 样式 | 提示词 |
|---|---|---|---|
| DSH | 直接加载，`no-referrer`、懒加载，不做服务端代理；笔记里写明图片来源站能看到请求 | 块级、最宽 640px、最高 360px，点开大图 | 有：解释或对比时用 `![]()`，只是引用或列文件用 `[]()`（Web 和桌面端插件） |
| Kimi Code | 直接加载 `http`、`data`、`blob`，本地路径读成 data URL | 块级图，细边框加圆角，点开预览 | 主系统提示词里没找到图片指引 |
| ZCode | 直接加载 `http(s)` | 相邻图片排成画廊，单图最多占半栏、高 360px，点开预览 | 有限检索没找到 |
| MiniMax Code | 没看渲染端 | — | 一句话：图片地址写裸链接或 `![desc](url)` |

源码锚点：

- DSH：`deepseek-harness/.agents/notes/archived/feature/2026-07-30-web-remote-markdown-images.md`；`packages/client/ui-primitives/src/markdown/render.tsx:689-735`；`packages/client/ui-primitives/src/markdown/MarkdownText.module.css:482`；`packages/deliverables/deliverable-file-references/src/index.ts:13`
- Kimi Code：`kimi-code/packages/app-client/src/stores/files.ts:450` 起的 `resolveImageUrl`；`packages/app-markdown/src/MarkdownImage.vue`；`packages/app-markdown/src/Markdown.vue:1699-1712`；`packages/agent-core-v2/src/app/agentProfileCatalog/system.md`
- ZCode：`ZCode/docs/ui/markdown-preview-renderers.md`；`packages/ui/src/components/ai-elements/markdown-image.tsx:100、142`、`image-thumbnail-gallery.tsx:7-10`
- MiniMax Code：`minimax-code/packages/local-runtime-v2/assets/agents/_default/prompt-base-all.md:106`

**取舍**

| 照搬 | 改着用 | 不用 |
|---|---|---|
| 对话里远程图直接加载（三家一致） | 加载属性照 DSH（`no-referrer`、懒加载、异步解码）；高度上限照 DSH 的 360px，宽度收到 480px；失败时退回哦宝已有的远程占位 | Kimi Code 的边框（用户要求不套卡片） |
| DSH 区分“插图”和“给链接”两种写法 | 提示词里另加两条：图片单独成段默认放末尾、网络地址只用见过的 | 点开大图、画廊（本轮不做） |

三家都没要求把图片放在回答末尾。哦宝这条按用户要求写进提示词，正文对着图讲解时例外。和三家不同的地方是 Files 预览仍不加载远程图：上一轮 Files 设计就是这样定的，用户这次只要求对话区。
