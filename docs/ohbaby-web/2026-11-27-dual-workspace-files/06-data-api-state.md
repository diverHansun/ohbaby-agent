# 06-data-api-state（数据流、接口映射与状态策略）

> 前置文档：[04-interaction-states.md](04-interaction-states.md) ｜ 后端契约：[dfd-interface.md](../../ohbaby-server/dual-workspace-files/dfd-interface.md)

## 1. 后端接口映射表

Files 的会话路由沿用当前 Web 连接的 `Authorization: Bearer`、`x-ohbaby-directory`、`x-ohbaby-client-id`、`runtimeEpoch` 和 `bindingGeneration`。其中 `x-ohbaby-directory` 将请求送到接入实例，`bindingGeneration` 校验这个客户端当前选中的会话。后台根据该会话的最新项目绑定决定实际文件目录。全局路由 `GET /v1/files/open-targets`、`GET /v1/sessions/:sessionId/archive-impact` 和 `POST /v1/terminals` 沿用各自的契约。

除首次获取代次的 `files/scope` 外，会话 Files 请求（含 `watch`、`open`）还在 query 带上从权威会话元数据取得的 `fileGeneration`。它是 daemon 为根会话签发的不透明值，客户端只比较是否相等。文件响应回显 `X-Ohbaby-File-Generation`（包含下载、图片，CORS 暴露此头），目录与内容预览 JSON、`files.changed` 也带 `fileGeneration`。前端应用成功响应前，核对请求发起时的代次、响应回显的代次和当前代次。错误响应按请求发起时的代次处理，避免旧 404 清掉新预览。

预览、图片读取、下载和外部打开使用同一种文件地址。根内文件发送 `root` 和 `path`，根外文件只发送 `absolutePath`。根外请求同样需要会话绑定和文件代次，且 daemon 必须绑定本机回环地址。前端保留用户打开的绝对路径，作为预览与复制的地址。

| 前端动作 / 场景 | 调用接口 | 关键参数 / 负载 | 返回处理 |
|---|---|---|---|
| 首次打开、重连或收到搬家通知 | `GET /v1/sessions/:id/active-owner`（全局） | Bearer 和会话 ID | 读取文件代次，按 `activeRun` 恢复旧任务，按 `nextDirectory` 发起下一轮。单工作区嵌入服务使用已绑定客户端的 `GET /v1/sessions/:id/files/scope` 获取文件上下文。 |
| 其他窗口移动了当前会话 | 既有 `GET /v1/events` | `files.scope-changed { sessionId, workspaceDirectory, fileGeneration, timestamp }` | 重读当前快照。该帧无序号，断线后也要主动重读。 |
| 展开根目录或任意子目录 | `GET /v1/sessions/:sessionId/files` | `root: "workspace" \| "session"`，`dir: string` + 会话绑定参数 | 写入 `AppController` 共享目录缓存 `Map<sessionId+fileGeneration+root+dir, DirectoryState>`（带作用域票据防旧响应回写），读取 `workspaceBound` 决定显示根目录下拉还是 `Session files` 标题；下拉里的项目名见 §6.2 |
| 预览文件内容或读取图片 | `GET /v1/sessions/:sessionId/files/content` | 文件地址（`root` 和 `path`，或 `absolutePath`）与会话绑定参数 | `application/json` 解析 `FileContentResult`（`text` 含 SVG/HTML、`binary`、`too-large`）。`image/*` 仅限按魔数识别的栅格图，经认证 `fetch` 取得 Blob，从响应头读 `X-Ohbaby-File-Size` 和 `X-Ohbaby-File-Mtime`。新 Blob 到达后再替换并释放旧 `ObjectURL`。切换文件时取消旧请求 |
| 下载文件 | `GET /v1/sessions/:sessionId/files/content` | 文件地址、`download=1` 和会话绑定参数 | 走认证 `fetch`，**仅在响应体完整、客户端绑定和文件代次仍有效时**创建 `Blob → ObjectURL → 编程触发 <a download>` 并及时 `revokeObjectURL`（绝不把 Bearer 放进 URL）；超过 `200 MiB` 时后端返回 `413 DOWNLOAD_TOO_LARGE`，按 §3 处理 |
| 同步实时监听集合 | `PUT /v1/sessions/:sessionId/files/watch` | Header `x-ohbaby-client-id` + 会话绑定参数；Body `{ revision, watches }`（正安全整数 `revision`；前端按优先级硬截断至 64 条） | 同步当前可见激活 `Files` Tab 的目录集合；返回 `{ activeCount, skippedMissing, rejected }`：记录 `skippedMissing` 以便后续重武装，按条目处理 `rejected`（如 `WORKSPACE_NOT_BOUND` 触发工作区态同步、`FILE_NOT_FOUND` 移除已删节点） |
| 接收实时目录失效通知 | 既有 `GET /v1/events` SSE | 顶层临时性事件 `files.changed { sessionId, root, dir, fileGeneration, timestamp }`（需在 `client-sync.ts` 新增 `case "files.changed"` 与 `BrowserDaemonClient.subscribeFileChanges()`） | 先核对根会话与文件代次，匹配且命中当前激活 Tab 已展开目录时静默重拉该 `dir`；命中当前预览文件父目录时**直接重读当前预览文件**（以内容接口 404 判删，避免同大小同 mtime 替换或父目录截断漏刷） |
| 查询本机可用编辑器 | `GET /v1/files/open-targets`（Daemon 全局） | Bearer 和本机回环监听（无需 `x-ohbaby-directory`） | 前端缓存 `ExternalOpenCapabilities`，有效期 60 秒。文件树和预览头部共用一个菜单，按可用编辑器与 `revealLabel` 显示 `Open in` 项。没有可用项时隐藏整组，错误处理见 §3 |
| 外部打开或定位文件 | `POST /v1/sessions/:sessionId/files/open` | Bearer、本机回环监听和会话绑定参数。请求体使用 `{ root, path, target }` 或 `{ absolutePath, target }` | 成功静默完成；失败经 `pushError` 在 `Notice` 里说明（`OPEN_TARGET_UNAVAILABLE` 同时失效编辑器缓存）。菜单里文件管理器的名字由 `platform` 决定（`darwin` → Finder，`win32` → Explorer，其他 → File Manager），`revealLabel` 只用来判断显不显示 |
| 归档永久删除前文件数（Stage 1） | `GET /v1/sessions/:sessionId/archive-impact`（Daemon 全局） | Bearer + 路径参数 `sessionId`（已归档普通根） | 弹窗处理加载中/请求失败兜底（退回通用提示）/ 0 文件不提文件，有文件时展示“统计时包含 N 个会话文件” |
| 终端创建（Stage 1 联动） | `POST /v1/terminals`（Daemon 全局） | `{ cols, rows, sessionId? }`（`sessionId` 优先于 `x-ohbaby-directory`） | 传入当前活动根 `sessionId`，由服务端安全准备 `scratch/` 或落到工作区；创建成功后如当前有 `skippedMissing` 则触发一次 watch 重同步 |

## 2. 前端状态模型

### 2.1 `SidePanel` Tab 状态扩展（`side-pages.ts`）

> **关键源码约束**：`SidePanel.tsx` 仅渲染当前激活 Tab（`props.renderPage(active)`），且 `AppController.tsx` 在收起侧栏时会整体卸载 `<SidePanel />`。因此不能把展开目录和窄栏视图仅放组件内部 state。

```ts
type PreviewRoot = FileRoot | "host";

export interface FilesTabState {
  /** 当前展示的根；会话无 workspaceDirectory 时强制按 "session" 处理 */
  readonly root?: FileRoot;
  /** host 用绝对路径，workspace 和 session 用根内相对路径 */
  readonly preview?: {
    readonly root: PreviewRoot;
    readonly path: string;
    readonly line?: number;
    readonly jumpToken?: number;
  };
  /** 读取会话文件上下文失败时显示路径说明，与 preview 互斥 */
  readonly outside?: { readonly path: string; readonly line?: number };
  /** 从聊天链接定位到的根内目录 */
  readonly selectedFolder?: { readonly root: FileRoot; readonly path: string };
  /** 按 root 分开保存已展开目录，切 Tab 或收起侧栏再打开时不丢失 */
  readonly expandedByRoot?: {
    readonly workspace?: readonly string[];
    readonly session?: readonly string[];
  };
  /** 宽栏下右侧文件树是否展开（默认 true） */
  readonly treeOpen?: boolean;
  /** 窄栏单栏模式下当前停留视图，供宽窄切换无损恢复 */
  readonly narrowView?: "tree" | "preview";
}
```

- 保持既有约定：`files` Tab 为 `sessionScoped: true`，切换不同根会话时自动重置；同时顺手更新 `side-pages.ts` 中 `files` 的描述文案（原 “Open files this chat saved” 改为双工作区描述）。
- `"host"` 仅用于 Web 的预览和单文件请求。缓存键是 `host:<绝对路径>`。读根外文件时直接请求内容，文件树、目录缓存、根切换和监听仍使用 `FileRoot`。
- `side-panel-preference.ts` 存储 key 升级至 v2，将新用户默认宽度提高至 `600 px`、最大宽度放宽至 `960 px`（同步更新 `aria-valuemax=960`），**不做按 Tab 自动改宽**以免污染用户偏好；`< 560 px` 断点通过 `ResizeObserver` 测量 `.ohb-side-panel-page` 实际渲染宽度判定。

### 2.2 目录缓存和监听协调器放在 `AppController`

将**目录缓存**（按 `(sessionId, fileGeneration, root, dir)` 共享）与 **`FileWatchCoordinator`** 整体提升到长期挂载的 **`AppController`** 层：

1. **Move 事务提交即刻失效旧工作区缓存**：Move 或 Remove 成功后，从最新会话元数据取得文件代次。如果操作来自另一个窗口，原网页经当前 SSE 收到该会话的文件上下文变更提示，随即读取最新元数据并按新代次重新订阅。即使新目录没有文件变化，面板也会切换；断线错过提示时，重连先同步会话元数据。丢弃旧代次的响应和事件，中止尚在进行的文件请求，释放旧工作区的 Blob、预览和展开状态；普通切换 `Files` Tab 则保留当前代次的缓存。即使 A→B→A 两次搬家后目录名又变回 A，第一次访问 A 的结果也不能写回。
2. **只监听“侧栏打开且当前激活的是 `Files` Tab”这一个 Tab**：
   - 收集下列来源，按优先级去重并截断至 64 条。
     1. 当前激活 `root` 的根目录 `""`。
     2. 当前根内预览文件的父目录 `dirname(preview.path)`（归属 `preview.root`）。根目录下的文件用 `""`。根外预览不产生监听目标。
     3. 当前激活 `root` 中按路径深度由浅到深的已展开目录 `dir`。
   - 切到非 `Files` Tab 或收起 `SidePanel` 时发送空集合释放后端监听；切回某个后台 `Files` Tab 时，可先渲染 `AppController` 缓存避免白屏，同时读取当前目录与预览。
3. **普通读取与监听独立，监听就绪后补读一次**：
   - 首次展开、切回后台 Tab、`connectionState` 变回 `live`（SSE 重连）、收到 `resync-required`、或实际换用新的客户端连接时：直接读取已展开目录与当前预览，同时接收事件并提交带正安全整数 `revision` 的 `PUT /files/watch`。即使监听失败或挂起，用户仍可浏览。当前监听就绪后自动补读一次；先发的旧读取迟到时丢弃。若补读期间收到变更事件，再更新对应内容。
   - 每次变化附带单调递增正安全整数 `revision` 串行发送（带 `AbortController`）。`revision` 表示同一次客户端绑定、同一根会话和同一文件代次内监听清单的提交顺序，同号同内容可安全重发。对响应中的 `skippedMissing`（尚未创建的 `scratch/` 根）在后续 `run.updated`、本会话终端创建成功、或窗口重新聚焦时触发重同步武装；对 `rejected` 按条目级错误收敛（`WORKSPACE_NOT_BOUND` 同步工作区态、`FILE_NOT_FOUND` 移除已删节点）。
   - 已接受的目录若因临时系统错误失去监听，服务端保留其订阅意愿并有限次退避重试。页面仍可直接读取。服务端重新装好监听后，按当前代次向仍在订阅的客户端发送一次 `files.changed`，页面补读命中的目录和预览。折叠目录且移除最后一项订阅、搬家作废旧代次或连接彻底过期后，旧重试和通知一并取消。

### 2.3 三条刷新途径（所以不需要刷新按钮）

1. **主通道（文件变化通知）**：SSE 顶层 `files.changed` 经 `client-sync.ts` → `subscribeFileChanges()` 精准定向刷新对应目录；预览文件父目录命中时**直接重读当前预览文件**（以内容接口 404 判删，避免同大小同 mtime 替换或父目录截断漏刷）。
2. **辅助通道（agent 执行与终端首次建目录同步）**：保留 `run.updated`（仅用于 `skippedMissing` 后首次重武装及必要的根目录校对）+ 终端创建成功回调。
3. **兜底通道（网络盘/容器卷与重连收敛）**：监听 `window.focus` / `document.visibilitychange === "visible"`（2 秒冷却），切回窗口时读取已展开目录与当前预览，并以更大的 `revision` 重提现在仍需监听的目录。这样即使后台定时重试已用尽，也有机会恢复。SSE 重连或收到 `resync-required` 时恢复监听，就绪后补读一次。

根外预览会随窗口聚焦或浏览器标签重新可见而静默重读。再次点击同一个根外链接也会触发重读。

### 2.4 搬家后打开会话

A 的回合仍在执行或等待批准时，把会话移到 B。已有网页继续使用 A 的 HTTP 客户端和 SSE 连接。A 在同一条连接上提供 B 的文件列表、预览和变更通知；聊天中的输出、批准和停止仍归 A。新开终端按会话绑定从 B 启动。

刷新网页、在新标签页打开会话或从侧栏重新进入时，先向后台查明当前活跃回合及其所属实例。有活跃回合就连接它的实例，确认已结束或无活跃回合才按 `pendingWorkingDirectory ?? workingDirectory` 选择下一轮的实例。如果查到 A 后、连接前该回合结束，重新查询一次，并按最新结果打开。A 暂时不可达时显示连接失败并允许重试，保留该回合的归属；单凭连接失败无法判断回合已结束。查询归属本身失败时同样处理：提示 `Couldn't find where this chat is running. Open it again to retry.`，不猜测去 B；从侧栏再点一次该聊天即重试。

## 3. 错误码与状态到 04 界面表现的映射

> 旧版 `413 FILE_TOO_LARGE` / `415 UNSUPPORTED_FILE_TYPE` 预览错误码作废，改为 HTTP 200 JSON `FileContentResult`（`kind: "too-large" | "binary"`）。Stage 2 与 Stage 3 在同一特性分支/PR 联合合入。命令安装版升级重启后台后，旧网页沿用现有自动刷新、草稿保护和手动刷新提示。

| 后端错误码 / 状态 | 前端映射表现（对应 `04-interaction-states.md`） |
|---|---|
| `200 FileContentResult (binary / too-large)` | 预览区渲染结构化不可预览卡片（显示大小、原因与下载/外部打开入口） |
| `413 DOWNLOAD_TOO_LARGE` | 经 `pushError` 提示 `This file is larger than 200 MB. Open it in Finder instead.`。界面上的文件管理器名字一律按 `platform` 取（Finder / Explorer / File Manager），**不用 `revealLabel` 的文字**（它的值是 “Show in Finder” 这类菜单句子）；`revealLabel` 为 null 或 `Open in` 整组隐藏时只写前半句 |
| `409 WATCH_REVISION_CONFLICT` | 同一绑定、根会话与文件代次内监听清单过期，或同一 `revision` 提交了不同内容。用返回的 `lastRevision` 与本地修订号的较大值加一，只重提当前期望清单；保留聊天连接与文件预览。 |
| `409 FILE_SCOPE_CHANGED` | 取该会话最新文件代次，只更新 Files 的视图、读取与订阅。丢弃旧代次操作；若用户此前请求下载或外部打开，须重新选择文件后再触发，以免误操作新工作区的同名文件。 |
| `409 SESSION_SCOPE_CHANGED` / `PERMISSION_SCOPE_CHANGED` | **丢弃过期响应并刷新客户端绑定**，绝不误走 `WORKSPACE_NOT_BOUND` 的 UI 回退 |
| `409 WORKSPACE_NOT_BOUND` | 失效旧工作区缓存并清空 `root=workspace` 预览与展开，自动回退 `Session files`，根目录下拉换成标题 |
| `404 FILE_NOT_FOUND`（根内判定顺序） | 根内预览或子目录拿到 `404` 时，先一层层往上重读父目录。只要某一层读成功，就按文件或目录被删除处理。项目根 `dir=""` 也返回 `404` 时，显示项目文件夹不见了。监听的 `rejected` 中有 `{ root: "workspace", dir: "", code: "FILE_NOT_FOUND" }` 时同样处理 |
| `404 FILE_NOT_FOUND`（根内预览） | 预览区显示 `This file was moved or deleted.` 说明卡；之后父目录再变化且同名文件出现时自动恢复预览 |
| `404 FILE_NOT_FOUND`（根外预览） | 直接说明文件不存在或目标不是文件，显示完整路径和 `Copy path` |
| `404 FILE_NOT_FOUND`（展开目录时） | 从父目录移除该节点并重读父目录，不提示 |
| 项目文件夹不见了（`dir=""` 也是 `404`） | 后端在已加载的实例上照常服务会话文件（`15915cc7`）。树区域显示 `This project folder can't be found.` + `Retry` + `Show session files`（见 04 §2.1） |
| `400 directory-unavailable` / `directory-not-directory` | 实例还没加载时项目文件夹就已不在（比如 daemon 重启后），Files 请求会拿到这两个码。Files 页按“项目文件夹不见了”显示；整条会话连不上的情况归现有的连接失败处理 |
| `403 FILE_ACCESS_DENIED` | 目录下显示 `You don't have permission to open this folder.`，预览区显示 `You don't have permission to open this file.`，都不给 `Retry`，保留文件条目；监听失败不妨碍浏览其他目录 |
| `403 PATH_OUTSIDE_ROOT` / `400 INVALID_FILE_PATH` | 普通文件和目录也可能拿到 `PATH_OUTSIDE_ROOT`：原子保存时读到一半文件被替换（`reverifyFile`），或列目录时目录被重建。所以“指向根外”的说明卡只看条目的 `symlinkTargetKind === "outside"`，不看这个码。其他情况静默重试一次，还失败就按“读不出来”显示（`Couldn't load this folder.` / `Couldn't load this file.`）。外部打开时经 `pushError` 提示 |
| `403 EXTERNAL_OPEN_LOOPBACK_ONLY` | 根外预览进入 `local-only`，显示路径说明和 `Copy path`。根外图片显示占位。`open-targets` 返回这个码时，整组 `Open in` 隐藏，本次页面不再探测。`open-targets` 遇到网络错误、`401` 或 5xx 时先隐藏 `Open in`，下次打开菜单时再请求 |
| `400 WATCH_LIMIT_EXCEEDED` | 不提示用户。前端按优先级裁到 64 条重提，没被监听的目录靠切回窗口时的兜底读取更新 |
| `400 OPEN_TARGET_UNAVAILABLE` | 经 `pushError` 提示 `Couldn't open in VS Code.`（应用名按所选项），并立即失效本地缓存重新拉取 `/v1/files/open-targets` |
| 目录/内容读取遇到网络中断或 5xx | 用户主动展开或点开时：目录下显示 `Couldn't load this folder.`，预览区显示 `Couldn't load this file.`，都带 `Retry`，保留其余已加载内容。静默重读（通知、切回、聚焦触发）失败时保留旧内容、不提示，等下次触发。监听请求失败不提示，照常浏览 |

## 4. 从对话和文档打开文件

前端打开文件动作接受根内相对路径、根外绝对路径和可选行号。

```ts
export interface OpenFileRef {
  readonly root: PreviewRoot;
  readonly path: string;
  readonly line?: number; // 行号从 1 开始
}

export interface OpenFileRequest extends OpenFileRef {
  readonly sessionId: string;
}
```

1. 只响应当前活动根会话的打开操作。打开或复用 `Files` Tab，并展开右侧栏。目标带行号时递增 `jumpToken`，使重复点击仍能定位和高亮。Markdown 文件带行号时切到源码视图。
2. 根内文件切换到对应的树根，合并展开祖先目录，并高亮文件。若父目录列表中的目标是目录，则清空预览、展开该目录，写入 `selectedFolder`。
3. 会话文件上下文就绪后，根外链接以 `{ root: "host", path: 绝对路径 }` 打开预览。文件树保留根和展开状态。上下文读取失败时用 `outside` 显示路径说明，前端不读取文件内容。
4. Markdown 预览中的相对地址从文档所在目录计算。根内文档已有的同根结果照常使用。越过当前根的相对地址，以及根外文档里的相对地址，换算为绝对路径后再判断落在哪个根。直接写成绝对路径的文件链接沿用原行为。图片可用合法的绝对路径或文档相对路径，解析到根外时按 `absolutePath` 读取。

## 5. 复制路径与语法高亮

- **复制路径**：根内条目的 `Absolute path` 由目录列表返回的 `rootPath` 和相对路径拼成，分隔符按 `rootPath` 判断（见 §6.2）。根外预览直接用原绝对路径，菜单省略 `Relative path`。`Filename` 都取路径最后一段。预览头部和树行共用文件菜单，复制内容在前端计算。
- **语法高亮**：纯前端，不改协议。复用 `files/content` 返回的文本，按扩展名选 shiki 语言包，规则见 [03 §3.1](03-ui-layout-style.md#31-代码高亮)。高亮结果按 `{ root, path, 内容 }` 缓存在当前 Tab，内容变了就重新高亮。

## 6. 后端就绪情况与开工前补丁

下文记录 2026-11-28 首次接入 Files 前的核对结果。当时后端协议已就绪，后续补上项目文件夹消失和 macOS `open` 被拒的处理（`15915cc7`、`16ca732a`），全仓测试 9,412 项通过、0 失败。根外文件所用的 `absolutePath` 参数见 §1。

### 6.1 Web 接入层（前端第一步）

1. `api/daemon` 的 SSE 联合类型加上 `FilesSseEvent`，`client-sync.ts` 增加 `files.changed`、`files.scope-changed` 两个分支（不推进 `lastEventId`），对外暴露订阅入口。现在这两种帧会被静默丢掉。
2. `http.ts` 解析错误时保留 `lastRevision` 等附加字段，`409 WATCH_REVISION_CONFLICT` 的重提要用它。
3. 用新协议替换旧的 `listSessionFiles` / `readSessionFile`（旧接口对新后端会返回 `400`），并补齐 scope、下载、watch、open、open-targets、active-owner、archive-impact 几个方法，统一剥掉响应里的 `ok`。

### 6.2 前端实现时要照顾的细节

| 细节 | 做法 |
|---|---|
| 会话文件不显示软链接 | 后端在 `scratch/` 根里直接跳过所有软链接（`file-browser.ts`），项目文件才会显示软链接及其指向类型 |
| 下拉里的项目名 | 停在 `Session files` 时，列表的 `rootLabel` 是 “Session”。项目名取 `files/scope` 的 `workspaceDirectory` 最后一段，`/` 和 `\` 都要认 |
| 复制绝对路径 | 一律用目录列表返回的 `rootPath` 拼接；不用 scope 的 `workspaceDirectory`，它可能和真实路径写法不同（如 macOS 的 `/tmp` 与 `/private/tmp`）。分隔符按 `rootPath` 判断 |
| 指向目录的软链接排序 | 后端按 `Dirent` 排序，这类软链接会排在文件里。前端在一次列表内按 `symlinkTargetKind === "directory"` 重排到目录组 |
| 2000 项上限 | 前端隐藏的 `.git`、`.DS_Store` 也算在 2000 里，截断时可见项会少一两条，可以接受 |
| `archive-impact` | 只接受已归档的根会话，只用在“永久删除”弹窗 |

### 6.3 后端补丁（已完成）

- 会话移出项目后原连接收到 `files.scope-changed`、无项目会话的 `files.changed` 送达：已补测试（后端 `test.md` B-16）。
- 浏览中项目文件夹被移走：项目根返回 `404`，会话文件照常可读，恢复后可重试（B-15）。
- macOS 上 `open` 拒绝打开刚卸载的编辑器：返回 `400 OPEN_TARGET_UNAVAILABLE`，下次查询重新探测（B-11）。

## 附录 A：以后做 Open in > Terminal 时的方案（本期不实施）

> **实施会话跳过本附录。** 2026-11-28 决定本期不做 `Open in > Terminal`。下面是经 Pi（magpie/auto-gemini-4-neon，high）审查、关键事实已对照代码核实的方案，以后做时从这里起步。改动在后端 `POST /v1/terminals`、`TerminalManager` 和 SDK 的 `TerminalCreateRequest`，不新增路由。

### A.1 为什么扩展现有接口

自带终端已经由 `POST /v1/terminals` 按会话创建，终端、会话锁和文件代次都归 daemon 管，请求不经过工作区实例。现在只是“开在哪个目录”不同，所以在原接口上加一个可选字段，终端创建仍然只有这一个入口。

另开 `POST /v1/sessions/:id/files/terminal` 能顺带拿到 Files 路由的客户端绑定校验，但要把 `terminalManager` 和会话锁注入工作区实例，还会把终端创建拆成两套 API，这一期不值得。

现有终端接口和外部打开是同一个门槛：后台只在监听本机地址（loopback）时开放，否则返回 `403 TERMINAL_LOOPBACK_ONLY`。所以自带终端同样只在本机可用，这一期不放开。

### A.2 请求

```ts
export interface TerminalFileTarget {
  readonly root: FileRoot;          // "workspace" | "session"
  readonly path: string;            // 和 Files 接口一样的 POSIX 相对路径；"" 表示根目录
  readonly fileGeneration: string;  // 发起时 Files 页持有的文件代次
}

export interface TerminalCreateRequest {
  readonly cols: number;
  readonly rows: number;
  readonly sessionId?: string;
  /** 只在“在终端里打开”时传；必须同时传 sessionId，且必须是根会话。 */
  readonly fileTarget?: TerminalFileTarget;
}
```

字段叫 `fileTarget` 而不叫 `directory`：`TerminalManager` 内部的 `CreateOptions extends TerminalCreateRequest { directory: string }` 已经占了这个名字，Web 的 `TerminalApi.create` 也有一个表示实例目录的 `directory` 参数，同名会直接编译失败或让人看混。

### A.3 服务端规则

**校验。**

1. `fileTarget` 不是对象、`fileGeneration` 不是非空字符串，或者传了 `fileTarget` 却没传 `sessionId`，返回 `400 TERMINAL_INVALID_REQUEST`。`root`、`path` 不合法返回 `400 INVALID_FILE_PATH`（复用 `isFileRoot`、`parseRelativePath`）。
2. `sessionId` 必须是根会话，否则返回 `409 SESSION_NOT_ROOT`，和 Files 接口一致。
3. 没有会话目录（单工作区嵌入服务）时，和现在带 `sessionId` 一样返回 `501 SESSION_CATALOG_UNAVAILABLE`，这一期不支持。

**锁的顺序：先文件代次，后会话锁，绝不在会话锁里等代次。** `restoreArchivedSession` 是先 `fileGenerations.commit`、再进 `sessionLifecycle.exclusive`；如果终端在会话锁里等代次落定，两边会互相等，这个会话就永久卡住。另外，搬家（`moveSessionWorkspace`）提交代次时根本不拿会话锁，只在开头比一次挡不住它。所以按下面的顺序做：

1. 进会话锁之前：`await fileGenerations.settled(ownerId)`，再用 `isCurrent(ownerId, fileGeneration)` 比较。不一致直接返回 `409 FILE_SCOPE_CHANGED`。
2. 进会话锁之后，在同一个同步片段里：再判一次 `isCurrent`，然后读会话的 `workspaceDirectory`，中间不能有 `await`。`root = "workspace"` 而会话没有项目，返回 `409 WORKSPACE_NOT_BOUND`。
3. 解析根目录：
   - `workspace`：用 `resolveWorkspaceRoot`。
   - `session`：先 `resolveScratchRoot(ownerId)`。`scratch/` 不存在时，`path` 非空返回 `404 FILE_NOT_FOUND`，不建目录；`path` 为空才调用 `ensureSessionStorage(ownerId)` 建出来，再重新 `resolveScratchRoot`。它抛的 “Invalid session storage directory” 映射成 `403 PATH_OUTSIDE_ROOT`，消息里不能带本机路径。**不能**用 `prepareExecutionDirectory`：绑定了项目的会话会落回项目目录，不是 `scratch/`。
4. 解析目标目录：用 `resolveEntry` 解析 `path`。
   - 是目录：就用它。
   - 是普通文件：用 `resolveDirectory` 解析它的**逻辑父目录**，不取物理路径的上一级，免得文件是软链接时跳出根目录。父目录用 `posix.dirname(path)` 算，结果是 `"."` 时改成 `""`。
   - 都不是（FIFO、socket、设备文件）：返回 `404 FILE_NOT_FOUND`。
   - 越界、无权限、不存在，沿用 Files 的错误码：`403 PATH_OUTSIDE_ROOT`、`403 FILE_ACCESS_DENIED`、`404 FILE_NOT_FOUND`。
5. 调 `terminalManager.create({ cols, rows, sessionId: ownerId, directory, beforeSpawn })`。`beforeSpawn` 是新加的回调，放在 `nodePty.spawn` 紧前面（`createTerminalPty` 里，`import` 原生模块和 macOS 检查之后），做和 `files/open` 一样的复查：同步判 `isCurrent`；按同一个逻辑目录重跑 `resolveDirectory`，物理路径和 `sameFile` 都对得上才放行，否则 `403 PATH_OUTSIDE_ROOT`；最后再判一次 `isCurrent`。复查里只做同步判断，不等代次。
6. `create` 返回后、出会话锁前，再判一次 `isCurrent`。不一致就关掉刚建的终端，返回 `409 FILE_SCOPE_CHANGED`。
7. 终端仍然归根会话所有。归档不关终端，只有永久删除已归档会话时才关（`deleteArchivedSession` 里的 `closeForSession`）。
8. 不传 `fileTarget` 时行为完全不变。

`beforeSpawn` 之后到 PTY 真正切换目录之间，还有极短的系统级窗口；`node-pty` 只收路径字符串，没法再收紧，和外部打开的残余风险一样（见后端 `architecture.md`）。

**错误处理。** `TerminalManager.create` 现在会把所有非 `TerminalError` 包成 `503 TERMINAL_UNAVAILABLE`，要放行 `FileServiceError`；终端路由的 `failure()` 要认 `FileServiceError`，否则这些 `400`、`403`、`404`、`409` 都会变成 `500` 或 `503`。目录模式的响应补上 `Cache-Control: no-store`。

### A.4 前端规则

- `Open in` 整组只在 `GET /v1/files/open-targets` 成功时显示；返回 `403` 说明后台不在本机地址上，Terminal 也一样用不了，整组隐藏。Terminal 不依赖编辑器检测结果，只要整组显示就有它。
- 请求带上当前 Files 页的 `fileGeneration`。收到 `409 FILE_SCOPE_CHANGED` 时刷新文件上下文，**不自动重试**，让用户重新选择，以免在新项目的同名目录里开终端。
- 成功后，如果用户还停在发起请求的那个会话上，就用返回的 `TerminalInfo` 新开 Terminal 页并切过去；如果已经切到别的会话，只把终端加进终端列表，不抢焦点。终端列表本来就是 daemon 全局的，这样不会凭空丢一个终端。
- 其他失败（`403`、`404`、`501`、`503` 等）都走 `pushError`，显示在 Notice 里，Files 页状态不变。
- 创建成功后，如果当前有 `skippedMissing`，照旧触发一次 watch 重同步。
- `useTerminalTabs.createTerminal` 现在没有参数，要加一个带 `sessionId` 和 `fileTarget` 的入口，并返回创建结果。
