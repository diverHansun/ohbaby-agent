# Architecture（架构设计）

> 前置文档：[goals-duty.md](goals-duty.md) ｜ 关联总纲：[02 优化方案](../../problem-lists/2026-11-27-dual-workspace-files/improve-1/02-optimization-plan-and-change-scope.md)

## 1. Architecture Overview（架构总览）

本模块位于 `packages/ohbaby-server` 的 Web 协议路由与底层文件系统之间，对外挂接在现有的按工作区隔离的 `DaemonServerAppRuntime` 实例中，由四个职责单一的内部子组件构成：

```text
HTTP / SSE 路由层（protocols/web/routes/files.ts + sessions.ts）
   │   鉴权 + 根会话校验（coordination/session-access.ts）
   ▼
┌────────────────────────────────────────────────────────────────┐
│                  Dual-Workspace Files Module                   │
│                                                                │
│  ┌──────────────────────┐   ┌───────────────────────────────┐  │
│  │  PathGuard & Root    │   │   FileBrowser & Reader        │  │
│  │  Resolver            │◄──┤   (readdir 懒加载 / 内容预览)   │  │
│  │  (workspace/scratch) │   └───────────────────────────────┘  │
│  └──────────▲───────────┘                                      │
│             │               ┌───────────────────────────────┐  │
│             ├───────────────┤   FileWatchManager            │  │
│             │               │   (非递归 fs.watch / 引用计数   │  │
│             │               │    / 防抖 -> DaemonSseHub)     │  │
│             │               └───────────────────────────────┘  │
│             │                                                  │
│             │               ┌───────────────────────────────┐  │
│             └───────────────┤   ExternalOpenService         │  │
│                             │   (编辑器探测 / 白名单拉起)     │  │
│                             └───────────────────────────────┘  │
└────────────────────────────────────────────────────────────────┘
```

## 2. Design Pattern & Rationale（设计模式与选型理由）

1. **句柄化单一路径守卫（Verified-Handle PathGuard，防 TOCTOU）**：
   - 所有子组件（浏览、读取、下载、监听、外部打开）统一先经过 `PathGuard` 解析 `(session, root, relativePath)`，绝不各自拼接 `path.join`。
   - **读取与下载直接交付已验证打开的 `FileHandle` + 元数据**（在支持平台上使用 `O_NOFOLLOW | O_NONBLOCK`、校验普通文件、打开前后比对 `dev/ino` 与读取字节上限），杜绝“先校验路径、再按路径二次打开”的 TOCTOU 倒退；目录枚举在交付前复验目录身份；外部 GUI 与部分 OS watcher 只能传路径，须紧邻交接前复验并明确外部进程二次解析路径的残余竞态。
   - 依据 `root` 类型显式分派软链接策略：`session` 延续 `ohbaby-agent` 既有严格模式（从规范 `OHBABY_HOME` 逐级验证并拒绝任何重定向；列表跳过链接条目，直接访问链接返回 403）；`workspace` 允许列出软链接条目，但在 `read` / `download` / `watch` / `open` 前要求最终目标严格位于规范化 `workspaceRoot` 内部。
2. **文件操作与聊天控制各自校验**。沿用客户端当前绑定实例的 HTTP 和 SSE 连接。会话从 A 搬到 B 后，只要旧回合还在 A，A 就继续提供输出、审批和停止，随后派出的子任务也沿用 A。这个实例从会话绑定读取 B 的物理根，处理新的文件请求并经自己的 SSE 推送 B 的变化。新终端按会话绑定在 B 启动。
   - **搬家提交。** 单一 daemon 为每个根会话维护一份内存文件代次 `fileGeneration`，所有已加载实例共享。普通 Move、带排队消息的移交和 Remove 经同一个提交边界：成功写入绑定后更新代次，撤销上一代的文件操作、监听、重试和防抖任务，再发布新的绑定快照。发起方从 Move 回执得到快照；后台通过已打开此会话的各实例及其现有 SSE 通知其他页面重新读取会话元数据。即使没有新文件事件、旧回合也没有输出，各页面仍能更新可见文件和订阅。失败回滚保留原代次。文件请求取快照及最终交付与这次提交互斥。令牌包含 daemon 生命周期身份，重启前发出的令牌不会再有效。这一做法要求所有能更改活动会话工作区绑定的入口都经过同一个 daemon 提交边界。
   - **文件请求。** 接收请求时验证聊天绑定与文件代次。目录、预览在交付前复验，下载在发首字节前复验，流中途被撤销时停止发送并关闭句柄；watch 在替换订阅前复验；外部打开在启动进程前复验。各实例撤销本会话上一代的工作即可，聊天的 `bindingGeneration` 和其他会话继续有效。这样即使路径经历 A→B→A，第一代 A 的迟到请求、结果和事件也不能操作或覆盖当前文件。
   - **恢复聊天。** 刷新、新开标签页或从侧栏重开时，由 daemon 从实际持有任务的运行时读取根会话的活跃回合及所属实例（含等待审批），与当前、待切换目录一起用于恢复。有则按回合身份连接实际持有它的实例，恢复输出、审批及停止；没有才按下一轮目标（`pendingWorkingDirectory ?? workingDirectory`）连接。恢复期间若回合已结束或变更，重读一次状态再选择。批准和停止只对收到的原请求或回合身份生效。文件面板始终单独取得当前文件代次与目标目录。
   - **监听。** `clients` 记住每个客户端最后提交的修订号、负载和结果。`paths` 按物理目录保存订阅、系统句柄和退避状态；句柄暂时失效时仍保留订阅。多个订阅可共用同一路径的句柄。当前客户端绑定和文件代次下的 `revision` 只用于同步监听清单。冲突、临时故障与恢复见[监听接口](dfd-interface.md)。
3. **策略表驱动的跨平台外部打开（Platform Adapter）**：
   - 将 macOS、Windows、Linux 的应用探测路径与启动命令封装为纯数据映射 + 薄执行壳（Windows 探测结果只保存经验证的实际可启动 `.exe` 路径，避免 `shell: false` 调 `.cmd` 失败），单元测试可直接注入探测桩验证过滤与参数拼装。

## 3. Module Structure & File Layout（建议模块目录结构）

落位于 `packages/ohbaby-server/src/files/`（与现有 `terminal/` 模块平级），保持清晰内聚：

```text
packages/ohbaby-server/src/files/
  ├── types.ts                  # FileRef、FileEntry、WatchTarget、OpenTarget、错误码
  ├── path-guard.ts             # 双区根解析、POSIX 相对路径规范化、软链接边界校验
  ├── file-browser.ts           # 单层目录懒加载排序、大目录上限保护、只读内容预览
  ├── file-watch-manager.ts     # 非递归 fs.watch、realpath 去重、引用计数、防抖、error 兜底
  ├── external-open.ts          # macOS/Windows/Linux 编辑器探测缓存与白名单拉起
  └── index.ts                  # 模块组装与导出

packages/ohbaby-server/src/protocols/web/routes/
  └── files.ts                  # 工作区/会话作用域路由：/v1/sessions/:sessionId/files*

packages/ohbaby-server/src/runtime/daemon/
  └── server.ts                 # 守护进程全局路由：GET /v1/files/open-targets（共享单一探测缓存）、GET /v1/sessions/:sessionId/archive-impact
```

## 4. Architectural Constraints & Trade-offs（架构约束与取舍）

1. **挂在既有工作区 SSE 实例上，而非另建全局文件 SSE**：
   - `DaemonSseHub` **新增**定向、校验绑定的临时帧发送方法 `sendToClient(clientId, event)`，以顶层临时性 `DaemonSseEvent`（扩展 `protocol.ts` 联合类型与解析器，贯通 `jsonrpc/client.ts`、`ohbaby-sdk` 与 `client-sync.ts`；无 SSE `id`，不占用 `EventBus` 序号与重放缓冲，不推进 `Last-Event-ID`）定向推送给对应 `clientId`。
   - 搬家后，当前连接只向该客户端发布新文件代次的事件。重连、收到 `resync-required` 或换客户端时，可立即读取可见目录与预览，同时重建监听；当前订阅恢复后补读，覆盖中间漏掉的修改。
2. **只监听目录、不监听单文件，并复验被监听目录自身身份**：
   - 预览中的文件由客户端将其**父目录**放入 watch 集合。收到父目录失效事件时，前端直接重读当前打开的预览文件（不依赖可能同值的 `size + modifiedAt` 或可能截断的父目录列表，以内容接口 404 判定删除），换来彻底免疫原子覆盖写（含同大小同 mtime 替换）导致的失效。
   - 收到 `rename`、无 `filename`、`'error'` 或刷新时，服务端复验被监听目录身份并关闭失效句柄；普通已展开目录被删后由父目录监听或有界重试负责重建重装，避免 Linux/macOS 在目录被 `rename` 后同名重建仍死盯旧 inode。
3. **外部编辑器探测走带短缓存的按需探测**：
   - 后端缓存 60 秒（前端同步按 TTL 或打开失败时失效重拉），避免每次右键都扫盘，也不至于新装 Cursor 后必须重启 daemon。
4. **实例销毁时必须全量释放 watcher**：
   - `FileWatchManager` 实现 `dispose()` 挂入工作区实例停机清理链路，独立清空所有定时器与 `FSWatcher` 句柄，确保 daemon 退出与测试结束零泄露。
