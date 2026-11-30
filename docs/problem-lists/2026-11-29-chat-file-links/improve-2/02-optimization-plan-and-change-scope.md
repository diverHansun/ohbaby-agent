# 2. 优化方案与改动面

> 本文是交给实施会话的契约：按 Stage 实施，按 [04](04-test-and-acceptance.md) 自测。决策来源见 [00](00-discussion.md)，现状见 [01](01-problem-analysis-and-current-state.md)。

## 2.1 方案总览

一句话：**在“读一个文件”的几个入口上，多接受一种地址：绝对路径**。服务端把绝对路径换算成“文件所在目录 + 文件名”，交给现有的读取和打开逻辑。前端只在预览、图片、下载、外部打开这几处认识这种地址，文件树、列目录、文件监听都不碰。

```mermaid
flowchart LR
  subgraph Web
    C[聊天链接 / 图片] --> R[resolveFileRefTarget]
    D[Files 文档里跑出根的相对链接 / 图片] --> A[按文档所在绝对目录拼出绝对路径] --> R
    R -->|in-root| P1["预览 { root, path }"]
    R -->|outside，scope 已就绪| P2["预览 { root: 'host', path: 绝对路径 }"]
    R -->|scope 读取失败| O[原说明页]
  end
  P1 --> S1["/files/content?root&path"]
  P2 --> S2["/files/content?absolutePath"]
  subgraph Server
    S2 --> G{本机地址?}
    G -->|否| E[403 EXTERNAL_OPEN_LOOPBACK_ONLY]
    G -->|是| H["resolveHostFile：realpath → 临时根 + 文件名"]
    H --> RP[readPreview / openDownload / ExternalOpenService]
    S1 --> RP
  end
```

## 2.2 设计决策表

| 决策 | 内容 | 来源 |
|---|---|---|
| 地址形式 | 协议层不动 `FileRoot`。`/files/content`（查询参数）和 `/files/open`（请求体）加可选的 `absolutePath`，与 `root`/`path` 二选一 | 00 C1 |
| 服务端换算 | 新增 `resolveHostFile(absolutePath)`：`realpath` 跟随软链接，得到 `{ root: { kind: "host", path: 所在目录, followLinks: false }, relative: 文件名 }`。之后完全走现有 `readPreview` / `openDownload` / `resolveEntry` | 00 B2、C1 |
| 本机地址判断 | 只有 `deps.allowExternalOpen` 为真时接受 `absolutePath`，否则返回 403 `EXTERNAL_OPEN_LOOPBACK_ONLY`。复用现有错误码 | 00 B4 |
| 只开文件 | `absolutePath` 指向目录时按 `FILE_NOT_FOUND`（“Not a regular file”）处理，和根内读目录一致；`/files/open` 同样拒绝目录 | 00 B1 |
| 鉴权与会话 | 根外读取照旧经过 `authorizePromptMutation` 和 `access()`（会话绑定、`fileGeneration`），只是不调 `rootFor` | 01 §1.6 |
| 前端地址 | 只在 Web 内部新增 `PreviewRoot = FileRoot \| "host"`。`root: "host"` 时 `path` 是绝对路径。只有预览、图片读取、下载、外部打开接受它；`FileRoot` 的其他使用处不变 | 00 C1、C2 |
| 预览不依赖列目录 | 根内预览要先读所在目录（判断死链、Windows 拼写、找不到时向上走）。`"host"` 预览跳过这些，直接读文件 | 00 B1，审查发现 |
| 标签 | scope 已就绪且解析为 `outside` → `withOpenedFile`，`preview.root` 为 `"host"`。`outside` 字段只留给 scope 读取失败的情况 | 00 C2，01 §1.3.2 |
| “Open in” 入口 | 现在 “Open in” 只在文件树行的菜单里（`FilesView.tsx` 的 `FileMenu`），预览区没有。预览头部加一个按钮，根内、根外都有，打开的是同一个 `FileMenu`，不另写菜单，见 Stage 2 第 6 条 | 00 B3 |
| 非本机地址 | 读取返回 `EXTERNAL_OPEN_LOOPBACK_ONLY` 时，预览区显示原 `OutsideViewer` 的说明和 “Copy path”。Web 页面只在本机地址提供，这条是防御性的，正常用不到 | 00 B4、C4 |
| 刷新 | `"host"` 预览不进文件监听；窗口重新获得焦点、切回浏览器标签时（`refreshVisible`）重读；再点同一个根外链接时也重读 | 00 C3 |
| 文档里的链接和图片 | 保留 `resolveLink`。只在它因 `..` 跑出根而返回空，或文档本身是根外文件时，才拼出绝对路径，交给 `resolveFileRefTarget`：落在根内按根内打开，否则按 `"host"` 打开 | 00 C2 第 4 条、C5 |

## 2.3 分阶段实施

### Stage 1：服务端与协议（B2、B4、C1、C4）

1. **SDK 协议**（`packages/ohbaby-sdk/src/contract/files.ts`）
   - `FileOpenRequest` 改为两种形状的联合：`{ root, path, target }` 或 `{ absolutePath, target }`。这个类型目前服务端和 Web 都没直接引用，改它主要是让协议文档和代码一致。
   - 注释写明 `absolutePath` 只在 daemon 绑定本机地址时可用，只指向文件。
2. **路径换算**（`packages/ohbaby-server/src/files/path-guard.ts`）
   - `ResolvedRoot.kind` 放宽为 `FileRoot | "host"`（仅服务端内部，现有代码不读这个字段）。
   - 新增 `parseAbsolutePath(value)`，不合法一律 `INVALID_FILE_PATH`：
     - 必须是字符串、不含 NUL、`path.isAbsolute` 为真。
     - 按 `/` 和 `\` 切段后，不能有 `.`、`..` 段。不用“规整后不变”来判断，因为 Web 发来的 Windows 路径是 `C:/x/y`，规整后会变成 `C:\x\y`。
     - 拒绝 UNC 和设备路径：以 `\\`、`//`、`\\?\`、`\\.\` 开头的一律不接受。否则 Windows 上 `realpath` 会去连网络共享。
     - Windows 上要求带盘符。
   - 新增 `resolveHostFile(absolutePath)`：`fs.realpath` 后返回 `{ root: { kind: "host", path: path.dirname(real), followLinks: false }, relative: path.basename(real) }`。文件不存在、无权限按现有 `rethrowFileError` 映射。
   - `followLinks: false` 是有意的：路径已经是真实路径，再有链接只可能是被替换了，按现有逻辑拒绝。macOS 的 `/tmp` → `/private/tmp` 在 `realpath` 时已经展开，不受影响。
3. **读内容接口**（`routes/files.ts` 的 `GET /files/content`）
   - 带 `absolutePath` 时：同时带 `root` 或 `path` → `INVALID_FILE_PATH`；`deps.allowExternalOpen` 为假 → 403 `EXTERNAL_OPEN_LOOPBACK_ONLY`；否则在 `access()` 里用 `resolveHostFile` 代替 `rootFor` + `parseRelativePath`，其余（预览、图片、`download=1`、响应头）不变。
   - 返回的 `FileContentResult.path` 是文件名，前端不要用它当地址。下载文件名取真实路径的文件名。
4. **外部打开接口**（`POST /files/open`）
   - 请求体带 `absolutePath` 时同样二选一校验，用 `resolveHostFile` 得到根和文件名，走现有的 `resolveEntry`、`beforeSpawn` 复查。是目录就拒绝。
5. 列目录、`/files/watch`、`/files/scope` 不接受 `absolutePath`，保持原样。

### Stage 2：前端读取与打开（B1、B3、B5、C2、C3、C4、C5）

1. **类型与请求链**
   - Web 内部新增 `PreviewRoot`（放在 `files-tab.ts` 或 `file-paths.ts`）。命名避开 `file-paths.ts` 已有的 `absolutePath()` 函数。
   - 请求链上三层都要接受 `"host"`：`api/daemon/session-files.ts` 的 `FileRequest.root`、`api/daemon/client.ts` 里的请求映射（约第 416–495 行）、`api/daemon/http.ts` 的 `readFileContent`、`downloadFile`、`openFile`。`root === "host"` 时发 `absolutePath`，否则照旧发 `root` + `path`。
2. **FilesStore 与面板**
   - `files-store.ts` 的 `preview`、`loadPreview`、`readImage` 接受 `PreviewRoot`；缓存键 `host:<绝对路径>`，与根内键不冲突。
   - 下载和外部打开不走 FilesStore，而是 `use-files-panel.ts` 直接调 `api`（`EntryRef`，约第 132、353、410 行）。`EntryRef.root` 同样放宽为 `PreviewRoot`。
   - `files-tab.ts` 的 `watchTargets` 跳过 `"host"` 预览。
   - `EXTERNAL_OPEN_LOOPBACK_ONLY` 映射成一个预览错误状态（如 `error: "local-only"`）。
3. **打开**（`use-files-panel.ts` 的 `openTarget`）
   - scope 读取失败（`!scope`）→ 仍走 `openOutside`，显示说明页，不发读文件请求。
   - scope 已就绪、解析结果是 `outside` → `openFile({ root: "host", path, line })`。
   - 同一个 `"host"` 文件再次打开时，静默重读一次（`loadPreview(..., { silent: true })`）。
4. **“host” 预览绕开列目录**。根内预览依赖所在目录的列表，下面五处要对 `"host"` 跳过：
   - `FilesView.tsx` 约第 149–151 行：未绑项目时只显示 `session` 预览的过滤，要放行 `"host"`。
   - `FilesView.tsx` 约第 230–236 行：读预览前先 `loadDirectory` 所在目录，`"host"` 直接 `loadPreview`。
   - `FilesView.tsx` 约第 153 行的 `previewEntry` 和约第 87 行的 `listedWindowsPath`：`"host"` 不查列表。
   - `files-store.ts` 约第 596–602 行的 `previewFailed`：`FILE_NOT_FOUND` 后向上读父目录，`"host"` 不读。
5. **标签与视图**（`files-tab.ts`、`FilesView.tsx`、`FileViewer.tsx`）
   - `FilesTabState.preview.root` 类型改为 `PreviewRoot`。`withOpenedFile` 遇到 `"host"` 时不改 `root`、不展开目录、不选中文件树条目。
   - `FileViewer` 预览 `"host"` 文件时：头部不用面包屑（现在按 `/` 切 `path`，约第 398 行），改为显示完整绝对路径，可选中，不截断；行号、Markdown 源码视图切换照旧；“Download” 照常显示。
   - `"host"` 预览读到 `FILE_NOT_FOUND` 时，说明写“文件不存在，或者不是文件”，并提供 “Copy path”。不用根内的 “This file was moved or deleted.”，因为根外没有“移走”的上下文，也可能是目录。
   - 错误状态 `local-only` 渲染原 `OutsideViewer` 的说明和 “Copy path”。
6. **预览头部的菜单按钮**（00 B3）。原则：复用，不重复做。
   - `FileViewer` 头部现有图标按钮旁加一个图标按钮（`IconButton`），点开的就是文件树右键用的同一个 `FileMenu`：同一组 “Open in”，同一组复制项，同一个 `onOpenIn`、`onCopy` 回调。
   - 菜单状态也复用：按钮只是以自己为锚点，设置 `FilesView` 里已有的 `menu` 状态，不在 `FileViewer` 里另存一份。
   - `FileMenu` 现在要 `DirectoryEntry` 和 `rootPath` 才能算出复制项。为了让根外文件也能用，把它的输入收窄为真正用到的三样：文件名、绝对路径、根内相对路径（可选）。树行照旧从 `entry` 和 `rootPath` 算出来传入；根外文件不传相对路径，菜单里就不显示 “Relative path”。
   - 根内和根外预览都显示这个按钮。`/v1/files/open-targets` 没有可用应用时，菜单里不显示 “Open in” 那一组，与文件树一致。
7. **聊天图片**（`use-files-panel.ts` 的 `loadImage`）
   - `resolveFileRefTarget` 结果是 `outside` → `store.readImage("host", path)`。失败（包括非本机地址）返回 `undefined`，显示占位。格式和大小限制沿用 improve-1 A6。主会话、Sidechat、子代理对话共用这个函数。
8. **Files 文档里的链接和图片**（`FileViewer.tsx` 的 `useMarkdownLinks`、`loadImage`）
   - 根内文档：先照旧用 `resolveLink`。它返回空、且原因是 `..` 跑出根时，用列表里的根路径（`absolutePath(rootPath, 文档目录)`，按 06 §5 不用 scope 的 `workspaceDirectory`）拼出绝对路径，交给 `resolveFileRefTarget`。
   - `"host"` 文档：用它自己的目录拼出绝对路径，再交给 `resolveFileRefTarget`。
   - 拼接规则写成一个纯函数，处理 `?`、`#` 截断和解码（沿用 `resolveLink` 的规则）；`http(s)`、`mailto`、页内锚点、以 `/` 结尾的目录返回空；以 `\` 开头的根相对写法和 UNC 写法返回空。
   - 文档里直接写绝对路径的图片：`loadImage` 现在已经对绝对路径走 `resolveFileRefTarget`，根内照旧读；结果是 `outside` 时改为按 `"host"` 读，与聊天图片（B5）一致。
   - 文档里直接写绝对路径的链接，行为不变（见 §2.8）。

### Stage 3：文档同步

- 服务端协议：[dfd-interface.md](../../../ohbaby-server/dual-workspace-files/dfd-interface.md)、[data-model.md](../../../ohbaby-server/dual-workspace-files/data-model.md) 补 `absolutePath` 参数、本机地址限制和错误码。
- 前端设计：[04-interaction-states.md](../../../ohbaby-web/2026-11-27-dual-workspace-files/04-interaction-states.md)、[06-data-api-state.md](../../../ohbaby-web/2026-11-27-dual-workspace-files/06-data-api-state.md)、[08-test-acceptance.md](../../../ohbaby-web/2026-11-27-dual-workspace-files/08-test-acceptance.md) 里关于根外文件“只显示说明”的描述改为本轮行为，并补上预览头部的 “Open in”。
- improve-1 的文档不改正文。本议题 README 的轮次地图已说明 improve-2 修改了 A5 第 4 条和 A7 第 1 条。

## 2.4 按包和目录的改动面

| 包 / 目录 | 改动 |
|---|---|
| `packages/ohbaby-sdk/src/contract/files.ts` | `FileOpenRequest` 联合类型 |
| `packages/ohbaby-server/src/files/path-guard.ts` | `ResolvedRoot.kind` 放宽，新增 `parseAbsolutePath`、`resolveHostFile` |
| `packages/ohbaby-server/src/protocols/web/routes/files.ts` | `/files/content`、`/files/open` 接受 `absolutePath` |
| `apps/ohbaby-web/src/api/daemon/` | `session-files.ts`、`client.ts`、`http.ts` 的请求链接受 `"host"` |
| `apps/ohbaby-web/src/ui/side-panel/files/` | `files-store.ts`、`files-tab.ts`、`use-files-panel.ts`、`FilesView.tsx`、`FileViewer.tsx`、`FileMenu.tsx`（输入收窄）、`file-paths.ts`（新纯函数） |
| `docs/ohbaby-server/dual-workspace-files/`、`docs/ohbaby-web/2026-11-27-dual-workspace-files/` | Stage 3 文档同步 |

不改：`ohbaby-agent`、TUI、`FileRoot`、列目录与监听接口、`file-browser.ts`、`ExternalOpenService`。

## 2.5 API、协议与兼容

- 新参数是可选的，旧客户端不受影响；新客户端连旧 daemon 时，旧 daemon 会因缺少 `root` 返回 `INVALID_FILE_PATH`，预览区显示读取失败。Web 和 daemon 一起发布，不另做版本协商。
- 错误码不新增：非本机地址用 `EXTERNAL_OPEN_LOOPBACK_ONLY`（403），路径不合法用 `INVALID_FILE_PATH`，目录和不存在用 `FILE_NOT_FOUND`，无权限用 `FILE_ACCESS_DENIED`。

## 2.6 风险与回滚

| 风险 | 说明 | 应对 |
|---|---|---|
| 持有 token 的本机客户端能读本机用户可读的任何文件 | 00 已接受，与 Codex、Kimi Code、DSH 一致 | 鉴权和会话检查不放松；B4 只接受本机地址 |
| B4 挡不住隧道和反向代理 | `allowExternalOpen` 只看 daemon 绑定的地址。有人用 SSH 隧道或反向代理把本机端口转出去，拿到 token 的远端也能读任意文件。“Open in” 现在已有同样的情况 | 记录为已知限制。token 是这时唯一的门，不在本轮另加防护 |
| 聊天里任意本地图片会自动显示 | 00 B5 已接受；图片只在本机显示，不外发 | 沿用 A6 的格式和大小限制，SVG 仍不加载 |
| Windows UNC 路径触发网络连接 | `realpath` 访问 `\\server\share` 会连 SMB 并带出凭据 | Stage 1 第 2 条在服务端拒绝 UNC 和设备路径，不只依赖前端 |
| 软链接或文件在读取中途被替换 | `realpath` 之后路径被换成链接 | `followLinks: false` 加上 `openVerifiedFile` 的 `O_NOFOLLOW` 和前后比对，与 scratch 根同等严格 |
| `"host"` 漏进文件树、列目录或监听 | 类型放宽后某处误用 | `FileRoot` 本身不改；Stage 2 第 4 条逐处列出依赖列目录的地方；04 每处有用例 |

回滚：Stage 1 和 Stage 2 应一起回退。只回退 Stage 1 时，前端读取会失败；只回退 Stage 2 时，服务端多出的参数无人使用，可以保留。

## 2.7 与 00 边界对齐检查

| 00 项 | 落点 |
|---|---|
| B1 只开文件 | Stage 1 第 3、4 条拒绝目录；Stage 2 第 4、5 条不动文件树 |
| B2 沿用限制 | Stage 1 复用 `readPreview`、`openDownload` |
| B3 Open in | Stage 1 第 4 条；Stage 2 第 6 条 |
| B4 本机地址 | Stage 1 第 3 条；Stage 2 第 2、5 条的 `local-only` 状态 |
| B5 根外图片 | Stage 2 第 7、8 条 |
| C1 协议 | Stage 1 第 1–4 条 |
| C2 预览 | Stage 2 第 4、5 条 |
| C3 刷新 | Stage 2 第 2、3 条 |
| C4 下载与说明页 | Stage 1 第 3 条；Stage 2 第 2、5 条 |
| C5 文档相对链接 | Stage 2 第 8 条 |
| 不做：打开文件夹、对话路径白名单、复用 agent 授权 | 本文没有对应改动 |

## 2.8 不在本轮

- Files 打开任意文件夹、把根外目录加进文件树：议题 B。
- 根外文件的文件监听。
- Files 文档里直接写绝对路径的链接：现在点了没反应，本轮不改。
- TUI 里的链接可点。
