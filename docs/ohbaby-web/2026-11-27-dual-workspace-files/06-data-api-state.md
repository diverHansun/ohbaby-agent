# 06-data-api-state（数据流、接口映射与状态策略）

> 前置文档：[04-interaction-states.md](04-interaction-states.md) ｜ 后端契约：[dfd-interface.md](../../ohbaby-server/dual-workspace-files/dfd-interface.md)

## 1. 后端接口映射表

Files 的会话路由沿用当前 Web 连接的 `Authorization: Bearer`、`x-ohbaby-directory`、`x-ohbaby-client-id`、`runtimeEpoch` 和 `bindingGeneration`。其中 `x-ohbaby-directory` 将请求送到接入实例，`bindingGeneration` 校验这个客户端当前选中的会话。后台根据该会话的最新项目绑定决定实际文件目录。全局路由 `GET /v1/files/open-targets`、`GET /v1/sessions/:sessionId/archive-impact` 和 `POST /v1/terminals` 沿用各自的契约。

除首次获取代次的 `files/scope` 外，会话 Files 请求（含 `watch`、`open`）还在 query 带上从权威会话元数据取得的 `fileGeneration`。它是 daemon 为根会话签发的不透明值，客户端只比较是否相等。文件响应回显 `X-Ohbaby-File-Generation`（包含下载、图片，CORS 暴露此头），目录与内容预览 JSON、`files.changed` 也带 `fileGeneration`。前端应用成功响应前，核对请求发起时的代次、响应回显的代次和当前代次。错误响应按请求发起时的代次处理，避免旧 404 清掉新预览。

| 前端动作 / 场景 | 调用接口 | 关键参数 / 负载 | 返回处理 |
|---|---|---|---|
| 首次打开、重连或收到搬家通知 | `GET /v1/sessions/:id/active-owner`（全局） | Bearer 和会话 ID | 读取文件代次，按 `activeRun` 恢复旧任务，按 `nextDirectory` 发起下一轮。单工作区嵌入服务使用已绑定客户端的 `GET /v1/sessions/:id/files/scope` 获取文件上下文。 |
| 其他窗口移动了当前会话 | 既有 `GET /v1/events` | `files.scope-changed { sessionId, workspaceDirectory, fileGeneration, timestamp }` | 重读当前快照。该帧无序号，断线后也要主动重读。 |
| 展开根目录或任意子目录 | `GET /v1/sessions/:sessionId/files` | `root: "workspace" \| "session"`，`dir: string` + 会话绑定参数 | 写入 `AppController` 共享目录缓存 `Map<sessionId+fileGeneration+root+dir, DirectoryState>`（带作用域票据防旧响应回写），读取 `workspaceBound` 控制开关显隐 |
| 预览文件内容 | `GET /v1/sessions/:sessionId/files/content` | `root`，`path` + 会话绑定参数 | 按 `Content-Type` 解码：`application/json` 解析 `FileContentResult`（`text` 含 SVG/HTML、`binary`、`too-large`）；`image/*` 仅限魔数栅格图，认证 `fetch → Blob` 组装 `ObjectURL`（从响应头读 `X-Ohbaby-File-Size`/`X-Ohbaby-File-Mtime`），等新 Blob 到再替换并释放旧 `ObjectURL`；切换文件时 `abort` 旧请求 |
| 下载文件 | `GET /v1/sessions/:sessionId/files/content` | `root`，`path`，`download=1` + 会话绑定参数 | 走认证 `fetch`，**仅在响应体完整、客户端绑定和文件代次仍有效时**创建 `Blob → ObjectURL → 编程触发 <a download>` 并及时 `revokeObjectURL`（绝不把 Bearer 放进 URL）；超过 `200 MiB` 时后端返回 `413 DOWNLOAD_TOO_LARGE`，若 `revealLabel != null` 引导定位本地，否则提示改用本地终端/文件管理器访问 |
| 同步实时监听集合 | `PUT /v1/sessions/:sessionId/files/watch` | Header `x-ohbaby-client-id` + 会话绑定参数；Body `{ revision, watches }`（正安全整数 `revision`；前端按优先级硬截断至 64 条） | 同步当前可见激活 `Files` Tab 的目录集合；返回 `{ activeCount, skippedMissing, rejected }`：记录 `skippedMissing` 以便后续重武装，按条目处理 `rejected`（如 `WORKSPACE_NOT_BOUND` 触发工作区态同步、`FILE_NOT_FOUND` 移除已删节点） |
| 接收实时目录失效通知 | 既有 `GET /v1/events` SSE | 顶层临时性事件 `files.changed { sessionId, root, dir, fileGeneration, timestamp }`（需在 `client-sync.ts` 新增 `case "files.changed"` 与 `BrowserDaemonClient.subscribeFileChanges()`） | 先核对根会话与文件代次，匹配且命中当前激活 Tab 已展开目录时静默重拉该 `dir`；命中当前预览文件父目录时**直接重读当前预览文件**（以内容接口 404 判删，避免同大小同 mtime 替换或父目录截断漏刷） |
| 查询本机可用编辑器 | `GET /v1/files/open-targets`（Daemon 全局） | Bearer + 本地门禁（无需 `x-ohbaby-directory`；非回环有效凭据返 `403`） | 前端带 60 秒 TTL 缓存 `ExternalOpenCapabilities`（仅 `400 OPEN_TARGET_UNAVAILABLE` 失效重拉，不因 `403` 远程拒绝反复探测），控制右键菜单 `Open in VS Code / Cursor` 与可空 `revealLabel` 显隐 |
| 外部打开或定位文件 | `POST /v1/sessions/:sessionId/files/open` | Bearer + 本地门禁 + 会话绑定参数；Body `{ root, path, target }` | 成功静默完成；失败弹出错误 Toast（`OPEN_TARGET_UNAVAILABLE` 同时失效编辑器缓存） |
| 归档永久删除前文件数（Stage 1） | `GET /v1/sessions/:sessionId/archive-impact`（Daemon 全局） | Bearer + 路径参数 `sessionId`（已归档普通根） | 弹窗处理加载中/请求失败兜底（退回通用提示）/ 0 文件不提文件，有文件时展示“统计时包含 N 个会话文件” |
| 终端创建（Stage 1 联动） | `POST /v1/terminals`（Daemon 全局） | `{ cols, rows, sessionId? }`（`sessionId` 优先于 `x-ohbaby-directory`） | 传入当前活动根 `sessionId`，由服务端安全准备 `scratch/` 或落到工作区；创建成功后如当前有 `skippedMissing` 则触发一次 watch 重同步 |

## 2. 前端状态模型

### 2.1 `SidePanel` Tab 状态扩展（`side-pages.ts`）

> **关键源码约束**：`SidePanel.tsx` 仅渲染当前激活 Tab（`props.renderPage(active)`），且 `AppController.tsx` 在收起侧栏时会整体卸载 `<SidePanel />`。因此不能把展开目录和窄栏视图仅放组件内部 state。

```ts
export interface FilesTabState {
  /** 当前展示的根；会话无 workspaceDirectory 时强制按 "session" 处理 */
  readonly root?: "workspace" | "session";
  /** 当前关联的项目目录，供展示和清理 workspace 预览使用 */
  readonly workspaceDirectory?: string | null;
  /** 这份文件视图对应的文件代次；同一目录也可能已经换代 */
  readonly fileGeneration?: string;
  /** 当前预览文件的引用（含所属 root，确保切树查看另一区时预览头仍准确） */
  readonly preview?: {
    readonly root: "workspace" | "session";
    readonly path: string;
  };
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
- `side-panel-preference.ts` 存储 key 升级至 v2，将新用户默认宽度提高至 `600 px`、最大宽度放宽至 `960 px`（同步更新 `aria-valuemax=960`），**不做按 Tab 自动改宽**以免污染用户偏好；`< 560 px` 断点通过 `ResizeObserver` 测量 `.ohb-side-panel-page` 实际渲染宽度判定。

### 2.2 共享目录缓存与 `AppController` 级单一协调器（规避卸载失忆、Move 污染与握手空窗）

将**目录缓存**（按 `(sessionId, fileGeneration, root, dir)` 共享）与 **`FileWatchCoordinator`** 整体提升到长期挂载的 **`AppController`** 层：

1. **Move 事务提交即刻失效旧工作区缓存**：Move 或 Remove 成功后，从最新会话元数据取得文件代次。如果操作来自另一个窗口，原网页经当前 SSE 收到该会话的文件上下文变更提示，随即读取最新元数据并按新代次重新订阅。即使新目录没有文件变化，面板也会切换；断线错过提示时，重连先同步会话元数据。丢弃旧代次的响应和事件，中止尚在进行的文件请求，释放旧工作区的 Blob、预览和展开状态；普通切换 `Files` Tab 则保留当前代次的缓存。即使 A→B→A 两次搬家后目录名又变回 A，第一次访问 A 的结果也不能写回。
2. **只监听“侧栏打开且当前激活的是 `Files` Tab”这一个 Tab**：
   - 收集当前激活 `Files` Tab 的三项来源并按优先级去重截断至 `64` 条：
     1. 当前激活 `root` 的根目录 `""`；
     2. 当前预览文件的父目录 `dirname(preview.path)`（归属 `preview.root`）；
     3. 当前激活 `root` 中按路径深度由浅到深的已展开目录 `dir`。
   - 切到非 `Files` Tab 或收起 `SidePanel` 时发送空集合释放后端监听；切回某个后台 `Files` Tab 时，可先渲染 `AppController` 缓存避免白屏，同时读取当前目录与预览。
3. **普通读取与监听独立，监听就绪后补读一次**：
   - 首次展开、切回后台 Tab、`connectionState` 变回 `live`（SSE 重连）、收到 `resync-required`、或实际换用新的客户端连接时：直接读取已展开目录与当前预览，同时接收事件并提交带正安全整数 `revision` 的 `PUT /files/watch`。即使监听失败或挂起，用户仍可浏览。当前监听就绪后自动补读一次；先发的旧读取迟到时丢弃。若补读期间收到变更事件，再更新对应内容。
   - 每次变化附带单调递增正安全整数 `revision` 串行发送（带 `AbortController`）。`revision` 表示同一次客户端绑定、同一根会话和同一文件代次内监听清单的提交顺序，同号同内容可安全重发。对响应中的 `skippedMissing`（尚未创建的 `scratch/` 根）在后续 `run.updated`、本会话终端创建成功、或窗口重新聚焦时触发重同步武装；对 `rejected` 按条目级错误收敛（`WORKSPACE_NOT_BOUND` 同步工作区态、`FILE_NOT_FOUND` 移除已删节点）。
   - 已接受的目录若因临时系统错误失去监听，服务端保留其订阅意愿并有限次退避重试。页面仍可直接读取。服务端重新装好监听后，按当前代次向仍在订阅的客户端发送一次 `files.changed`，页面补读命中的目录和预览。折叠目录且移除最后一项订阅、搬家作废旧代次或连接彻底过期后，旧重试和通知一并取消。

### 2.3 三重刷新保障（彻底替代手动刷新按钮）

1. **主通道（外部修改毫秒级感知）**：SSE 顶层 `files.changed` 经 `client-sync.ts` → `subscribeFileChanges()` 精准定向刷新对应目录；预览文件父目录命中时**直接重读当前预览文件**（以内容接口 404 判删，避免同大小同 mtime 替换或父目录截断漏刷）。
2. **辅助通道（agent 执行与终端首次建目录同步）**：保留 `run.updated`（仅用于 `skippedMissing` 后首次重武装及必要的根目录校对）+ 终端创建成功回调。
3. **兜底通道（网络盘/容器卷与重连收敛）**：监听 `window.focus` / `document.visibilitychange === "visible"`（2 秒冷却），切回窗口时读取已展开目录与当前预览，并以更大的 `revision` 重提现在仍需监听的目录。这样即使后台定时重试已用尽，也有机会恢复。SSE 重连或收到 `resync-required` 时恢复监听，就绪后补读一次。

### 2.4 搬家后打开会话

A 的回合仍在执行或等待批准时，把会话移到 B。已有网页继续使用 A 的 HTTP 客户端和 SSE 连接。A 在同一条连接上提供 B 的文件列表、预览和变更通知；聊天中的输出、批准和停止仍归 A。新开终端按会话绑定从 B 启动。

刷新网页、在新标签页打开会话或从侧栏重新进入时，先向后台查明当前活跃回合及其所属实例。有活跃回合就连接它的实例，确认已结束或无活跃回合才按 `pendingWorkingDirectory ?? workingDirectory` 选择下一轮的实例。如果查到 A 后、连接前该回合结束，重新查询一次，并按最新结果打开。A 暂时不可达时显示连接失败并允许重试，保留该回合的归属；单凭连接失败无法判断回合已结束。

## 3. 错误码与状态到 04 界面表现的映射

> 旧版 `413 FILE_TOO_LARGE` / `415 UNSUPPORTED_FILE_TYPE` 预览错误码作废，改为 HTTP 200 JSON `FileContentResult`（`kind: "too-large" | "binary"`）。Stage 2 与 Stage 3 在同一特性分支/PR 联合合入。命令安装版升级重启后台后，旧网页沿用现有自动刷新、草稿保护和手动刷新提示。

| 后端错误码 / 状态 | 前端映射表现（对应 `04-interaction-states.md`） |
|---|---|
| `200 FileContentResult (binary / too-large)` | 预览区渲染结构化不可预览卡片（显示大小、原因与下载/外部打开入口） |
| `413 DOWNLOAD_TOO_LARGE` | 若 `revealLabel != null` 提示“文件超过 200 MiB 下载上限，请点击 `<revealLabel>` 在本地访问”；否则提示改用本地终端或文件管理器访问 |
| `409 WATCH_REVISION_CONFLICT` | 同一绑定、根会话与文件代次内监听清单过期，或同一 `revision` 提交了不同内容。用返回的 `lastRevision` 与本地修订号的较大值加一，只重提当前期望清单；保留聊天连接与文件预览。 |
| `409 FILE_SCOPE_CHANGED` | 取该会话最新文件代次，只更新 Files 的视图、读取与订阅。丢弃旧代次操作；若用户此前请求下载或外部打开，须重新选择文件后再触发，以免误操作新工作区的同名文件。 |
| `409 SESSION_SCOPE_CHANGED` / `PERMISSION_SCOPE_CHANGED` | **丢弃过期响应并刷新客户端绑定**，绝不误走 `WORKSPACE_NOT_BOUND` 的 UI 回退 |
| `409 WORKSPACE_NOT_BOUND` | 失效旧工作区缓存并清空 `root=workspace` 预览与展开，自动回退 `Session` 视图并隐藏 `[ Workspace \| Session ]` 开关 |
| `404 FILE_NOT_FOUND`（预览时） | 预览区显示柔和缺失卡片“This file was moved or removed.”，并触发其父目录重拉 |
| `404 FILE_NOT_FOUND`（展开目录时） | 自动从父目录移除该节点并刷新父目录 |
| `403 FILE_ACCESS_DENIED` | 提示当前系统用户没有访问权限，保留文件条目；监听失败不妨碍浏览其他目录。 |
| `403 PATH_OUTSIDE_ROOT` / `400 INVALID_FILE_PATH` | 预览区显示安全受限提示卡片；外部打开时以 Toast 提示 |
| `403`（非回环外部打开） | 仅提示“远程访问不支持在本机打开外部应用”，**不清空**本地编辑器能力缓存 |
| `400 WATCH_LIMIT_EXCEEDED` | 轻提示“展开目录过多，仅实时监控前 64 个目录，其余目录切回窗口自动刷新”，前端按优先级裁至 64 重提 |
| `400 OPEN_TARGET_UNAVAILABLE` | Toast 提示该编辑器不可用，并立即失效本地缓存重新拉取 `/v1/files/open-targets` |
| 目录/内容读取遇到网络中断或 5xx | 目录节点或预览区展示带 `Retry` 的局部错误块，保留其余已加载内容；只有监听请求失败时仍可正常浏览 |

## 4. 预留扩展契约（未来 `Cmd+K` 文件搜索与对话路径点击）

本轮提前暴露统一前端动作：

```ts
export interface FileRef {
  readonly sessionId: string;
  readonly root: "workspace" | "session";
  readonly path: string; // POSIX 相对路径
}

/** 由 AppController 提供给全局消费者的打开文件动作签名 */
export type OpenFileAction = (ref: FileRef) => void;
```

行为约定：若 `ref.sessionId` 不是当前活动根会话则直接忽略；否则打开/复用当前或首个 `Files` Tab，将右侧栏展开，把该 Tab 的 `root` 设为 `ref.root`、`preview` 设为 `{ root: ref.root, path: ref.path }`，并将 `ref.path` 沿途祖先目录**合并进**既有 `expandedByRoot`（不覆盖丢失已展开的其他目录）使其高亮可见。

## 5. Stage 4：`Attach as context (@)` 到 Composer 的跨区数据流

- **异步跨区通道（`AppController`）**：因 `prefillComposer` 位于主区域 `SessionScreen` 且右侧栏无法获知 `editRevision`，由 `AppController` 暴露统一异步通道 `attachToComposer(token: string): Promise<"inserted" | "composer-busy" | "no-composer" | "cancelled">`（参考 side chat `draft.quote()` 模式）：
  - 当输入框处于 `disabled`/`readOnly` 或 `retainedSendText`（发送锁定）态时返回 `"composer-busy"`，由触发端弹出明确 Toast，**绝不静默吞掉**；
  - 当 `queuedEdit` 处于激活编辑态时，明确插入到当前活跃的排队编辑输入框并聚焦；
  - 若当前处于中文 IME 组字中，捕获目标 `sessionId`、草稿与编辑身份并等待 `compositionend` 完成后再次校验身份再插入；期间若发生切会话、切换编辑对象或输入框卸载则返回 `"cancelled"`；
  - 正常插入时保留行首 `/skill` 徽章（两者本就独立存储）与既有草稿，在光标位置（未聚焦则末尾）自动补齐前后空格，并在 `useLayoutEffect` 中恢复光标到引用末尾且聚焦 `<textarea>`。
- **锁定无歧义引用编码器（全文档唯一口径）**：
  - `root === "workspace"`：使用相对 POSIX 路径（如 `@apps/ohbaby-web/src/ui/side-panel/SidePanel.tsx`）；
  - `root === "session"`：**无论是否绑定工作区或移出工作区，一律使用绝对 POSIX 路径**（区分展示绝对路径与 HTTP 的相对 `FileRef.path`，统一转正斜杠含 Windows `C:/...`，彻底避免“移出工作区”时相对路径指错目录）；
  - **空格、反引号与换行转义**：拒绝或转义路径中的换行符；若路径包含空格、制表符、中文、反引号或特殊分隔符，采用**比路径内最长连续反引号多 1 个的反引号围栏**包裹（如 `` @`/Users/alice/my project/notes.md` ``、```` @``/tmp/a`b.md`` ````），确保模型能准确截断路径边界。
