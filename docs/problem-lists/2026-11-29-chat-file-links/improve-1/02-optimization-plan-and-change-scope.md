# 2. 优化方案与改动面

> 本文是交给后续实施会话的执行契约，规划会话不据此写代码。每条决策都能追溯到 [00](00-discussion.md) 的 A1–A9 和 [01](01-problem-analysis-and-current-state.md) 的问题。按 00 的约定，本文不含关键改动清单（承重锚点到符号和行号的那种），只写到文件级。

## 2.1 方案总览

用三段把聊天和 Files 接起来：

1. **约定**：提示词规定 agent 怎么写文件引用（A3）。
2. **识别**：渲染器在 DOMPurify 清理之前，把文件链接、反引号路径、图片的原始目标存进 `data-*` 属性，并且不让它们自己发请求（A1、A4、A6）。
3. **执行**：宿主负责解析路径、打开和读取。聊天容器拦截点击后调用 `openFile`；Files 和聊天各自给 `MarkdownBlock` 传 `loadImage`（A2、A4、A5、A6、A7）。

```mermaid
flowchart LR
  P[提示词 File links 规则] --> T[agent 回复]
  T --> R[marked 渲染器<br/>link / codespan / image 钩子]
  R -->|data-file-ref<br/>data-file-src| S[统一的清理规则]
  S --> D[DOM]
  D -->|点击| C[容器拦截]
  C --> Z[A2 路径解析<br/>用 FilesStore 的范围]
  Z -->|根内| O[openFile + line]
  Z -->|根外| U[Files 根外提示]
  D -->|effect| I[enhanceImages]
  I --> L[宿主 loadImage]
  L --> Z
  L --> RF[client.readFile → ObjectURL]
```

共享组件 `MarkdownBlock` 只认识三样东西：开关 `fileLinks`、开关 `remoteImages`、函数 `loadImage`。根目录、接口、标签页都留在宿主一侧。图片部分的三项改动（对话里直接显示网络图、提示词让模型知道能插图、TUI 显示地址）见 Stage 4。

## 2.2 设计决策表

| 决策项 | 选择 | 理由 | 放弃的选项 | 代价 |
|---|---|---|---|---|
| 可点的写法（A1） | Markdown 链接 + 整段就是路径的反引号 | 模型最常用的两种写法，误判少 | 扫描裸路径、命令、代码块 | 裸路径点不了 |
| 链接目标（A3） | 绝对路径；文字写项目内相对路径 | 换项目后旧链接不指错；TUI 也能看出位置 | 全用相对路径；给回合记录工作区 | 每个链接多十几个 token；导出带出本机路径 |
| 解析位置（A2） | 前端按 `UiSessionFileScope` 的两个绝对路径做文本映射，服务端守卫最终把关 | 不用新接口；映射错了只会打不开 | 服务端解析任意路径；后缀匹配；按工具调用推断 | 前端不解析软链接，软链接路径可能映射失败 |
| 目标存放（A4） | 渲染器把原始目标写进 `data-file-ref`，不保留 `href` | 绕开 DOMPurify 删 `href`；中键不会请求假网址 | 清理后读 `href`；放宽 DOMPurify 的 URI 规则 | 链接失去浏览器原生“复制链接地址” |
| 点击拦截（A4） | 只在 `ConversationStream` 的根元素上事件委托 | 主会话、Sidechat、子代理对话都渲染它，子代理的 Stored result 也作为 `commandNotices` 放在它里面；只委托一处，避免一次点击触发两次 | 每个链接挂监听；在 `MarkdownBlock` 里调用 `openFile` | 容器要拿到 `FileOpener` 和范围 |
| 行号（A4） | Web 端给 `openFile` 加可选 `line`，SDK 的 `FileRef` 不动 | 行号只是前端定位信息 | 改 SDK 协议 | Web 端多一个本地类型 |
| 打不开（A5） | 统一在 Files 预览区说明；新增“根外”状态 | 用户点完自然看右栏；议题 B 可以在这里加按钮 | 聊天区弹 toast（现在也没有 toast 组件） | Files 当前预览会被替换成说明页 |
| 目录（A5） | 预览 404 时查父目录列表里的条目类型 | 不改服务端 | 服务端新增“是目录”错误码 | 父目录列表可能比 404 晚到，要等它加载完再判断 |
| 图片（A6、A7） | 渲染器只输出文字占位，effect 里通过宿主的 `loadImage` 换成图片；清理时 `img` 整个禁掉 | 与公式、Mermaid 的补全模式一致；组件不知道根 | 直接打开 `media`；用 service worker 代理 | 图片会晚一帧出现 |
| 远程图片（A7 改定） | 对话里直接显示（`remoteImages`），Files 预览和命令结果弹窗仍显示占位 | 用户要求对话能看网络图；DSH、Kimi Code、ZCode 都直接加载 | 一律占位点击打开（Stage 3 原做法）；服务端代理；域名白名单 | 提示词注入可以零点击外泄数据，用户知情接受；图片所在网站能看到用户 IP 和访问时间 |
| 插图提示（A8） | 只在提示词里约定位置和写法 | 正文对着图讲解时，图要跟着正文走 | 前端把图片挪到末尾 | 模型可能不遵守 |
| TUI 图片（A9） | 解析前改写成文字和地址 | pi-tui 没有图片分支，地址会丢 | 改 pi-tui；覆盖它的私有方法；终端图片协议 | 正则不认缩进式代码块；TUI 里的网络图地址不能直接点 |
| 开关收敛（A7） | 去掉 `media`，以是否传 `loadImage` 决定本地图片 | 少一个容易配反的开关；清理规则只有一套 | 保留 `media` 再加新开关 | 要改 `FileViewer` 现有调用 |
| 流式图片（A7） | 生成中一律显示占位，完成后再读取 | 流式渲染不用处理半截回复的图片 | 流式时也读取 | 图片要等回复结束才出现 |

## 2.3 分阶段实施

四个 Stage 都在 improve-1 内。Stage 1 和 Stage 2 互不依赖，可以并行；Stage 3 复用 Stage 2 的路径解析，应在 Stage 2 之后；Stage 4 在前三个之后。

### Stage 1：提示词约定（A3）

**目标**：主代理按统一格式写文件引用。

**改动**

- `packages/ohbaby-agent/src/core/system-prompt/prompts/primary/base.md`：在 `# Tone & Output` 之后加入 [00 §3.1](00-discussion.md#31-a3-定稿提示词) 的 `## File links` 小节，原文照抄，示例不加外层反引号。
- `packages/ohbaby-agent/src/core/system-prompt/prompts/primary/tasks/plan.md`：把 “paths and line ranges where relevant” 改成 “paths and line numbers where relevant”。
- 跑 `pnpm --filter ohbaby-agent run prompt:generate`，提交更新后的 `templates.generated.ts`。

**完成定义**：`prompt:check` 和 `prompt-assets.unit.test.ts` 通过；生成文件里能找到新小节；子代理提示词没有变化。

### Stage 2：聊天文件链接（A1、A2、A4、A5）

**目标**：在主会话、Sidechat、子代理对话里点文件链接，能在右栏 Files 打开并定位到行；打不开时在 Files 里说明原因。

**改动**

1. **路径解析（纯函数，新文件）**：在 `apps/ohbaby-web/src/ui/side-panel/files/` 下新增一个模块（如 `file-ref-target.ts`），负责：
   - **判断顺序**：先剥结尾的行号，再认 Windows 盘符，最后才判断是不是带协议的地址。现有 `resolveLink` 用 `^[a-z][a-z0-9+.-]*:` 判断协议（`file-paths.ts:57`），会把 `app.ts:42` 和 `C:/` 都误判成协议，不能直接复用。
   - 拆行号：只认结尾的 `:N`、`:N:M`（列号丢弃）和 `#LN`；其他位置的 `#` 算文件名。
   - 解码：处理 `%20` 等 URL 编码和尖括号形式。
   - 判断写法：`file://`、`~/`、带协议的地址、用 `..` 跑出根的相对路径，直接判为“不是文件链接”。这一步只看文本，渲染器和点击时都能用。
   - 映射到根（需要范围）：绝对路径按前缀匹配 `workspaceDirectory` 和 `sessionRootPath`，两者都匹配取更长的；相对路径和单个文件名从默认根算起（绑了 Workspace 用它，没绑用 Session）。统一分隔符，规整 `.` 和 `..`，Windows 盘符路径不区分大小写。
   - 输出三种结果：`{ root, path, line? }`、`{ outside: absolutePath }`、`undefined`（不是文件链接）。
2. **范围数据**：`files-store.ts` 的 `FilesScopeState` 现在丢掉了 `sessionRootPath`，要补上。SSE 事件 `files.scope-changed` 只带 `workspaceDirectory`，不带 `sessionRootPath`（SDK `files.ts:148-154`），所以 `acceptScope` 收到这个事件时要保留原来的 `sessionRootPath`。点击时范围还没加载完，就等它加载完再解析；加载失败按“根外”处理。
3. **渲染器**：`apps/ohbaby-web/src/ui/shared/markdown-renderer.ts`
   - `renderMarkdown` 增加 `fileLinks` 选项。打开时，`link` 钩子把非 `http(s)`、`mailto`、页内锚点的链接输出成 `<a data-file-ref="原始目标" title="原始目标" role="link" tabindex="0">`（agent 按 A3 写的是绝对路径，`title` 就是完整路径；相对路径的兜底写法只能显示原始目标），不带 `href`；`codespan` 钩子对整段内容就是路径的反引号（不含空白和代码符号；最后一段是认得的扩展名、固定文件名或点文件；可带行号，常见框架名和对象成员写法单独排除，完整规则见 [00 §3](00-discussion.md) 的 A4）包一层同样的属性。第 1 步判为“不是文件链接”的保持原样输出。
   - **开关怎么传到钩子**：现在的 `markdown` 和 `mathMarkdown` 是模块级单例，共用一份渲染器选项（`markdown-renderer.ts:98-140`），钩子拿不到每次调用的参数。改成按“带不带公式 × 带不带文件链接”建四个实例，`renderMarkdown` 按参数挑一个。`markdown-stream.ts` 复用同一组实例。图片钩子所有实例都带，不受 `fileLinks` 控制。
4. **流式渲染**：`markdown-stream.ts` 和 `StreamingMarkdown` 接收同一个 `fileLinks` 选项，生成中的回复里链接同样可点。
5. **点击拦截**：
   - 只在 `apps/ohbaby-web/src/ui/conversation/ConversationStream.tsx` 的根元素上委托 `click` 和 `keydown`（回车）事件，命中 `[data-file-ref]` 时阻止默认行为，解析后调用 `openFile`。主会话、Sidechat、子代理对话都渲染它；`SubagentConversationBody.tsx` 自己不再加委托。
   - **`FileRef.sessionId` 一律用根会话 id**。`ConversationStream` 的 `sessionId` 在 Sidechat 里是 Sidechat id（`SideChatPage.tsx:206`），在子代理对话里是子会话 id；而 `openFile` 遇到不是根会话的 id 会直接返回（`use-files-panel.ts:225`）。所以根会话 id 要从 Files 的 context 取，不能用 `ConversationStream` 的属性。
   - 给 agent 回复的 `MarkdownBlock` 和 `StreamingMarkdown` 传 `fileLinks`，包括子代理的 Stored result。用户自己发的消息不传；`MessageRow.tsx:103` 里父代理派给子代理的任务（`fromParent`）是 agent 写的，传 `fileLinks`。
   - 解析需要的范围和 `openFile` 通过一个小 hook 或 context 提供，放在 `use-files-panel.ts` 旁边，和现有 `FileOpener` 一起由 `AppController.tsx` 提供。`MarkdownBlock` 本身不读它。
6. **打开与行号**：
   - Web 端定义 `FileRef & { line?: number }` 作为 `openFile` 的参数；`files-tab.ts` 的预览状态加可选 `line`，`withOpenedFile` 透传。同一文件换行号时复用同一个标签，只更新 `line`。
   - `FileViewer.tsx` 的 `CodeView`：有 `line` 时滚动到对应的 `.ohb-file-line` 并短暂高亮；Markdown 文件带 `line` 时切到源码视图。
7. **打不开的状态**：
   - **根外入口**：`FileOpener` 现在是 `(ref: FileRef) => void`，根外路径构造不出 `FileRef`。新增一个入口（如 `openOutside(absolutePath)`），在 `FilesTabState` 里加一个单独字段（如 `outside?: string`），和 `preview` 互斥。不改 `preview` 的形状，因为 `watchTargets`、`retainedKey`、`withoutProject` 都依赖它。
   - `FileViewer.tsx` 在 `outside` 有值时显示说明 “This file is outside this chat's Workspace and Session files.”、完整路径（可选中，长路径换行不截断）和 “Copy path” 按钮，复用现有的复制能力。
   - **目录回退**：`FilesTabState` 现在没有“选中”这个状态，`files-store` 也不管标签页状态（标签页状态通过 `updateTabs` 修改，参照 `onReset` 的接法）。所以这段逻辑放在 `use-files-panel.ts`：预览返回 `FILE_NOT_FOUND` 后，等父目录列表加载完，再看条目类型。是目录就清掉预览、把该目录加进 `expandedByRoot`，并新增一个可选的 `selectedFolder` 字段让树高亮它；不是目录就保持现有的 “moved or deleted” 状态。
8. **样式**：`files.css` 或共享 Markdown 样式里，`a[data-file-ref]` 用普通链接样式；`code[data-file-ref]` 及其包裹保持代码样式，悬停时出现下划线和手形光标；`:focus-visible` 有可见焦点；行高亮用浅色背景淡出。

**完成定义**：04 的 L 组用例通过；主会话、Sidechat、子代理三处都能点；DOMPurify 之后 `data-file-ref` 仍在；Files 文档内的相对链接行为不变。

### Stage 3：Markdown 图片（A6、A7）

**目标**：Files 文档和聊天里的本地图片能显示；任何地方的远程图片都不自动加载（对话区这一条在 Stage 4 改掉）。

**改动**

1. **统一清理规则**：`markdown-renderer.ts` 导出一个清理函数供 `renderMarkdown` 和 `markdown-stream.ts` 共用，流式渲染不再用默认配置。规则：
   - 用 `USE_PROFILES: { html: true }`，不放行 SVG 和 MathML。审查时实测，默认配置下 `<svg><image href="https://…">` 和 `<svg><filter><feImage href="https://…">` 都能通过清理并自动请求远程地址；`<math><mglyph src>` 也有同样的问题。公式和 Mermaid 是在清理之后由 effect 生成的，不受影响，实施时需要用现有测试确认。
   - `FORBID_TAGS` 加上 `img`、`style`、`video`、`audio`、`source`、`track`、`picture`。清理后的 HTML 里不会有任何 `img`，原始 HTML 写的图片也一并去掉。
   - `FORBID_ATTR` 全局禁掉 `src`、`srcset`、`style`、`poster`、`background`，对所有元素生效。`<input type="image">` 去掉 `src` 后只剩一个裂图按钮，整个删掉。
   - 原始 HTML 里自带的 `data-file-ref`、`data-file-src` 要去掉，只保留渲染器钩子写入的。否则 `<a data-file-ref="/etc/x">https://bank…</a>` 会显示成网址、点开却是本地文件。做法：钩子把页面级随机令牌写在属性值开头（`data-file-ref="令牌:目标"`），并让 `data-file-*` 排在生成标签的第一个属性位置；清理时只认带令牌的值，去掉前缀，再把 `title` 设成目标。令牌不能单独放在另一个属性里：引号不闭合的原始标签会吞掉下一个元素的开头，把后面的属性接到自己身上。
2. **图片钩子**：`image` 钩子输出占位元素 `<span class="ohb-md-image" data-file-src="原始地址">替代文字</span>`，不输出 `img`。替代文字为空时用文件名。这个钩子不受 `fileLinks` 控制，所有 Marked 实例都带。
3. **`MarkdownBlock`**：
   - 删除 `media` 属性，新增可选 `loadImage(src, signal) => Promise<string | undefined>`。
   - 新增一个和 `enhanceMath` 并列的 effect（如 `enhanceImages`），返回 `cancel`。对每个 `[data-file-src]` 占位：远程地址（`http(s)://`）在占位里补上域名，点击后用 `window.open(url, "_blank", "noopener,noreferrer")` 打开；`data:`、`file://` 和没有 `loadImage` 的情况保持纯文字占位；其余调用 `loadImage`，成功就把占位换成 `<img src alt>`（这个 `img` 是清理之后由代码创建的，不经过 DOMPurify），失败保持占位。
   - 同一次渲染里相同的 `data-file-src` 只请求一次。`text` 变化或组件卸载时，通过 `signal` 取消未完成的请求。
   - **ObjectURL 归 `MarkdownBlock` 释放**：`loadImage` 返回的 URL 交给组件后，所有权就转给组件，宿主不再持有；组件在 `text` 变化和卸载时统一 `revokeObjectURL`。有一种竞态要处理：请求已经返回、但 `signal` 已经取消，组件拿到 URL 后要立刻释放，不能丢下不管。`client.readFile` 本身只在绑定变化时释放（`client.ts:430`），没有 abort 分支；`files-store.ts:439` 是调用方自己处理同类竞态的先例。
   - 宿主传入的 `loadImage` 要用 `useCallback` 保持引用稳定，否则补全图片的 effect 会反复重新读图。
4. **`StreamingMarkdown`**：不接收 `loadImage`，也不加补全 effect。因为渲染器输出的本来就是文字占位，流式回复里的图片天然显示为占位，不用额外处理。回复完成后由 `MarkdownBlock` 接手读取。
5. **Files 的 `loadImage`**：`FileViewer.tsx` 预览 Markdown 时传入。相对路径以文档所在目录为基准、复用 `resolveLink` 的跳出根检查；绝对路径走 Stage 2 的映射；读取用 `client.readFile`，只接受返回 `kind: "image"` 的结果。
6. **聊天的 `loadImage`**：`ConversationStream.tsx` 给已完成的 agent 回复（含 Stored result）传入，路径按 Stage 2 的映射解析，根外直接返回空。
7. **其他调用方**：`CommandResultModal.tsx` 不传 `loadImage`，因此只显示占位（内容是命令输出和 JSON，不依赖图片）。

**完成定义**：04 的 I 组用例通过；网络面板里看不到任何自动发出的远程图片请求；切换文件和会话后没有遗留的 ObjectURL。

### Stage 4：图片需求追加（A7 改定、A8、A9）

> Stage 1–3 已在工作区实现（未提交）。本 Stage 是 2026-11-29 追加的图片需求，本节和 Stage 3 不一致的地方，以本节为准。

**目标**：模型知道对话能插图；对话里的本地图和网络图都直接显示；TUI 里图片地址不丢。

**改动**

1. **提示词**
   - `primary/base.md`：在 `## File links` 之后加 [00 §3.2](00-discussion.md#32-a8-定稿提示词) 的 `## Images` 小节，原文照抄。
   - 跑 `prompt:generate`；`prompt-assets.unit.test.ts` 补一条对新小节的断言。子代理提示词不改。
2. **远程图开关**
   - `MarkdownBlock` 加可选属性 `remoteImages`（默认关）。
   - 远程图单独用一个 effect，依赖 `[html, remoteImages]`；现有的本地图 effect 依赖 `[html, loadImage, remoteImages]`，打开 `remoteImages` 时跳过远程占位。分开是因为 `loadImage` 引用会变，合在一起要么远程图反复重建，要么丢掉失败回退。
   - 打开时，`http(s)` 占位换成 `img`。`referrerpolicy="no-referrer"`、`loading="lazy"`、`decoding="async"`、`alt` 和 `error` 监听都要在设置 `src` 之前挂好。
   - 加载失败时换回占位，复用现在的远程占位处理（替代文字和域名，点击在新标签页打开原图），抽成一个函数两边共用。
   - `cancel` 时摘掉监听并换回占位，保证 StrictMode 下重跑结果一致。
   - `data:`、`file:` 行为不变。清理规则不变：`img` 仍在清理时整个禁掉，页面上的 `img` 只由补图代码在清理之后创建，所以原始 HTML 里的 `<img>` 仍不会加载。
   - 同步改 `markdown-images.ts` 头部和渲染器图片钩子里“远程图不会自动加载”的注释。
3. **谁打开开关**：`MessageRow.tsx` 的 `MessagePart` 传 `remoteImages={props.rich}`（只有 agent 回复为真，压缩摘要为假）；`fromParent` 任务的 `MarkdownBlock` 和 `SubagentConversationBody.tsx` 的 Stored result 直接打开。`FileViewer.tsx`、`CommandResultModal.tsx` 不传。用户自己的消息不走 Markdown，不受影响。
4. **流式回复**：不改，图片仍是文字占位。
5. **样式**：加规则 `.ohb-stream .ohb-markdown img { max-height: 360px; max-width: min(100%, 480px); width: auto; }`，大图等比缩小，小图保持原大小，不加边框和底色。`.ohb-stream` 是 `ConversationStream` 的滚动容器，Files 预览不受影响。
6. **贴底滚动**：不用改。现有的 `ResizeObserver` 在图片撑高页面时会自己贴底。
7. **TUI**（`packages/ohbaby-cli/src/tui/render/markdown.ts`）
   - `mdToAnsi` 给 pi-tui 的 `Markdown` 传公开选项 `transform`，在解析前把行内图片写法改成 `替代文字 (地址)`；没有替代文字就只写地址。
   - 地址统一用行内代码包起来，网络地址和本地路径一个规则。这样不用转义（实测反斜杠转义的 `\(`、`\[` 会原样显示），带空格的网址不会断开，带链接的图片也不会出现嵌套超链接。代价是网络地址不是可点的终端超链接，改动前这里本来也只显示替代文字。
   - 认得的写法：`![alt](地址)`，地址可带尖括号、一层成对括号和标题。认不出就原样保留：引用式 `![a][ref]`、alt 里带方括号、地址里带反引号、转义的 `\![`、流式半截写法。
   - 不改写的区域：行内代码（任意个反引号）、围栏代码块（反引号或 `~~~`，包括列表和引用里的、还没闭合的）。缩进式代码块不识别，里面的图片写法会被改写。
   - `data:` 图片保持原样（只显示替代文字）。
   - 不改 pi-tui，不加依赖。`-p` 无界面输出打印原始 Markdown，不用改。

**完成定义**：04 的 P6、R 组、T 组用例通过；对话里能看到网络图且请求不带 Referer；Files 预览和命令结果弹窗的网络面板里仍没有远程图片请求；TUI 里能看到图片地址。

## 2.4 按包和目录的改动面

| 包或目录 | 新增 | 修改 | 删除 | 说明 |
|---|---|---|---|---|
| `packages/ohbaby-agent/src/core/system-prompt/prompts/primary/` | — | `base.md`、`tasks/plan.md` | — | Stage 1、4 |
| `packages/ohbaby-agent/src/core/system-prompt/prompts/` | — | `templates.generated.ts`（脚本生成） | — | Stage 1、4 |
| `apps/ohbaby-web/src/ui/shared/` | `markdown-images.ts`（图片补全） | `markdown-renderer.ts`、`markdown-stream.ts`、`MarkdownBlock.tsx`、`CopyButton.tsx`（复制后显示 “Copied”），以及 Markdown 样式 | `MarkdownBlock` 的 `media` 属性 | Stage 2、3、4 |
| `apps/ohbaby-web/src/ui/side-panel/files/` | 路径解析模块 | `files-store.ts`、`files-tab.ts`、`use-files-panel.ts`、`FileViewer.tsx`、`files.css` | — | Stage 2、3 |
| `apps/ohbaby-web/src/ui/conversation/` | — | `ConversationStream.tsx`、`MessageRow.tsx`（透传 `fileLinks`、`loadImage`，打开 `remoteImages`） | — | Stage 2、3、4 |
| `apps/ohbaby-web/src/ui/session/` | — | `SubagentConversationBody.tsx` | — | Stage 2、3、4 |
| `apps/ohbaby-web/src/ui/side-chat/` | — | — | — | 不动：`SideChatPage` 复用 `ConversationStream`，接线随之生效；若实施时发现需要透传范围，只改 `SideChatPage.tsx` |
| `apps/ohbaby-web/src/ui/styles/` | — | `tokens.css`（行高亮颜色） | — | Stage 2 |
| `packages/ohbaby-agent/src/core/system-prompt/__tests__/` | — | `prompt-assets.unit.test.ts` | — | Stage 1、4 |
| `apps/ohbaby-web/src/ui/shell/` | — | `AppController.tsx`（提供解析与读图所需的 context） | — | Stage 2、3 |
| `docs/ohbaby-web/2026-11-27-dual-workspace-files/` | — | `04-interaction-states.md`（Markdown 预览一行：允许同根本地图片、远程图片显示占位、新增“根外”状态）；`06-data-api-state.md`（`openFile` 的 Web 端可选 `line`）；`03-ui-layout-style.md`、`08-test-acceptance.md`（图片表述同步） | — | 权威设计文档同步 |
| `packages/ohbaby-cli/src/tui/render/` | — | `markdown.ts` | — | Stage 4 |
| `packages/ohbaby-sdk`、`packages/ohbaby-server` | — | — | — | 不动 |

## 2.5 API、协议与兼容

- **SDK 和服务端协议不变**。`FileRoot`、`FileRef`、Files HTTP 接口都不改。
- **`MarkdownBlock` 的属性变化**是仓库内部接口：删除 `media`，新增 `fileLinks`、`loadImage`。现有调用方只有 `FileViewer`、`MessageRow`、`SubagentConversationBody`、`CommandResultModal`，一并修改。Stage 4 再加可选的 `remoteImages`，默认关。
- **旧消息兼容**：历史回复里的相对路径、只写文件名的引用，按 A2 的兜底规则解析；历史回复里的远程图片在对话里仍然自动显示（和基线一致），打开旧会话也会发请求；在 Files 预览和命令结果弹窗里是占位。
- **提示词变化**只影响新回复，没有数据迁移。

## 2.6 风险与回滚

| 风险 | 表现 | 缓解 | 回滚 |
|---|---|---|---|
| 渲染器钩子误伤 | 普通代码（如 `a/b`、`process.env`、`v1.2`）被当成路径 | 反引号规则要求整段就是路径且最后一段是认得的文件名，单测覆盖反例；常见框架名和成员写法列成排除清单，清单之外的同类写法仍会误判，点了只在 Files 里提示 | 关掉 `fileLinks` 开关 |
| 清理规则收紧后漏网 | 原始 HTML 绕过钩子带出 `src` | 统一清理函数用 `FORBID_ATTR` 兜底，测试覆盖原始 HTML 和流式两条路径 | 回退清理函数 |
| 前端映射不认软链接 | macOS 的 `/var` 与 `/private/var`、软链接打开的工作区，路径前缀对不上 | 按“根外”处理，用户能复制路径；记录为已知限制 | 无需回滚 |
| ObjectURL 泄漏 | 长时间浏览文档后内存上涨 | 释放责任只放在一方；测试断言卸载和切换时释放 | 回退 Stage 3 |
| 点 Sidechat 里的链接后右栏切走 | 用户要切回 Sidechat 标签 | 符合 00 的“Sidechat 标签保留”；记录为已知体验 | 无需回滚 |
| 模型不遵守新提示词 | 仍写相对路径或裸文件名 | A2 兜底解析；反引号兜底识别 | 回退 Stage 1 的两个 `.md` 文件并重新生成 |
| 提示词注入用图片网址外泄数据（已接受） | 回复一渲染就向外部网址发请求，网址里可能带敏感内容 | 只能降低暴露面：`no-referrer`、提示词要求不猜网址。两者都挡不住注入 | 去掉对话区的 `remoteImages`，回到占位 |
| TUI 改写误伤 | 缩进式代码块里的图片写法被改写 | 只影响显示；复制原文用 Web 或导出 | 去掉 `transform` |

四个 Stage 各自独立提交，可以单独回退。

## 2.7 与 00 边界对齐检查

| 00 决策 | 本文落点 |
|---|---|
| A1 可点写法 | Stage 2 第 3 项 |
| A2 路径解析 | Stage 2 第 1、2 项 |
| A3 提示词 | Stage 1 |
| A4 点击打开、行号、样式 | Stage 2 第 3–6、8 项 |
| A5 打不开 | Stage 2 第 7 项 |
| A6 Files 图片 | Stage 3 第 1–3、5 项 |
| A7 聊天图片与远程图片 | Stage 3 第 1–4、6–7 项；Stage 4 第 2–6 项 |
| A8 插图提示词 | Stage 4 第 1 项 |
| A9 TUI 图片 | Stage 4 第 7 项 |
| 以 Web 为主，TUI 只改图片显示；不改协议和服务端 | 2.4、2.5 |

## 2.8 不在本轮

| 项 | 去向 |
|---|---|
| Files 打开任意文件夹、根外文件的“打开所在文件夹” | 议题 B |
| TUI 里文件链接可点（放行 `file://` 超链接） | 候选，未登记议题 |
| 给每轮回复记录工作区 | 不做（A3 已选绝对路径） |
| 裸路径识别、列号定位、行号范围 | 不做 |
| SVG 图片、点击图片放大或在 Files 打开、相邻图片排成画廊 | 不做 |
| TUI 用终端图片协议渲染图片 | 不做 |
| `/tmp` 等两个根以外的本地图片 | 不做，属于议题 B |
| 图片文件内容变化后自动刷新 | 不做，重新打开即可 |

以上都不构成本轮内的新 `improve-N`。
