# 1. 问题基线与当前实施状态

> 时间口径：分支 `codex/dual-workspace-files`，基线提交 `5fb4b187`（2026-11-30）。本文只写现状和问题，方案见 [02](02-optimization-plan-and-change-scope.md)。行号是基线快照，定位以符号为准。

## 1.1 问题陈述

1. **聊天里根外的文件看不了。** agent 在 Workspace 和 Session `scratch/` 之外写了文件，聊天里的链接点开后，Files 只显示一页说明和 “Copy path”。agent 能读写的文件，用户反而看不到。
2. **聊天里根外的本地图片只显示占位。** 例如 agent 把图表生成到 `/tmp/chart.png`，回复里插了这张图，用户看到的是占位文字。
3. **根外文件没法用外部应用打开，也没法下载。** “Open in” 和 “Download” 都只接受“根 + 根内路径”。
4. **Files 里 Markdown 文档的相对链接跑出根后点了没反应。** `resolveLink` 遇到 `..` 越过根就返回空，点击被吞掉，也没有任何提示。

问题 1–3 是 improve-1 A5 第 4 条、A7 第 1 条有意留下的限制，问题 4 是 Files 上一轮留下的行为。00 已确认这些限制比主流做法保守太多，本轮放开。

## 1.2 已确认的分界

范围和决策见 [00 §3–§4](00-discussion.md)。要点：只开单个文件，不开目录；不改 `FileRoot`；只在 daemon 绑定本机地址时放开；Web 端。

```mermaid
flowchart LR
  C[聊天链接 / 图片] --> R[resolveFileRefTarget]
  R -->|in-root| O[openFile → FileViewer]
  R -->|outside| X[openOutside → OutsideViewer<br/>只有说明和 Copy path]
  I[聊天图片 loadImage] --> R2[resolveFileRefTarget]
  R2 -->|outside| P[返回空 → 占位]
  M[Files 文档相对链接] --> L[resolveLink]
  L -->|越过根| N[返回空 → 点了没反应]
```

## 1.3 ohbaby-web 现状

### 1.3.1 路径解析

- [file-ref-target.ts](../../../../apps/ohbaby-web/src/ui/side-panel/files/file-ref-target.ts) 的 `resolveFileRefTarget`（约第 309 行）把绝对路径和两个根做前缀匹配，都不匹配时返回 `{ kind: "outside", path, line }`。这一步本身是对的，本轮不改。
- [file-paths.ts](../../../../apps/ohbaby-web/src/ui/side-panel/files/file-paths.ts) 的 `resolveLink`（约第 53 行）只认根内相对路径。以 `/` 开头、带协议、`..` 越过根的链接都返回 `undefined`。

### 1.3.2 打开与标签状态

- [use-files-panel.ts](../../../../apps/ohbaby-web/src/ui/side-panel/files/use-files-panel.ts) 的 `openTarget`（约第 295–315 行）：解析结果是 `outside` 就调 `openOutside`，否则调 `openFile`。scope 读取失败时也走 `openOutside`，这时 `outside.path` 可能是相对路径（如 `src/app.ts`），不能当作根外文件去读。
- [files-tab.ts](../../../../apps/ohbaby-web/src/ui/side-panel/files/files-tab.ts)：标签状态 `FilesTabState` 有 `preview?: { root, path, line, jumpToken }` 和 `outside?: { path, line }` 两个互斥字段。`withOpenedOutside` 清掉 `preview`，设置 `outside`。
- [FilesView.tsx](../../../../apps/ohbaby-web/src/ui/side-panel/files/FilesView.tsx)（约第 276、399 行）：有 `outside` 就渲染 `OutsideViewer`。
- [FileViewer.tsx](../../../../apps/ohbaby-web/src/ui/side-panel/files/FileViewer.tsx) 的 `OutsideViewer`（约第 470 行）：只显示文件名、“This file is outside this chat's Workspace and Session files.”、完整路径和 “Copy path”。不发任何读文件请求。
- 根内预览依赖所在目录的列表：`FilesView.tsx` 约第 230–236 行先读父目录再读预览（用来判断死链）；约第 153 行的 `previewEntry`、约第 87 行的 `listedWindowsPath` 都查列表；`files-store.ts` 约第 596–602 行的 `previewFailed` 遇到 `FILE_NOT_FOUND` 会向上读父目录。另外，未绑项目时，`FilesView.tsx` 约第 149–151 行只显示 `session` 根的预览。
- “Open in” 只在文件树行的右键菜单里（`FilesView.tsx` 约第 473 行的 `FileMenu`）。预览头部只有面包屑（按 `/` 切 `path`，`FileViewer.tsx` 约第 398 行）和下载等图标按钮，没有 “Open in”。
- 预览区没有“重新加载”按钮，只有出错后的 Retry。已有预览状态时再点同一个文件不会重读（`FilesView.tsx` 约第 228 行）。窗口获得焦点、切回浏览器标签时，`use-files-panel.ts` 约第 240 行调 `refreshVisible` 重读可见内容。

### 1.3.3 读取与缓存

- [files-store.ts](../../../../apps/ohbaby-web/src/ui/side-panel/files/files-store.ts)：`preview(root, path)`、`loadPreview(root, path)`、`readImage(root, path, signal)` 都以 `FileRoot` + 根内路径为键。`previews` 是一张以字符串为键的 `Map`，`retainPreviews` 按键回收。
- [http.ts](../../../../apps/ohbaby-web/src/api/daemon/http.ts)：`readFileContent`、`downloadFile`（约第 354–386 行）都把 `root`、`path` 拼进 `/files/content` 的查询参数；`openFile`（约第 406 行）把 `root`、`path`、`target` 放进 `/files/open` 的请求体。

### 1.3.4 图片

- 聊天：`use-files-panel.ts` 的 `loadImage`（约第 328 行）只在 `resolveFileRefTarget` 返回 `in-root` 时读图，否则返回 `undefined`，由 `markdown-images.ts` 显示占位。
- Files 文档预览：`FileViewer.tsx` 的 `loadImage`（约第 258 行）先用 `resolveLink` 按文档目录算相对路径，再对绝对路径走 `resolveFileRefTarget`，同样只读根内。

### 1.3.5 Files 文档里的链接

- `FileViewer.tsx` 的 `useMarkdownLinks`（约第 195 行）：`http`、`mailto` 在新标签页打开；其他链接走 `resolveLink`，有结果才在同一个根里打开，没结果就什么都不做（`preventDefault` 已执行）。

## 1.4 ohbaby-server 现状

- [routes/files.ts](../../../../packages/ohbaby-server/src/protocols/web/routes/files.ts)：
  - `GET /v1/sessions/:id/files/content`（约第 243 行）：`parseRoot` 只接受 `workspace` / `session`，`parseRelativePath` 只接受根内相对路径。经 `access()` 校验会话绑定和 `fileGeneration` 后，用 `rootFor` 解析物理根，再调 `readPreview` 或 `openDownload`。
  - `POST /v1/sessions/:id/files/open`（约第 388 行）：先查 `deps.allowExternalOpen`，再用 `isFileRoot` 和 `parseRelativePath` 校验请求体，`resolveEntry` 后交给 `ExternalOpenService`，并在 `beforeSpawn` 里复查路径没变。
  - `allowExternalOpen` 由 [server.ts](../../../../packages/ohbaby-server/src/runtime/daemon/server.ts)（约第 248、438 行）按 `isLoopbackHost(host)` 计算。
- [path-guard.ts](../../../../packages/ohbaby-server/src/files/path-guard.ts)：
  - `ResolvedRoot { kind: FileRoot; path; followLinks }`。`file-browser.ts` 和 `path-guard.ts` 里都不读 `kind`，它只是标签。
  - `resolveEntry` 逐段走路径；`followLinks` 为真时，软链接只要目标仍在根内就放行。`openVerifiedFile` 用 `O_NOFOLLOW` 打开，并比对打开前后是同一个文件。
- [file-browser.ts](../../../../packages/ohbaby-server/src/files/file-browser.ts)：`readPreview(root, relative, signal)`、`openDownload(root, relative, check, signal)` 只依赖 `ResolvedRoot` 和根内相对路径。大小上限、二进制识别、图片识别都在这里。
- Web 页面只在 daemon 绑定本机地址时提供：[serve.ts](../../../../packages/ohbaby-cli/src/cli/commands/serve.ts) 的 `defaultWebAssetsDirForHost`（约第 52 行）对非本机地址返回 `undefined`，`--web-assets-dir` 配非本机地址会被拒（约第 172 行）。

## 1.5 根因

问题不在读文件的能力，而在**入口只认“根 + 根内路径”这一种地址**：

- 服务端两个接口没有表达“某个绝对路径的文件”的方式。
- 前端标签、缓存、请求全按 `FileRoot` 建键，根外路径进不来，只好走一条单独的 `outside` 分支，而这条分支只有说明。

`readPreview`、`openDownload`、`ExternalOpenService` 本身并不关心根是什么，只要给一个 `ResolvedRoot` 和根内相对路径就能工作。所以放开根外文件不需要新的读取逻辑，只需要在入口处把“绝对路径”换算成“临时根 + 文件名”。

## 1.6 SWE 审视

- **复用而不是新写**：读预览、下载、外部打开、软链接与替换检查都已存在且有测试，本轮应原样复用。
- **改动面要收窄**：`FileRoot` 在列目录、文件监听、根切换、文件树里到处都用，给它加值会让每处都得处理一个它们永远不支持的根（00 C1 已否决）。根外地址只应该出现在“读一个文件”这几个入口上。
- **安全边界不变的部分**：鉴权（`authorizePromptMutation`）、会话绑定和 `fileGeneration`（`access()`）照旧要求，根外读取只是在通过这些检查之后，换一种方式定位文件。
- **新增的暴露面**：持有 token 的客户端可以读本机用户能读的任何文件。这与 Codex、Kimi Code、DSH 一致。B4 只看 daemon 绑定的地址：它挡住了“绑到局域网地址”这种直接暴露，挡不住 SSH 隧道或反向代理把本机端口转出去，这时 token 是唯一的门。“Open in” 现在也是同样的情况。
- **Windows 网络路径**：`path.isAbsolute("\\\\server\\share\\x")` 为真，`realpath` 会去连网络共享。现在只有前端拦 `//`，服务端必须自己拒绝。

## 1.7 测试现状

| 位置 | 覆盖 |
|---|---|
| `apps/ohbaby-web/src/ui/side-panel/files/file-ref-target.unit.test.ts` | 绝对路径映射到根、`outside` 判定 |
| `files-tab.unit.test.ts` | `resolveLink` 对 `..` 越过根返回空（约第 44 行） |
| `FilesView.integration.test.tsx` | L29：根外链接显示说明页和 “Copy path”（约第 732 行）；文档里 `..\..\outside.png`、`\outside.png`、UNC 图片都不读取（约第 379–381 行） |
| `use-files-panel.unit.test.tsx` | L32：scope 读取失败时，连相对路径也落到 `outside`（约第 171 行） |
| `files-store.unit.test.ts` | 预览读取、图片读取 |
| `packages/ohbaby-server/src/app/session-files.integration.test.ts` | `/files/content`、`/files/open` 的根内读取和拒绝 |
| `packages/ohbaby-server/src/files/file-browser.unit.test.ts` | `readPreview`、`openDownload` 的限制 |

现有测试里，“根外只显示说明页”“根外图片显示占位”是被断言的行为，本轮要改写这些断言。
