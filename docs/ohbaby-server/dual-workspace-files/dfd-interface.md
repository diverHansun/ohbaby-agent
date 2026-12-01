# Data Flow & Interface（数据流与接口）

> 前置文档：[goals-duty.md](goals-duty.md)、[architecture.md](architecture.md)、[data-model.md](data-model.md) ｜ 关联前端映射：[06-data-api-state.md](../../ohbaby-web/2026-11-27-dual-workspace-files/06-data-api-state.md)

## 1. Context & Scope（上下文与范围）

本模块位于 `ohbaby-server` 守护进程内部，向上承接 `ohbaby-web`（及 `ohbaby-sdk` 客户端）的 HTTP 请求与 SSE 连接，向下与操作系统本地文件系统及桌面应用启动器交互，横向依赖：

- `coordination/session-access.ts`：校验客户端身份与目标根会话归属；
- `ohbaby-agent` 会话目录能力：读取会话的 `workspaceDirectory` 与解析 `~/.ohbaby/sessions/<ownerId>/scratch/`；
- `app/sse-hub.ts`（`DaemonSseHub`）：按 `clientId` 推送 `files.changed` 事件并接收断线清理回调。

本文档覆盖浏览、读取、实时监听与外部打开四条数据流及对应逻辑接口。

## 2. Data Flow Description（数据流描述）

### 流 1：目录懒加载浏览（List Directory）

1. 前端携带 `sessionId`、`root`（`"workspace" | "session"`，缺省 `"session"`）与目标相对目录 `dir` 发起请求。
2. 路由层校验实例 epoch、客户端绑定与选中的根会话，再从权威快照校验 query 中的 `fileGeneration` 并取得实际目录。连接仍在 A 时，搬家后的新快照也可指向 B。
3. 模块内 `PathGuard` 确定物理根：
   - `root === "workspace"`：若会话 `workspaceDirectory` 为空，立即返回 `409 WORKSPACE_NOT_BOUND`；否则取规范化 `workspaceDirectory`。
   - `root === "session"`：取规范 `OHBABY_HOME` 下的 `~/.ohbaby/sessions/<ownerId>/scratch/`（若尚未创建则返回空列表，不强行建目录）。
4. `PathGuard` 校验 `dir` 相对路径（URL query 由 HTTP 层一次解码、JSON body 原样使用，保留合法字面 `%`）并在根内解析真实目录（工作区若遇到指向根外的目录软链接则拒绝；`session` 从规范 home 起逐级拒软链）。
5. `FileBrowser` 以单层 `readdir({ withFileTypes: true })` 读取直接子项，跳过平台存在但协议禁止的名称（避免返回后续接口拒收的 `FileRef`），按“目录优先、忽略大小写自然排序、相等时按原始名称作最终平局比较”筛选前 `2_000` 项（超限标记 `truncated = true`），**仅对入选项执行有限并发的必要 `lstat`/链接分类并支持 `AbortSignal` 取消**；`session` 列表跳过软链条目。交付前复验目录身份、会话绑定与文件代次。
6. 返回 `DirectoryListing`（附带 `workspaceBound` 供开关显隐，工作区身份以会话绑定权威路径为准）给客户端。

已打开面板的项目目录被移走时，原连接仍可用同一会话绑定读取 `root=session`。请求 `root=workspace` 返回 `404 FILE_NOT_FOUND`；项目文件夹恢复后，原面板可直接重试。

### 流 2：只读文件内容读取与认证下载（Read / Download File）

1. 前端携带 `sessionId` 和文件地址发起认证 `fetch` 请求。地址用 `root`（缺省 `"session"`）和 `path`，或者单独用 `absolutePath`。下载时加 `download=1`。
2. 路由层校验会话绑定和文件代次。带 `absolutePath` 时，daemon 必须绑定本机回环地址，`PathGuard` 解析软链接并用真实文件的父目录和文件名定位单个文件。随后 `PathGuard` 返回已验证的 `FileHandle` 和元数据（在支持的平台使用 `O_NOFOLLOW | O_NONBLOCK`，校验普通文件并比对打开前后的 `dev/ino`）。工作区路径的软链接目标必须在规范根内，`session` 路径遇到软链接返回 403。绝对路径解析完成后，也会拒绝后续替换成的软链接。
3. `FileBrowser` 直接从已验证 `FileHandle` 读取（不再按路径二次打开）：
   - **下载模式（`download=1`）**：若预检大小超过 `200 MiB` 返回 `413 DOWNLOAD_TOO_LARGE`；以打开句柄初始大小限定发送长度（绝不追读新增尾部），发首字节前复验会话绑定与文件代次，随后返回 `application/octet-stream` 原始字节流 + RFC 5987 安全编码 `Content-Disposition: attachment; filename="<ascii>"; filename*=UTF-8''<encoded>`；若流传输途中文件代次变化、绑定失效、客户端断连、实例销毁或意外提前 EOF 则立即中止后续传输并关闭句柄。
   - **预览模式**：
     - 图片**仅限按魔数识别的白名单栅格图**（PNG / JPEG / GIF / WebP，≤ `10 MiB`），有界读完并复验绑定后再交付原始二进制流 + `Content-Type` + `X-Ohbaby-File-Size` + `X-Ohbaby-File-Mtime`（epoch ms 十进制）；**SVG 与 HTML 强制按文本源码处理**；
     - 超过文本（`1 MiB`）/ 图片（`10 MiB`）上限返回 200 `{ kind: "too-large", ... }`（读取中同时防范文件增长超限）；
     - 检测为非文本二进制文件返回 200 `{ kind: "binary", ... }`；
     - 普通严格 UTF-8 文本返回 200 `{ kind: "text", fileGeneration, path, size, modifiedAt, text }`。
   - 交付响应前复验会话绑定与文件句柄身份，全程保留 `Cache-Control: no-store`、`X-Content-Type-Options: nosniff`，CORS 暴露自定义元信息头与 `Content-Disposition` 并为受信开发 Origin 预检允许 `Authorization`、`x-ohbaby-directory`、`x-ohbaby-directory-encoding`、`x-ohbaby-client-id`。
4. 客户端比对响应和当前文件代次后按 `Content-Type` 渲染预览，或仅在下载 body 完整且绑定、文件代次均有效时经认证 `fetch → Blob → ObjectURL → <a download>` 触发保存（绝不把 Bearer 放进 URL）。

### 流 3：非递归实时监听与 SSE 推送（Watch & Notify）

```mermaid
sequenceDiagram
  participant Web as ohbaby-web (AppController Coordinator)
  participant Route as files.ts Route
  participant Watch as FileWatchManager
  participant OS as Node fs.watch (recursive: false)
  participant SSE as DaemonSseHub (/v1/events)

  Note over Web,Route: 目录和预览可独立读取，监听失败时也可浏览
  Web->>Route: PUT /v1/sessions/:id/files/watch?fileGeneration=... (x-ohbaby-client-id) { revision, watches: [{root, dir}, ...] }
  Route->>Watch: syncClientWatches(clientId, bindingGen, fileGeneration, revision, sessionId, validatedWatches)
  Watch->>Watch: 解析清单中的物理目录，缺失的 scratch 记入 skippedMissing
  Watch->>OS: 复核绑定、文件代次与当前请求后同步替换订阅，打开缺少的监听并关闭无人使用的旧监听
  Watch-->>Route: 返回当前订阅结果
  Route-->>Web: 确认本次 revision
  Web->>Route: 当前清单获确认后补读已展开目录与当前预览
  OS-->>Watch: 收到目录变更事件（rename/change 或 'error'）
  Watch->>Watch: 复验目录身份（防 inode 失效）+ 合并防抖 150–250 ms（上限 1s）
  Watch->>SSE: sendToClient(clientId, files.changed { sessionId, fileGeneration, root, dir, timestamp })
  SSE-->>Web: 顶层临时性 SSE 帧（无 id，不推进 Last-Event-ID）
  Web->>Route: 重拉对应目录（预览父目录命中时直接重读当前预览，以 404 判删）
  Note over Web,SSE: 收起侧栏时通过 PUT 提交空集合。以下为最后一条 SSE 连接完全过期的回收路径
  SSE->>Watch: onClientExpired(clientId)
  Watch->>OS: 失效在途提交票据、递减引用计数并释放归零 watcher
```

1. 前端由长期挂载的 `AppController` 协调器将**当前侧栏打开且激活的那个 `Files` Tab** 的期望目录集合（最多 64 条，带正安全整数 `revision`）以全量声明形式同步给后端。
2. 服务端先检查授权/绑定（失败走整批 401/409）与条目总数：超过 `64` 条**整批返回 `400 WATCH_LIMIT_EXCEEDED`** 且保留上次成功集合。未超限时逐条校验目录合法性：尚未物理创建的 `{ root: "session", dir: "" }` 不建目录、记录入 `skippedMissing`；单条条目级失效（如 `WORKSPACE_NOT_BOUND` / `FILE_NOT_FOUND`）记录入 `rejected`，不拖垮同批其余合法订阅。
3. 先校验文件代次，再比较这次 PUT 在当前绑定、根会话和文件代次下的 `revision`。同一修订号和相同负载幂等；同一清单的重复提交不再创建句柄或安排另一轮退避。旧修订号或同号异内容返回 `409 WATCH_REVISION_CONFLICT` 并给出 `lastRevision`。保留上次成功清单，客户端只用更大的修订号提交当前清单。高修订号也不能使旧代次的请求生效。解析完目录后再次校验，再同步替换订阅并打开缺少的监听。提交前校验失败不会占用新句柄。
4. 对合法且物理目录存在的目标，临时资源不足、系统监听报错或目录身份变更时，`paths` 释放失效句柄，保留该目录的订阅与重试状态。服务端只为仍有人订阅的目录做有限次数、逐步拉长间隔的重试。重试用尽后，已有父目录监听的变化或下一次客户端主动递增修订号重新同步时可触发重装。新建、从未存在的 scratch 根仍走 `skippedMissing`，永久无效的条目仍走 `rejected`。`activeCount` 计入已接纳且等待重装的目录，排除这两类未接纳项。
5. 正常变更按 150–250 ms 防抖（持续写入最长 1,000 ms）。后台自行重装就绪时，即使没有后续写入，也给每个仍订阅该目录的客户端补发一次对应文件代次的 `files.changed`，经当前连接的 SSE 送达。客户端补读该目录，命中预览的父目录时也补读预览。
6. 首次展开、重连、切回窗口、`resync-required` 或更换客户端时，目录和预览均可直接读取，同时提交可见面板的监听清单。清单确认后自动补读一次。用户收起面板时提交空集合。订阅取消、文件换代、客户端最后一条连接完全过期或实例销毁时，清理相应重试、防抖与在途提交，共享句柄仅在引用归零后关闭。

### 流 4：外部应用探测与安全打开（Open External）

1. 前端按需请求守护进程全局路由 `GET /v1/files/open-targets`（无需 `x-ohbaby-directory`，与 `POST .../files/open` 共享同一服务端本地门禁 `isLoopbackHost(options.host)` + Bearer 鉴权，有效凭据但非回环统一返回 `403`）。
2. `ExternalOpenService` 在 60 秒缓存有效期内返回 `ExternalOpenCapabilities`（服务端内部保存探测验证过的原生可执行路径，客户端仅接收 `{ id, label }` 与可空 `revealLabel: string | null`；Windows 仅有 `.cmd` 且找不到对应 `.exe` 时隐藏）。
3. 用户点击外部打开或定位时，前端发送 `POST /v1/sessions/:sessionId/files/open`，请求体使用 `{ root, path, target }` 或 `{ absolutePath, target }`。
4. `PathGuard` 校验目标。`root` 和 `path` 指向合法根内的文件或目录（工作区软链接不得逃逸根外）。`absolutePath` 按流 2 定位，只接受普通文件。全部异步探测结束后，服务端紧邻 `spawn` 前复验会话绑定、文件代次与路径身份。外部 GUI 进程会再次解析路径，两次解析之间仍有短暂的系统竞态。
5. `ExternalOpenService` 按平台与白名单组装固定参数数组，以 `child_process.spawn(..., { shell: false, detached: true, stdio: "ignore" })` 启动目标程序。直接启动的程序以 `spawn` 确认结果。macOS 的 `/usr/bin/open` 是短时命令，等它以状态码 0 退出再报告成功。

## 3. Interface Definition（逻辑接口定义）

会话 Files 请求（目录、内容和下载、监听、外部打开）沿用已注册客户端的 `Authorization: Bearer`、`x-ohbaby-directory`、`x-ohbaby-client-id`、`bindingGeneration` 和 `runtimeEpoch`，另在 query 传必填的 `fileGeneration`。初次打开时，凭会话 ID 访问全局的 `GET /v1/sessions/:id/active-owner`，取得文件代次和下一轮的目标目录。服务端鉴权后比对代次，从同一快照解析根目录，且在各操作的交付或生效点复验。即使请求在网络上迟到，也不能把针对旧 A 的操作施加给 B 或第二次搬回的 A。

单独嵌入单工作区服务、没有全局会话目录表时，已选中该会话的客户端可以用 `GET /v1/sessions/:id/files/scope` 读取文件代次。这个入口也校验客户端和聊天绑定。命令安装版的 Web 和 TUI 使用上面的 `active-owner`，一次取回文件和聊天需要的信息。

搬家回执和既有会话元数据都给出同一份 `{ workspaceDirectory, fileGeneration }` 快照。提交成功后，通过现有会话 SSE 提醒打开该会话的其他页面同步元数据，更新 Files 并重提可见目录。即使无人保存文件也会触发此通知。`files.changed` 仍只报告目录或监听恢复后的失效。断线重连时主动补取会话快照。

所有成功的会话 Files 响应都回显 `X-Ohbaby-File-Generation`，受信 Web Origin 可通过 CORS 读取该头。目录列表和内容预览 JSON 还含 `fileGeneration`，图片、下载可直接使用响应头。客户端只应用与请求和当前快照都相符的结果，事件的根会话和代次也必须与当前快照相符。收到最新绑定快照后丢弃旧代次的在途响应与缓存。外部打开或下载若因搬家过期，由用户在当前目录重新发起。

| 接口 | 方法与路径 | 作用域 | 输入语义 | 输出语义 | 特性 |
|---|---|---|---|---|---|
| 嵌入服务的文件上下文 | `GET /v1/sessions/:id/files/scope` | 当前客户端选中的根会话 | 聊天绑定参数 | `{ ok: true, ...UiSessionFileScope }` | 不要求已有文件代次 |
| 懒加载目录 | `GET /v1/sessions/:sessionId/files` | 会话作用域 | Query: `root=workspace\|session`（缺省 `session`），`dir`（相对路径，缺省 `""`）+ 会话绑定参数 | `DirectoryListing`（含 `workspaceBound`、单层条目 + `truncated`；Stage 2 与 Stage 3 同 PR 联合合入避免断点） | 同步 HTTP，只读 |
| 读取/下载文件 | `GET /v1/sessions/:sessionId/files/content` | 会话作用域 | Query 中的文件地址二选一，`root=workspace\|session`（缺省 `session`）和 `path`（相对路径），或 `absolutePath`（本机回环监听时可用）。另带会话绑定参数，可选 `download=1` | 预览返回文本 JSON（含 SVG/HTML）、魔数识别的栅格图片字节（附 `X-Ohbaby-File-Size` 和 `X-Ohbaby-File-Mtime`）、200 `binary` 或 200 `too-large`。下载返回 `application/octet-stream` 和 RFC 5987 `Content-Disposition: attachment`（硬上限 `200 MiB`，以初始句柄大小限长） | 同步 HTTP，从已验证的文件句柄只读 |
| 同步监听集合 | `PUT /v1/sessions/:sessionId/files/watch` | 会话作用域 | Header: `x-ohbaby-client-id` + 会话绑定参数；Body: `{ revision, watches }`（空数组即全清） | `{ activeCount, skippedMissing, rejected }`（授权/绑定失败走 401/409；超 64 条整批 `400 WATCH_LIMIT_EXCEEDED` 保留旧集合） | 同步 HTTP，幂等声明式，严格只读不建目录 |
| 实时失效事件 | `GET /v1/events`（既有 SSE 复用） | 工作区 SSE | 既有 SSE 订阅参数 | 新增顶层临时性 `DaemonSseEvent` 帧 `files.changed { sessionId, fileGeneration, root, dir, timestamp }`（无 SSE `id`） | 异步服务端定向推送（新增 `sendToClient`） |
| 搬家通知 | 既有 `GET /v1/events` | 正在查看该会话的客户端 | 无须订阅目录 | `files.scope-changed { sessionId, workspaceDirectory, fileGeneration, timestamp }` | 无 SSE 序号，重连时读最新快照 |
| 探测外部打开目标 | `GET /v1/files/open-targets` | **Daemon 全局** | Bearer 鉴权 + 本地回环门禁（非回环有效凭据返 `403`，无需 `x-ohbaby-directory`） | `ExternalOpenCapabilities`（含可空 `revealLabel: string \| null`） | 同步 HTTP，全局 60 秒缓存 |
| 外部打开文件/目录 | `POST /v1/sessions/:sessionId/files/open` | 会话作用域 | Bearer、本机回环监听和会话绑定参数。请求体为 `{ root, path, target }` 或 `{ absolutePath, target }`，其中 `target` 为 `"vscode" \| "grok-build" \| "reveal"`，`absolutePath` 只接受普通文件 | `{ ok: true }` 或结构化错误 | 同步 HTTP，紧邻 `spawn` 前复验 |
| 恢复会话 | `GET /v1/sessions/:id/active-owner` | Daemon 全局，Bearer 鉴权 | 只传会话 ID | 返回 `UiSessionActiveOwner`。有活跃回合时按 `activeRun.directory` 接回输出和审批，用 `activeRun.runId` 核对停止目标。回合结束后按 `nextDirectory` 接续。文件请求使用同一回执里的 `workspaceDirectory` 和 `fileGeneration` | 同步 HTTP，只读 |
| 归档删前文件统计（Stage 1） | `GET /v1/sessions/:sessionId/archive-impact` | **Daemon 全局**（挂在单工作区提前返回之前） | Bearer 鉴权 + 路径参数 `sessionId`（**原始 ID 必须为已归档普通根会话**；缺 catalog 返 `501`） | `{ scratchFileCount: number }`（不跟软链、不建目录、扫描前后复验；无 `scratch/` 计 0，权限错误不吞成 0） | 同步 HTTP，只读 |

Files 的 JSON 成功响应包含 `ok: true`；图片和下载按各自的媒体类型返回字节。全局查询 `active-owner` 和 `archive-impact` 直接返回表中所列对象。

### 标准错误码语义

| 错误码 | HTTP 状态 | 触发条件 |
|---|---|---|
| `WORKSPACE_NOT_BOUND` | 409 | 会话无 `workspaceDirectory`（含移出工作区）却请求 `root=workspace` |
| `SESSION_SCOPE_CHANGED` / `PERMISSION_SCOPE_CHANGED` | 409 | 客户端会话绑定代次、选中根或权限 epoch 过期（前端丢弃过期响应并刷新绑定，不误走 `WORKSPACE_NOT_BOUND` UI 回退） |
| `FILE_SCOPE_CHANGED` | 409 | 文件代次过期。只更新 Files 的权威快照、丢弃旧结果并按当前可见内容重新读取或订阅；继续使用现有聊天连接。 |
| `WATCH_REVISION_CONFLICT` | 409 | 当前文件代次下修订号已旧，或同号异内容。返回 `lastRevision`，只重提监听清单。 |
| `INVALID_FILE_PATH` | 400 | 相对路径不符合 `FileRef.path` 规范，`absolutePath` 不符合绝对路径规范，或同时传了 `absolutePath` 和 `root` 或 `path` |
| `FILE_ACCESS_DENIED` | 403 | 操作系统拒绝访问文件或目录。响应不包含本机绝对路径，监听清单按条目返回同一错误码。 |
| `PATH_OUTSIDE_ROOT` | 403 | 路径或工作区软链接目标越根，`scratch` 内遇到软链接，或已经验证的文件在复验时被替换 |
| `FILE_NOT_FOUND` | 404 | 文件或目录不存在，或要求打开普通文件时目标是目录等其他类型 |
| `SESSION_NOT_FOUND` | 404 | `archive-impact` 或 `POST /v1/terminals` 显式传入的 `sessionId` 不存在 |
| `DOWNLOAD_TOO_LARGE` | 413 | `download=1` 目标文件超过 `200 MiB` 下载上限 |
| `INVALID_WATCH_REQUEST` | 400 | 监听清单缺少正整数修订号，或条目结构不正确 |
| `EXTERNAL_OPEN_LOOPBACK_ONLY` | 403 | daemon 未绑定本机回环地址，拒绝按 `absolutePath` 预览或下载，也拒绝外部打开及应用探测 |
| `WATCH_LIMIT_EXCEEDED` | 400 | 单客户端请求的监听目录数超过上限（64），整批拒绝并保留旧集合 |
| `OPEN_TARGET_UNAVAILABLE` | 400 | 本机未安装/无可执行 `.exe` 的编辑器，或当前桌面环境不支持（非回环有效凭据统一返 `403`，不触发前端误清空编辑器缓存） |

## 4. Data Ownership & Responsibility（数据归属与责任）

| 数据 | 创建方 | 更新/销毁方 | 本模块责任 |
|---|---|---|---|
| 用户工作区与 `scratch/` 物理文件 | 用户、外部工具、`ohbaby-agent` | 用户、外部工具、`ohbaby-agent`（永久删会话由 `archive-files.ts` 清理） | **严格只读**，不创建、不修改、不删除任何业务文件 |
| 会话绑定状态（`workspaceDirectory`） | `ohbaby-agent` 会话管理与 `session-workspace-move.ts` | `ohbaby-agent` | 只读查询，用作工作区根的唯一权威来源 |
| 内存监听表与 `FSWatcher` 句柄 | 本模块 `FileWatchManager` | 本模块（响应 `PUT /watch`、SSE 断线钩子、watcher `'error'` 与 `dispose()`） | 全生命周期负责，确保零泄漏与零未捕获异常 |
| 编辑器探测缓存 | 本模块 `ExternalOpenService` | 本模块 TTL 刷新 | 全生命周期负责，不落盘 |
