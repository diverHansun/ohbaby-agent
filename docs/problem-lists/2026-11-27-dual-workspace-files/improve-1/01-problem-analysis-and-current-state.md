# 1. 问题基线与当前实施状态

> **时间口径**：本分析基于 2026-11-27 的代码基线 `main @ 39ab6863`，记录改造前的真实运行状态，不混入目标态设想。

## 1.1 问题陈述

1. **无工作区会话共享同一目录导致文件互相污染**
   所有未选择项目直接开启的会话（`workspaceDirectory = undefined`）均以 `~/.ohbaby/workspace/default` 作为 `workingDirectory`。不同会话在默认目录下写入的文件会重名覆盖、无法区分归属，永久删除会话时也不会清理 `default/` 中的残留文件。
2. **后端与前端只能看到 `scratch/`，看不见用户工作区**
   当前服务端只提供了面向 `scratch/` 的平铺列表与单文件读取接口（`/v1/sessions/:sessionId/files` 与 `/files/content`），既不能按目录懒加载大项目，也没有任何工作区浏览或外部打开接口。前端右侧栏 `Files` 页只能展示扁平文件列表，无法像 Codex / Claude App 一样左右对照浏览项目代码与会话文件。
3. **文件列表无法感知本地外部改动**
   当前前端只在挂载、手动点击刷新按钮，以及收到 `run.updated` 后 400 ms 才重新拉取 `scratch/` 列表。当用户在外部编辑器或终端修改文件、或需要查看实时变化时，必须依赖手动刷新。
4. **模型侧对“正式工作区”与“会话试验区”的分工约束不够具体**
   现有系统提示词只笼统提到把临时文件放进 scratch 目录，未明确禁止向项目仓库遗留试验脚本与未经要求的总结文档，也未约束子代理“短结论直接回文本、仅必要时落盘交接”。在无工作区场景下，若将执行目录切入 `scratch/`，现有 `<system-reminder>` 会把相同路径重复展示两次。
5. **从文件树快速引用文件到聊天输入框的链路缺失**
   当前输入框（`Composer`）仅支持整段替换的 `prefillComposer`，没有在不清空已有草稿的前提下追加文件引用的机制，右侧 `Files` 面板也没有 `Attach as context (@)` 入口。

## 1.2 已确认的产品与技术分界

依据 [00-discussion.md](00-discussion.md)，本轮确立两个核心空间的职责分界与单/双区行为：

```text
【已绑定工作区（workspaceDirectory != null）】
  ├─ Workspace（用户工作区，正式交付区）
  │    路由身份 & 执行目录：workspaceDirectory
  │    前端 Files 视图：顶部可切换 [ Workspace | Session ]
  └─ Session（会话试验区 & 代理文件交接区）
       目录：~/.ohbaby/sessions/<ownerId>/scratch/
       不向 Files 暴露：subagents/、tool-results/

【新建无工作区（workspaceDirectory == null 且目标目录为 default）】
  ├─ 路由身份（x-ohbaby-directory / InstanceStore）：保持 ~/.ohbaby/workspace/default
  ├─ 执行目录（Agent cwd / 沙箱 / 终端）：推导为 ~/.ohbaby/sessions/<ownerId>/scratch/
  └─ 前端 Files 视图：隐藏 Workspace 切换，仅展示 Session (scratch/)

【从项目移出（workspaceDirectory == null 且保留原项目 workingDirectory）】
  ├─ 路由身份 & 执行目录：保留原项目目录（原目录失效时回落 default → scratch/）
  └─ 前端 Files 视图：因 workspaceDirectory 为空，隐藏 Workspace 切换，仅展示 Session (scratch/)
```

## 1.3 `ohbaby-agent`（会话、沙箱、运行入口与提示词）现状

### 1.3.1 goals-duty（目标与职责）
- 负责会话存储目录管理、无工作区默认目录、沙箱可信根目录、多入口执行目录分发，以及系统提示词和 `<system-reminder>` 拼装。

### 1.3.2 architecture（架构与耦合锚点）
- **默认目录定义**：`packages/ohbaby-agent/src/paths/default-directory.ts`（`resolveDefaultDirectory`、`ensureDefaultDirectory`、`isDefaultDirectory`、`defaultDirectoryBoundary`）定义 `~/.ohbaby/workspace/default`，并在 `project-manager.ts` 与 `core/system-prompt/layers/environment.ts` 中阻断向上 `.git` 发现；但 `sessions/<ownerId>/scratch/` 尚未加入同类 Git 边界保护。
- **会话存储布局**：`packages/ohbaby-agent/src/paths/session-storage.ts` 定义 `~/.ohbaby/sessions/<ownerId>/{scratch,subagents,tool-results}`；`scratchEntry` 当前采用逐段 `lstat` 并一律拒绝符号链接。
- **单点 `ownerId` 计算**：当前仅在 `packages/ohbaby-agent/src/adapters/ui-runtime/composition.ts`（`initialTrustedRoots`）内以 `session?.sideChat?.mainSessionId ?? session?.parentId ?? scope.sessionId` 计算 `ownerId`，尚未抽成公共函数。
- **子代理嵌套保护**：子代理嵌套已被四层拦截（`core/tool-scheduler/constants.ts` 的 `SUBAGENT_DISABLED_TOOLS`、`agents/registry.ts`、`core/tool-scheduler/registry.ts`、`composition.ts` 的 `resolveRequester`），side chat 也被 `accessGuard` 禁止调用 `agent`，正常执行链深度恒为 1；`permission-source.ts` 仍防御性地循环追溯 `parentId`。
- **已有按会话设目录的沙箱能力**：`packages/ohbaby-agent/src/adapters/ui-runtime/host-local-environment.ts` 已具备 `sessionWorkdirs` 与 `setSessionWorkdir()`，实例级 `workdir` 仅作为 `fallbackWorkdir`。

### 1.3.3 data-model（核心数据）
- `Session`（`packages/ohbaby-agent/src/services/session/types.ts`）区分 `workingDirectory`、`workspaceDirectory`（可选）与 `pendingWorkingDirectory`（可选）。
- SQLite `session` 表与 `UiGlobalSession` 以 `workspaceDirectory = null / undefined` 表示“无工作区”；新建无工作区会话的 `workingDirectory` 写入规范化后的 `~/.ohbaby/workspace/default`（`services/session/manager.ts`）。
- 永久删除已归档根会话时，`services/session/archive-files.ts` 会直接删除整个 `~/.ohbaby/sessions/<ownerId>/`。

### 1.3.4 dfd-interface（关键入口流向）
当前全部 7 个运行/上下文入口都把 `projectRoot` 直接当成执行目录 `directory`：

1. **主代理 prompt**：`adapters/ui-inprocess.ts`（`submitPromptWork`）→ `composition.ts`（`startSession`）→ `agents/service.ts` → `core/agents/runner.ts` → `runtime/run-manager/manager.ts`（`acquire({ workdir: record.options.directory })`）→ `worker.ts` → `lifecycle.ts`。
2. **Side chat prompt**：复用同一 `submitPromptWork` → `startSession` 链路；创建时 `copy-history.ts` 复制主会话的 `working_directory`、`workspace_directory` 与 `pending_working_directory`。
3. **子代理执行**：`agents/subagent-host.ts` 的 `startExecution` 从调用方工具上下文捕获 `workdir: environment?.workdir`，经 `executeRun` 传入 `runner.ts`；若恢复路径未携带 `workdir`，会回退到 `projectRoot`。
4. **手动压缩**：`ui-inprocess.ts`（`compactSessionInternal`）调用 `setSessionWorkdir(target.sessionId, target.projectRoot)` 并把 `projectRoot` 传给 `composition.ts` 的 `compactSession`。
5. **自动压缩**：`lifecycle.ts` 使用当前 run 的 `params.directory` 与 `params.projectRoot`。
6. **上下文用量统计**：`ui-inprocess.ts`（`getContextWindowUsageInternal`）→ `composition.ts`（`getContextUsage`）传入 `projectRoot`。
7. **`<system-reminder>` 环境层**：`lifecycle.ts` 用 `params.directory` 生成 `promptSnapshot.environment`，并从 `trustedRoots()` 取出 `session-scratch` 路径，经 `services/reminder/environment.ts` 拼出两行文本。

### 1.3.5 use-case（提示词与会话删改）
- `core/system-prompt/prompts/primary/base.md` 与 `subagents/base.md` 已有简要 scratch 提示，但缺少明确的双区分工与反过度落盘约束。
- 永久删除会话确认界面当前不展示会话内文件数量。

### 1.3.6 non-functional（约束）
- `permission-source.ts` 强制校验 `identity.workingDirectory === workspace`（实例目录），`listKnownSessionWorkingDirectories()` 将所有会话的 `workingDirectory` 喂给工作区列表，因此绝不能把 `workingDirectory` 改写为每个会话的 `scratch/` 路径。

### 1.3.7 test（现状覆盖与缺口）
- 已有沙箱 trusted roots 与 `session-storage` 单测/集成测，但缺少“路由身份为 `default`、执行目录为 `scratch/`”的全链路（主代理、子代理、side chat、压缩、Git 边界）测试。

## 1.4 `ohbaby-server`（守护进程、文件路由、实时推送与终端）现状

### 1.4.1 goals-duty
- 提供全局单 Daemon（`InstanceStore` 按 `x-ohbaby-directory` 懒加载实例）、会话级 HTTP 路由、按工作区隔离的 SSE 事件推送与 WebSocket 终端服务。

### 1.4.2 architecture
- **`InstanceStore` 无淘汰机制**：`packages/ohbaby-server/src/runtime/instance-store.ts` 缓存每个 `scopeKey` 直到 daemon 退出，因此不能按会话创建独立 `scopeKey`。
- **现有文件路由极简**：`packages/ohbaby-server/src/protocols/web/routes/sessions.ts` 只有 `GET /v1/sessions/:sessionId/files`（全量递归平铺 `scratch/`）与 `GET /v1/sessions/:sessionId/files/content`（单文件读取），通过 `coordination/session-access.ts` 校验会话绑定与根会话一致性。
- **无文件监听能力**：全仓库未安装 `chokidar` 或 `@parcel/watcher`，也未使用 `node:fs` 的 `fs.watch`。
- **实时通道现状**：`packages/ohbaby-server/src/app/sse-hub.ts` 已具备按工作区隔离的 `GET /v1/events` SSE 通道、`x-ohbaby-client-id` 客户端标识及断线 5 秒自动清理机制。
- **终端路由**：`packages/ohbaby-server/src/protocols/web/routes/terminals.ts` 的 `POST /v1/terminals` 只接收 `{ cols, rows }`，目录仅取自 `x-ohbaby-directory` 头，缺省回落 `os.homedir()`。

### 1.4.3–1.4.7（数据流、安全与测试现状）
- 无工作区懒加载接口、无外部编辑器探测或打开接口、无文件监听事件协议。
- 详细的新模块目标、架构、数据模型、数据流、安全边界与测试规划见双向关联的 [后端模块设计文档](../../../ohbaby-server/dual-workspace-files/README.md)。

## 1.5 `ohbaby-web`（右侧栏 `Files` 页、终端与输入框）现状

### 1.5.1 goals-duty 与架构
- 右侧栏 `SidePanel`（`apps/ohbaby-web/src/ui/side-panel/SidePanel.tsx`）支持多 Tab（`subagents`、`backgroundTasks`、`files`、`terminal`、`sideChat`）、拖拽改宽与全宽展开（`[<>]`）；默认宽 `420 px`，最小 `320 px`，最大 `720 px`，主聊天区最小 `400 px`。
- `files` Tab 状态目前仅为 `{ path?: string }`（`side-pages.ts`）；`FilesPage.tsx` 内部在 `<FileList>`（扁平列表）与 `<FilePreview>` 间整页切换，无法双栏并排查看。
- `use-session-files.ts` 依赖挂载加载、手动刷新按钮以及 `run.updated` 后 400 ms 防抖刷新，明确注明“daemon 无文件事件”。
- `BrowserOhbabyWebRuntime.terminalDirectory()`（`apps/ohbaby-web/src/runtime/index.ts`）在 `workspaceDirectory === null` 时返回 `null`，导致无工作区会话开终端落在用户主目录 `homedir()`。
- **搜索框现状**：`apps/ohbaby-web/src/ui/search/SearchDialog.tsx` 已实现 `Cmd+K` / `Ctrl+K` 全局会话搜索，本轮不修改其搜索逻辑，仅预留后续接入文件搜索的引用契约。
- **输入框现状**：`apps/ohbaby-web/src/ui/composer/ComposerInput.tsx` 与 `useComposerDraft.ts` 仅支持单行首 `/skill` 徽章与整段替换的 `prefillComposer`，尚无追加/光标处插入文件引用的 API。
- 详细的前端用户任务、线框、状态矩阵与验收标准见双向关联的 [前端设计文档](../../../ohbaby-web/2026-11-27-dual-workspace-files/README.md)。

## 1.6 跨模块一致性与既有文档对照

| 既有文档 / 模块 | 文档或现状约定 | 本轮差距 / 需保持一致点 |
|---|---|---|
| `docs/problem-lists/2026-10-20-workspaceless-sessions-and-settings/` | 无工作区会话共用 `default` 目录与单实例；移出工作区保留原目录 | 本轮保留 `default` 单实例与移出工作区后端行为，仅将新建无工作区会话的**执行目录**隔离到 `sessions/<ownerId>/scratch/`，并在前端未绑定工作区时隐藏 `Workspace` 切换 |
| `packages/ohbaby-sdk` | 全局会话与文件客户端契约均由 SDK / web client 统一定义 | 新增的懒加载文件 API、watch 订阅、外部打开与 `POST /v1/terminals` 可选 `sessionId` 需同步进入 SDK 契约与 OpenAPI |
| `docs/ohbaby-web/2026-11-25-session-search/` | `Cmd+K` 搜索框为全局搜索入口 | 本轮不新建平行文件搜索框，预留 `FileRef` 与 `openFile(ref)` 供未来集成 |

## 1.7 SWE 原则审视摘要

结合 `learn-swe-before-after-implement` 对本次棕场改造的复杂度与受力审视：

1. **管理本质复杂度，拒绝偶然复杂度**：无工作区文件隔离的本质诉求是“不同会话文件不互踩”，而 `InstanceStore` 单实例是既有底座约束。拆分“路由身份”与“执行目录”只需改动 6–7 处传递点，避免了为 `InstanceStore` 重构淘汰机制或修改数据库 schema 带来的巨大偶然复杂度。
2. **安全边界收敛在服务端**：工作区路径解析、软链接越界校验、外部应用白名单启动全部收敛在 `ohbaby-server` 后端模块，前端只传递 `{ sessionId, root, path }` 相对引用，形成单一可信防线。
3. **KISS 与可逆性**：本轮主动砍掉文件树编辑、重命名、删除及 `OHBABY_SESSION_SCRATCH` 环境变量，先用零新依赖的原生非递归 `fs.watch` 打通纯只读双区浏览与实时刷新，所有边界均易于未来增量演进且无不可逆数据风险。
4. **反教条护栏**：`scratch/`（纯内部目录，不允许软链接）与 `Workspace`（真实项目，常见 `node_modules` 软链接）在软链接策略上天生不同，不强行合并成完全一致的校验分支，而是共享“根内规范路径校验”底座、按 `root` 显式区分软链接策略。
