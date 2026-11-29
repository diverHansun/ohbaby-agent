# 1. 问题基线与当前实施状态

> 时间口径：分支 `codex/dual-workspace-files`，基线提交 `03ff0c1b`（2026-11-29）。本文只写现状和问题，方案见 [02](02-optimization-plan-and-change-scope.md)。行号是基线快照，定位以符号为准。§1.9 是图片需求追加时（前三个 Stage 已在工作区实现）的现状补充。

## 1.1 问题陈述

1. **聊天里的文件引用点不了。** agent 在主会话、Sidechat、子代理对话里提到文件，用户只能自己去 Files 里找。右栏早就留好了 `openFile(ref)`，但聊天没有调用它；Markdown 链接点了还会被浏览器当成网页地址。
2. **agent 写文件引用没有统一格式。** 提示词里没有相关规则，有时是反引号，有时是相对路径，有时只有文件名，前端没法稳定识别。
3. **Files 预览 Markdown 时不显示图片。** 这是上一轮主动做的取舍，原因是没有安全的本地读取通道。现在 `./images/a.png` 这类文档图片完全看不到。
4. **聊天里的图片既显示不了本地图，又会自动加载远程图。** 本地绝对路径会被当成 daemon 网址而裂图；远程图片会自动加载，可能被提示词注入利用来外泄数据。（编注：后来按 00 A7 改定，对话区仍直接加载远程图，这个风险由用户知情接受。）

## 1.2 已确认的分界

范围、决策见 [00 §2–§4](00-discussion.md)。要点（基线时）：只做 Web，只用现有的 `Workspace` 和 Session `scratch/` 两个根，不改 `FileRoot` 协议，不改服务端；任意文件夹浏览属于议题 B。后来的图片需求让 TUI 的图片显示也进了范围，见 §1.9。

```mermaid
flowchart LR
  A[agent 回复 Markdown] --> R[marked 渲染]
  R --> S[DOMPurify 清理]
  S --> D[聊天 DOM]
  D -. 现在没有接线 .-> O[FileOpener / openFile]
  O --> F[右栏 Files 预览]
  F --> M[FileViewer 里的 MarkdownBlock]
  M -. media=false，图片被删 .-> X[不显示图片]
```

## 1.3 ohbaby-web 现状

### 1.3.1 goals-duty

- `MarkdownBlock` 是聊天和 Files 共用的 Markdown 组件，负责渲染、公式、Mermaid、代码复制，见 [MarkdownBlock.tsx:61](../../../../apps/ohbaby-web/src/ui/shared/MarkdownBlock.tsx)。它不知道文件根和 Files 接口，这个边界是对的，本议题要保持。
- Files 预览文档时自己处理相对链接：`FileViewer` 的 `useMarkdownLinks`（第 139 行起，第 197 行调用）拦截 `<a>`，用 `resolveLink(parentDir(path), href)` 解析后在同一个根里打开，见 [FileViewer.tsx:139-197](../../../../apps/ohbaby-web/src/ui/side-panel/files/FileViewer.tsx)、[file-paths.ts](../../../../apps/ohbaby-web/src/ui/side-panel/files/file-paths.ts) 的 `resolveLink`。
- 聊天侧**没有任何组件负责“文件引用”**。这是职责空白，不是职责冲突。

### 1.3.2 architecture

| 位置 | 现状 |
|---|---|
| 渲染器 | `markdown-renderer.ts` 有两个 `Marked` 实例（普通、带公式），只自定义了 `code` 和 `table`，没有 `link`、`codespan`、`image` 钩子，见 [markdown-renderer.ts:98-138](../../../../apps/ohbaby-web/src/ui/shared/markdown-renderer.ts) |
| 补全模式 | `MarkdownBlock` 渲染出 HTML 后，用 effect 补全公式（`enhanceMath`）和 Mermaid（`enhanceMermaidBlocks`），都返回 `cancel`。这是现成的扩展点 |
| 流式渲染 | `StreamingMarkdown` 走 `markdown-stream.ts`，用同一个解析器分段渲染，但自己调用 `DOMPurify.sanitize`，没有传任何配置，见 [markdown-stream.ts:64、71](../../../../apps/ohbaby-web/src/ui/shared/markdown-stream.ts) |
| 打开入口 | `FileOpener` 是全局 context，在 [AppController.tsx:420](../../../../apps/ohbaby-web/src/ui/shell/AppController.tsx) 提供；`openFile` 调 `revealPage("files", withOpenedFile(...))`，会打开右栏、复用已有 Files 标签、展开上层目录并预览，见 [use-files-panel.ts:223-234](../../../../apps/ohbaby-web/src/ui/side-panel/files/use-files-panel.ts)、[use-side-panel.ts:151](../../../../apps/ohbaby-web/src/ui/side-panel/use-side-panel.ts)、[files-tab.ts:69](../../../../apps/ohbaby-web/src/ui/side-panel/files/files-tab.ts) |
| 聊天容器 | 主会话和 Sidechat 都用 `ConversationStream` → `MessageRow`（Sidechat 见 [SideChatPage.tsx:195](../../../../apps/ohbaby-web/src/ui/side-chat/SideChatPage.tsx)）；子代理对话也渲染 `ConversationStream`（[SubagentConversationBody.tsx:107](../../../../apps/ohbaby-web/src/ui/session/SubagentConversationBody.tsx)），只有没有消息时的 Stored result 兜底在第 146 行直接用 `MarkdownBlock`，并作为 `commandNotices` 放进 `ConversationStream`。`ConversationStream` 的 `sessionId` 在 Sidechat 里是 Sidechat id、在子代理里是子会话 id，而 `openFile` 只接受根会话 id（`use-files-panel.ts:225`） |

结论：识别、拦截、打开三段里，“打开”已经现成，缺的是渲染器钩子和容器上的点击拦截。改动都可逆，没有单向门。

### 1.3.3 data-model

| 数据 | 现状 | 和本议题的关系 |
|---|---|---|
| `FileRoot` | `"workspace" \| "session"`，见 [files.ts:11](../../../../packages/ohbaby-sdk/src/contract/files.ts) | 不改 |
| `FileRef` | `{ sessionId, root, path }`，`path` 是根内 POSIX 相对路径，见 [files.ts:14](../../../../packages/ohbaby-sdk/src/contract/files.ts) | 没有行号字段 |
| `UiSessionFileScope` | 含 `workspaceDirectory`、`sessionRootPath` 两个绝对路径，见 [files.ts:112](../../../../packages/ohbaby-sdk/src/contract/files.ts) | 前端把绝对路径映射到根，靠这两个值就够，不用新接口 |
| `DirectoryListing.rootPath` | 只用于显示，注释写明“never a request input” | 映射时不作为请求参数 |
| Files 预览状态 | `PreviewError = "gone" \| "denied" \| "failed"`，见 [files-store.ts:32](../../../../apps/ohbaby-web/src/ui/side-panel/files/files-store.ts) | 没有“根外”这种状态，也没有行号 |
| 消息与回合 | 不记录生成时的工作目录 | 这是 A3 选“绝对路径做链接目标”的原因之一 |

### 1.3.4 dfd-interface

**聊天里的链接现在怎么走：** `marked` 输出 `<a href="src/app.ts">`，DOMPurify 用默认配置清理后直接插进 DOM。没有任何地方拦截点击，所以点击会按浏览器默认行为跳到同源的 `/src/app.ts`（这是读代码得出的，没在浏览器里实测）。

**DOMPurify 会删掉一部分链接地址（已实测）：**

| `href` | 清理后 |
|---|---|
| `/Users/a/app.ts:42` | 保留 |
| `src/app.ts:42` | 保留 |
| `C:/a/foo.ts` | `href` 被删 |
| `app.ts:42` | `href` 被删（`app.ts:` 被当成 URI 协议） |

所以“清理之后再从 DOM 里读 `href`”这条路走不通，必须在渲染阶段先把目标存下来。

**图片现在怎么走：**

- Files：`renderMarkdown(text, { media: false })` 用 `FORBID_TAGS` 删掉 `img` 等标签，见 [markdown-renderer.ts:150-165](../../../../apps/ohbaby-web/src/ui/shared/markdown-renderer.ts)。
- 聊天：没传 `media`，默认是 `true`，`<img src>` 原样保留，浏览器直接请求。流式渲染同样不做限制。
- 读文件通道：`client.readFile` 能读图片，只接受 PNG、JPEG、GIF、WebP（魔数识别），上限 10 MiB，返回 ObjectURL，见 [client.ts:64-67、171、414](../../../../apps/ohbaby-web/src/api/daemon/client.ts)。

**打不开时的现有反馈：**

- 文件被删：预览显示 “This file was moved or deleted.”，见 [FileViewer.tsx:238](../../../../apps/ohbaby-web/src/ui/side-panel/files/FileViewer.tsx)。
- 目标是目录：服务端 `openVerifiedFile` 发现不是普通文件就抛 `FILE_NOT_FOUND`（“Not a regular file”），见 [path-guard.ts:191-192](../../../../packages/ohbaby-server/src/files/path-guard.ts)。**前端只看错误码分不清“目录”和“不存在”**，但父目录列表里有条目类型可以区分。
- 根外路径：前端根本无法构造 `FileRef`，目前没有对应状态。

### 1.3.5 use-case

| 用例 | 现在能否走通 |
|---|---|
| Files 里点文档内的 `[下一页](./next.md)` | 能 |
| Files 里看文档内的 `![截图](./images/a.png)` | 不能，图片被删 |
| 聊天里点 `[src/app.ts:42](/abs/src/app.ts:42)` | 不能，无拦截 |
| 聊天里点反引号 `` `src/app.ts` `` | 不能，只是普通代码 |
| 子代理对话里点路径 | 不能 |
| 带行号打开并定位 | 不能。`CodeView` 每行渲染成一个 `span.ohb-file-line`，可以定位，但没有滚动或高亮的逻辑，见 [FileViewer.tsx:40-100](../../../../apps/ohbaby-web/src/ui/side-panel/files/FileViewer.tsx) |

另外，Sidechat 本身就在右栏里。从 Sidechat 点链接会把右栏切到 Files 标签，Sidechat 标签还在，只是不再是当前标签。这符合 00 里“Sidechat 标签保留”的要求，但用户要切回去才能继续聊。

### 1.3.6 non-functional

- **安全**：聊天里远程图片自动加载，有零点击外泄数据的风险（见 1.1 第 4 条）。原始 HTML 里的 `video`、`audio`、`source` 在聊天里也不受限制。（远程图的取舍后来见 00 A7。）
- **一致性**：Files 和聊天对图片的策略相反（一个全删，一个全放），共用组件却各传各的开关，容易配错。
- **资源**：现有图片预览会在切换文件或会话时取消请求、释放 ObjectURL。新加的文档图片必须守同样的规矩，否则长时间浏览会泄漏内存。
- **性能**：渲染器是纯函数，按 `text` 做 memo。如果在渲染阶段查询文件范围或检查文件是否存在，会破坏 memo、拖慢流式渲染。

### 1.3.7 test

现有相关测试：

| 测试文件 | 覆盖 |
|---|---|
| `apps/ohbaby-web/src/ui/shared/MarkdownBlock.unit.test.tsx` | 渲染、代码复制等 |
| `apps/ohbaby-web/src/ui/shared/markdown-stream.unit.test.ts` | 流式分段，含 `<img src=x onerror=…>` 的清理断言 |
| `markdown-math*.unit.test.*`、`markdown-mermaid.unit.test.tsx` | 公式与图表补全 |
| `apps/ohbaby-web/src/ui/side-panel/files/FilesView.integration.test.tsx` | Files 面板，含文档内相对链接 |
| `files-store.unit.test.ts`、`files-tab.unit.test.ts`、`use-files-panel.unit.test.tsx` | 预览状态、`withOpenedFile`、`openFile` |
| `apps/ohbaby-web/src/ui/conversation/MessageRow.unit.test.tsx`、`SubagentConversationBody.unit.test.tsx` | 消息渲染 |
| `packages/ohbaby-agent/src/core/system-prompt/__tests__/prompt-assets.unit.test.ts` | 提示词模板与生成文件一致 |

缺口：没有任何测试覆盖“聊天里的文件链接”“图片加载策略”“DOMPurify 对 `href` 的影响”“按行号定位”。这些正是本议题的风险点。

## 1.4 ohbaby-agent 现状（提示词）

- 主代理提示词 [primary/base.md](../../../../packages/ohbaby-agent/src/core/system-prompt/prompts/primary/base.md) 的 `# Tone & Output`（L39-44）没有文件引用格式规则，只有 L152 写了 “Refer to scratch files by absolute path.”。
- [primary/tasks/plan.md](../../../../packages/ohbaby-agent/src/core/system-prompt/prompts/primary/tasks/plan.md) L6 要求 “paths and line ranges where relevant”，和 A3 的“只写单个行号”冲突。
- 子代理提示词里，`subagents/base.md` 只要求写绝对路径，`tasks/explore.md:8` 给了反引号路径的示例。子代理的输出交回主代理，用户看到的回复由主代理写，所以本轮不改子代理提示词；它们直接显示给用户的部分（子代理对话页）能被 A1 的反引号兜底覆盖。
- Sidechat 的消息沿用主会话的 `agentName`，见 [side-chat.ts:194](../../../../packages/ohbaby-agent/src/adapters/ui-inprocess/side-chat.ts)；`system-prompt` 和 `runtime` 里没有 Sidechat 专用分支。因此判断 Sidechat 用的是同一份主代理提示词（推断，依据较强）。
- 提示词是 `.md` 模板，改完要跑 `prompt:generate` 更新生成文件；`build` 会先跑 `prompt:check`，见 [package.json:40-42](../../../../packages/ohbaby-agent/package.json)。
- 环境提醒里给了当前工作目录，见 [environment.ts:33](../../../../packages/ohbaby-agent/src/services/reminder/environment.ts)，模型拼绝对路径有依据。

## 1.5 跨模块一致性

| 关联点 | 现状 | 风险 |
|---|---|---|
| 提示词格式 ↔ 前端识别 | 两边都没有约定 | 改提示词不改前端，链接仍点不了；只改前端，模型写法五花八门 |
| 前端 ↔ TUI | TUI 用 pi-tui 渲染链接，`safeHyperlink` 只放行 http/https，见 [wrap.ts:18](../../../../packages/ohbaby-cli/src/tui/render/wrap.ts) | 链接文字要自带位置信息，否则 TUI 只剩文件名（A3 已处理） |
| 前端 ↔ 服务端 | 服务端路径守卫最终把关，前端只做文本映射 | 前端映射出错只会导致打不开，不会越权 |
| 本议题 ↔ 上一轮 Files 设计 | 上一轮设计文档写明“本期禁用远程与相对 `<img>` 加载”，见 [04-interaction-states.md:41](../../../ohbaby-web/2026-11-27-dual-workspace-files/04-interaction-states.md) | A6 要显式推翻这一条，需同步更新 |

## 1.6 改动影响面（现状视角）

- `apps/ohbaby-web/src/ui/shared/`：渲染器、`MarkdownBlock`、流式渲染。
- `apps/ohbaby-web/src/ui/side-panel/files/`：路径解析、预览状态、`CodeView` 行定位、`FileViewer` 图片读取。
- `apps/ohbaby-web/src/ui/conversation/`、`ui/session/`、`ui/side-chat/`：点击拦截与 `loadImage` 接线。
- `packages/ohbaby-agent/src/core/system-prompt/prompts/primary/`：`base.md`、`tasks/plan.md` 和生成文件。
- 不动：`packages/ohbaby-sdk` 的 Files 协议、`packages/ohbaby-server`、TUI（图片需求追加后，TUI 的图片显示要改，见 §1.9）。

## 1.7 SWE 原则审视摘要

- **信息隐藏**：`MarkdownBlock` 不知道文件根，这一点要保住。新能力通过“宿主传入函数”（`loadImage`）和“输出数据属性、由容器拦截”接入，而不是让共享组件去读 `FileOpener` 或调接口。
- **重复与一致**：图片策略现在靠 `media` 开关在两处相反配置，流式渲染还有第三份清理逻辑。应该收敛成一套清理规则。
- **YAGNI**：不加“回合工作目录”字段，不做后缀匹配，不在渲染时查文件是否存在，不扩展 `FileRoot`。
- **可逆性**：全部改动在前端和提示词，可以直接回滚；没有持久化格式变化。

## 1.8 与既有文档关系

| 文档 | 关系 |
|---|---|
| [双工作区 Files 议题](../../2026-11-27-dual-workspace-files/README.md) | 本议题的前置，提供 `openFile`、预览、图片读取 |
| [Files 前端交互文档 04](../../../ohbaby-web/2026-11-27-dual-workspace-files/04-interaction-states.md) | “禁用图片”一条被 A6 推翻，需同步修改 |
| [Files 前端数据文档 06](../../../ohbaby-web/2026-11-27-dual-workspace-files/06-data-api-state.md) | `openFile(ref)` 的定义；本议题在 Web 端给它加可选 `line`，需补一句说明 |

## 1.9 补充：图片需求时的现状（2026-11-29）

时间口径：同一分支，HEAD `4ed8a5c8` 加上本议题未提交的实现。

**问题**

1. **有些模型不知道对话能显示图片。** 端到端测试里 5 个模型，`deepseek-flash` 和 `gpt-6.1-terra` 直接插了图；`glm-5.3-flash`、`qwen3.8-flash`、`claude-sonnet-5` 只给链接，还说自己没法显示图片。提示词里只有 `## File links`，没有一句提到图片。
2. **对话里的网络图片要点一下才能看。** 现在所有 `MarkdownBlock` 都只显示远程占位（`markdown-images.ts` 的 `data-image-kind="remote"`），点击后在新标签页打开。
3. **TUI 丢图片地址。** 直接调 pi-tui 实测：

| 写法 | 终端支持超链接 | 不支持 |
|---|---|---|
| `![架构图](/tmp/a.png)` | 架构图 | 架构图 |
| `![logo](https://example.com/logo.png)` | logo | logo |
| `[链接](/Users/x/a.png)` | 链接（地址被 `safeHyperlink` 去掉） | 链接 (/Users/x/a.png) |
| `[logo](https://example.com/logo.png)` | logo（可点） | logo (https://example.com/logo.png) |

**相关现状**

- 渲染：本地图片经 `loadImage` 读取后显示；流式回复里是文字占位。传 `loadImage` 的有 `MessageRow`（agent 回复和 `fromParent`）、`SubagentConversationBody` 的 Stored result、`FileViewer`；`CommandResultModal` 不传。压缩摘要和 agent 回复走同一个 `MessagePart`，用 `rich` 区分。传给它的 `loadImage` 引用会变（会话刚打开时还没有，见 `AppController.tsx` 的 `chatFiles`），补图 effect 会随之重跑。
- 样式：`.ohb-markdown img` 只有圆角和 `max-width: 100%`，没有高度上限。
- 滚动：`ConversationStream.tsx` 已用 `ResizeObserver` 观察 `.ohb-stream-inner`，高度一变就调用 `scheduleStickScroll`，用户往上翻过时先保住阅读位置。图片晚到撑高页面由它处理（读代码得出，未在浏览器里实测图片）。
- daemon 的 Web 页面没有设 CSP，浏览器层面不会拦外部图片。
- TUI 只对 agent 回复走 Markdown 渲染（`message-row.tsx` 的 `mdToAnsi`）；pi-tui 的 `Markdown` 有公开的 `transform` 选项，可以在解析前改写源文本。
- 会话导出的 HTML 把图片写成替代文字（`session-export/html/template.js`），本轮不涉及。
