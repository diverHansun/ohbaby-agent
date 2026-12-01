# Data Model（数据模型）

> 前置文档：[goals-duty.md](goals-duty.md)、[architecture.md](architecture.md)

本模块不新增数据库表，所有数据模型均为协议值对象与服务端内存运行态结构，统一在 `packages/ohbaby-sdk` 与 `packages/ohbaby-server` 间共享。

## 1. 核心值对象（协议层）

### 1.1 `FileRoot` 与 `FileRef`（跨模块统一文件引用）

```ts
export type FileRoot = "workspace" | "session";

/** 统一文件引用：供 Files 面板、Stage 4 上下文引用、未来 Cmd+K 文件搜索共用 */
export interface FileRef {
  readonly sessionId: string;
  readonly root: FileRoot;
  /** POSIX 风格相对路径（正斜杠，无前导 `/`、无 `..`）；空字符串 `""` 代表根目录 */
  readonly path: string;
}
```

### 1.2 `DirectoryEntry` 与 `DirectoryListing`（单层懒加载条目）

```ts
export type FileEntryKind = "file" | "directory" | "symlink";

export interface DirectoryEntry {
  readonly name: string;
  /** 相对于当前 root 的 POSIX 路径，如 "apps/ohbaby-web/src" */
  readonly path: string;
  readonly kind: FileEntryKind;
  /** 当 kind === "symlink" 时，指示目标在根内解析后的可浏览类型；指向根外或悬空则为 "broken" / "outside" */
  readonly symlinkTargetKind?: "file" | "directory" | "outside" | "broken";
  readonly size: number;
  readonly modifiedAt: number; // epoch ms
}

export interface DirectoryListing {
  readonly root: FileRoot;
  readonly dir: string;
  /** 会话当前是否已绑定工作区（权威来源，供前端决定 [Workspace | Session] 切换开关显隐） */
  readonly workspaceBound: boolean;
  readonly fileGeneration: string;
  /** 仅用于 UI 展示与复制绝对路径的只读根标签，不作为后续请求入参 */
  readonly rootLabel: string;
  readonly rootPath: string;
  readonly entries: readonly DirectoryEntry[];
  /** 目录子项超过单次上限时置 true，提示前端展示截断说明 */
  readonly truncated: boolean;
}
```

### 1.3 `FileContentResult`（只读预览结果）

读取和下载使用 `root` 与 `path`，或单独使用 `absolutePath`。绝对路径只在 daemon 绑定本机回环地址时可用，并且必须指向普通文件。两种地址沿用相同的会话绑定、文件代次、文件类型和大小限制。SVG 与 HTML 作为文本源码返回。

```ts
export type FileContentResult = { readonly fileGeneration: string } & (
  | {
      readonly kind: "text";
      readonly path: string;
      readonly size: number;
      readonly modifiedAt: number; // epoch ms
      readonly text: string;
    }
  | {
      readonly kind: "binary" | "too-large";
      readonly path: string;
      readonly size: number;
      readonly modifiedAt: number; // epoch ms
    });
```

栅格图片直接返回字节，HTTP 头提供 MIME 类型、大小、修改时间和文件代次。上面的联合类型只描述 JSON 响应。

使用 `absolutePath` 时，JSON 里的 `path` 和下载文件名取真实文件的文件名。客户端用原请求中的绝对路径定位、显示和复制路径。

> **下载模式约定**：`GET /v1/sessions/:sessionId/files/content?download=1` 始终走认证 `fetch` 直接返回 `application/octet-stream` 原始文件字节流，附带 RFC 5987 安全编码的 `Content-Disposition: attachment; filename="<ascii>"; filename*=UTF-8''<encoded>`、`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`，不包裹为 JSON `FileContentResult`。下载硬上限为 **`200 MiB`**（预检超限返回 `413 DOWNLOAD_TOO_LARGE`），并以打开句柄初始大小限定发送长度（绝不追读新增尾部；意外提前 EOF 或绑定撤销时中止流并关闭句柄）；前端仅在 body 完整且绑定仍有效时创建 Blob URL 触发保存，**绝不把长期 Bearer token 放入下载 URL**。

### 1.4 `WatchSyncRequest` 与 `WatchSyncResult`（声明式监听协议）

```ts
export interface WatchTarget {
  readonly root: FileRoot;
  readonly dir: string;
}

export interface WatchSyncRequest {
  /** 正安全整数修订号：同 revision 同负载幂等，同 revision 异负载或过期 revision 拒绝 */
  readonly revision: number;
  readonly watches: readonly WatchTarget[];
}

export interface WatchSyncResult {
  /** 当前已接纳的逻辑订阅数，包含待重装项，排除 skippedMissing / rejected */
  readonly activeCount: number;
  /** 尚未物理创建的 scratch 根目录（不触发 mkdir） */
  readonly skippedMissing: readonly WatchTarget[];
  /** 仅容纳单条条目级失效项（如 WORKSPACE_NOT_BOUND / FILE_NOT_FOUND）；授权与绑定失败走整批 401/409 */
  readonly rejected: ReadonlyArray<WatchTarget & { readonly code: string }>;
}
```

### 1.5 `FileOpenRequest` 与 `ExternalOpenCapabilities`（外部打开）

```ts
export type ExternalOpenAppId = "vscode" | "grok-build" | "reveal";

export type FileOpenRequest = { readonly target: ExternalOpenAppId } & (
  | {
      readonly root: FileRoot;
      readonly path: string;
      readonly absolutePath?: never;
    }
  | {
      readonly absolutePath: string;
      readonly root?: never;
      readonly path?: never;
    });

export interface ExternalOpenCapabilities {
  readonly platform: "darwin" | "win32" | "linux";
  /** 仅包含本机探测到实际可启动原生可执行文件的编辑器（服务端保存路径，客户端仅收 id/label；Windows 仅有 .cmd 且找不到对应 .exe 时不返回） */
  readonly editors: ReadonlyArray<{
    readonly id: "vscode" | "grok-build";
    readonly label: "VS Code" | "Grok Build";
  }>;
  /** 可用时为 "Show in Finder" / "Show in Explorer" / "Open Containing Folder"；Linux 无可用桌面/xdg-open 时返回 null，前端隐藏定位菜单项并调整超限提示 */
  readonly revealLabel: string | null;
}
```

请求体中两种地址二选一。外部打开只在 daemon 绑定本机回环地址时可用。根内的 `root` 和 `path` 接受文件或目录，`absolutePath` 只接受普通文件。

### 1.6 `FilesChangedEvent`（SSE 失效事件）

```ts
/**
 * 顶层临时性 DaemonSseEvent（扩展 protocol.ts 的 DaemonSseEvent 联合类型），
 * 不带 SSE id、不进入 EventBus 序号队列与重放缓冲、不推进 Last-Event-ID，
 * 由新增的 DaemonSseHub.sendToClient(clientId, event) 校验绑定后定向推送。
 */
export interface FilesChangedEvent {
  readonly type: "files.changed";
  readonly fileGeneration: string;
  readonly sessionId: string;
  readonly root: FileRoot;
  /** 发生变动的目录相对路径（"" 表示根目录） */
  readonly dir: string;
  readonly timestamp: number; // epoch ms
}
```

同一条 SSE 连接还承载 `files.scope-changed { sessionId, workspaceDirectory, fileGeneration, timestamp }`。它只发给正在查看该会话的客户端。收到通知后重新读会话元数据，再按新代次订阅目录。两种文件事件都没有 SSE 序号，断线后靠重读当前状态恢复。

### 1.7 会话与文件的当前位置

| SDK 类型 | 字段与用途 |
|---|---|
| `UiSessionActiveOwner` | `sessionId`、`workspaceDirectory` 和 `fileGeneration` 定位文件。`activeRun` 为 `null` 或 `{ runId, directory }`；`workingDirectory`、可选的 `pendingWorkingDirectory` 和 `nextDirectory` 供聊天恢复使用。 |
| `UiSessionFileScope` | `sessionId`、`workspaceDirectory`、`workspaceBound`、`fileGeneration` 和展示用的 `sessionRootPath`。嵌入服务从已选中的根会话取得这些值。 |
| `UiGlobalSession` | 会话列表、搜索、搬家和恢复回执里的普通根会话携带 `fileGeneration`。旁聊不提供独立的文件代次。 |

## 2. 文件代次与服务端内存状态

既有会话元数据和 Move 回执提供一致的 `{ workspaceDirectory, fileGeneration }` 快照。`fileGeneration` 是根会话在当前 daemon 生命周期内的文件代次，对客户端是不可解析的字符串。客户端把它带到该会话的 Files 请求，并用请求捕获值、响应回显和当前快照三者比对后再显示结果。`FileRef` 只描述文件位置，每次发请求时另取代次。聊天的 `bindingGeneration` 仍用于校验当前客户端及其选中的会话。

| 结构 | 归属与键 | 记录内容与生命周期 |
|---|---|---|
| 文件代次 | daemon，按根会话 | 工作区绑定提交时换代，所有实例读同一份值。新 daemon 启动时旧令牌全部失效。会话销毁时撤销其令牌并回收记录，之后的分配也不能复用已作废的令牌。 |
| `clients` | 当前实例，按 `clientId` | 保存当前聊天绑定、根会话、文件代次、`lastRevision`、对应的声明负载标识及上次提交结果。有效的新版本原子替换清单；暂时无法打开句柄的目录继续计入期望清单。空清单仍记住最后的修订号，防止旧 PUT 重新装回订阅。搬家、更换绑定、最后一条连接完全过期或实例销毁时，作废相应旧订阅与在途提交。 |
| `paths` | 当前实例，按规范物理路径 | 已接纳的订阅、打开中的句柄、目录身份及防抖和重试状态。临时故障时关闭旧句柄，按仍有效的期望目录合并有界退避重试。恢复后每个仍订阅该目录的客户端收到一次 `files.changed`。最后一个订阅撤走时释放句柄并取消相关定时任务。 |

## 3. 不变量与约束

1. **路径规范与一次解码不变量**：协议层 `path` / `dir` 仅做一次解码（保留合法字面 `%` 文件名），一律使用 `/` 分隔，严禁包含控制字符（U+0000 至 U+001F 及 U+007F）、`..` 段、反斜杠、盘符相对路径、UNC/设备命名空间（`\\?\`）、Windows 保留名（`CON`/`NUL`/`COM1` 等）、备用数据流（`:`）、尾点/尾空格或前导 `/`；规范比较键与展示路径分离。
2. **无工作区不变量**：当会话 `workspaceDirectory == null`（包含新建无工作区与“从项目移出”会话）时，`root = "workspace"` 在解析阶段即返回明确错误 `WORKSPACE_NOT_BOUND`，绝不回落到 `default/` 或原 `workingDirectory`。
3. **句柄上限不变量**：单个 `clientId` 允许同时监听的目录数设硬上限（默认 `64`），超出时**整批返回 `400 WATCH_LIMIT_EXCEEDED` 且不新增句柄、保留上次成功集合**，防止异常客户端耗尽系统 `inotify` 句柄。
4. **Session 范围不变量**：`root = "session"` 永远锚定规范 `OHBABY_HOME` 下的 `~/.ohbaby/sessions/<ownerId>/scratch/`，从规范 home 以下逐级拒绝重定向，列表跳过软链条目、直接访问软链返回 403，无法越级访问 `subagents/` 或 `tool-results/`。
5. **绝对路径**仅用于读取、下载或外部打开单个文件。路径必须是当前平台的绝对路径，不含 NUL、`.` 或 `..` 路径段、UNC 或设备路径前缀，Windows 上须带盘符。守护进程先解析软链接，视真实文件所在目录为此次操作的临时根。非回环监听时返回 `403 EXTERNAL_OPEN_LOOPBACK_ONLY`，路径格式错误或混用地址参数时返回 `400 INVALID_FILE_PATH`，目标不存在或不是普通文件时返回 `404 FILE_NOT_FOUND`。目录列表和监听仍使用会话的 `workspace` 或 `session` 根。
