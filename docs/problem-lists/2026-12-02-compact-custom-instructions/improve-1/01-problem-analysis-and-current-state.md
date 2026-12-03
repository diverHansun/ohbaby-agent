# 1. 问题基线与当前实施状态

> 时间口径：规划基线 `main@370e5160`（2026-12-02）。路径相对仓库根目录，行号是基线快照。下文用 `agent/` 指 `packages/ohbaby-agent/src/`，`sdk/` 指 `packages/ohbaby-sdk/src/`，`server/` 指 `packages/ohbaby-server/src/`，`cli/` 指 `packages/ohbaby-cli/src/`，`web/` 指 `apps/ohbaby-web/src/`。
> 链路由子代理逐跳读代码核对，主代理抽查了 `context-manager.ts` 的三个 `summaryRequest` 调用点、`command-record.ts`、`sdk/contract/compact.ts`、`events.ts`。

## 1.1 问题陈述

1. **TUI 的 `/compact` 把说明当成会话 ID。** `agent/commands/builtin.ts:456-476` 的 `parseSessionIdArg` 返回第一个不带横杠的词，`/compact 重点保留迁移细节` 会去找一个叫“重点保留迁移细节”的会话。
2. **整条链路没有地方放说明。** 从 SDK 选项到 `CompactOptions` 到摘要请求，没有任何字段能带一段文字。
3. **Web 面板只有一个按钮。** `web/ui/commands/CompactOverlay.tsx` 没有输入框；Web 客户端发 REST 请求时只带 `force`，其余字段被丢掉。
4. **压缩提示词是一个整块常量。** `agent/core/context/compression-prompt.ts` 导出一个字符串，没法在中间插内容。

## 1.2 已确认的分界

见 [00](./00-discussion.md)。只有手动压缩带说明；自动压缩路径不动；不保存原文。

## 1.3 现状：从入口到提示词的链路

### 1.3.1 TUI 入口

| 跳 | 位置 | 现状 |
|---|---|---|
| T1 命令目录 | `agent/commands/catalog.ts:139-150`，`id: "compact"` | `argsHint: "[--session_id <id>] [--force]"`，`argumentMode: "argv"` |
| T2 斜杠命令解析 | `sdk/slash-command/parse.ts`；`resolve.ts:158-163` | 第一行按空格、制表符切词，支持引号和反斜杠转义，引号会被去掉；`argv` 是命令名之后的词；`body` 是第一个换行之后的全部内容；`rawArgs` 是第一行剩余部分的原文 |
| T3 TUI 分发 | `cli/tui/app.tsx:401-423`，`executePromptCommand`；`cli/tui/slash-commands/runtime.ts:39-76` | 把整个 `UiCommandInvocation` 交给 `client.executeCommand`，compact 只额外挂一个 AbortController |
| T4 JSON-RPC | `server/protocols/jsonrpc/rpc-route.ts:755` 起；`server/coordination/client-view.ts:283-303` | invocation 原样透传，只补 `sessionId` |
| T5 命令处理 | `agent/commands/builtin.ts:573-597`，`handleSessionCompact` | 调 `options.compact.compactSession({ force: parseForceArg(argv, true), sessionId: parseSessionIdArg(argv) ?? invocation.sessionId, signal })` |
| T6 处理器接口 | `agent/commands/types.ts:125-131`，`CommandCompactProvider.compactSession(input: { sessionId?, force?, signal? })` | 没有说明字段 |
| T7 接线 | `agent/adapters/ui-inprocess.ts:5767-5769` | `compact: { compactSession: compactSessionInternal }` |

`parseSessionIdArg` 只有两个调用者：`/resume`（`builtin.ts:488`）和 `/compact`（`builtin.ts:589`）。`parseForceArg`（`builtin.ts:560`）只有 `/compact` 用。

参考项目（CC、pi、kimi-code、ZCode）的 `/compact` 都没有参数，后面整段文字当说明，只压缩当前会话。ohbaby 当前支持裸写会话 ID、`--session_id`、`--session-id`（空格或等号传值），也支持 `--force` 和 `--no-force`。仓库中可以查到这些写法的实现和测试，无法据此判断外部用户的使用情况。

`/goal` 拼自由文本的写法：`[argv.join(" ").trim(), invocation.body ?? ""].join("\n").trim()`（`agent/commands/goal.ts:82-84`）。这样会丢掉原来的引号和多余空格；skill 用 `rawArgs` 加 `body`（`agent/commands/service.ts:197-200`），保留原文，但 `rawArgs` 里混着参数。

### 1.3.2 Web 入口

| 跳 | 位置 | 现状 |
|---|---|---|
| W1 面板 | `web/ui/commands/CompactOverlay.tsx:12-77`，`CompactOverlayBody` | props `{ client, compacting, onCompact(sessionId), sessionId }`，只有一个按钮“Compact session” |
| W2 面板外壳 | `web/ui/commands/StructuredCommandOverlay.tsx:27-36, 93-100` | `onCompact: (sessionId) => void` |
| W3 打开面板 | `web/ui/session/useCommandOverlays.ts:95-132` | compact 丢掉 `rawArgs`、`body`（`/goal` 会用它们预填） |
| W4 会话页 | `web/ui/session/SessionScreen.tsx:124-128, 587` | `onCompact={compactRequest.start}` |
| W5 请求钩子 | `web/ui/session/use-compact-request.ts:50-82`，`start(sessionId)` | 调 `client.compactSession({ sessionId, signal })` |
| W6 客户端 | `web/api/daemon/client.ts:690-694` → `client-commands.ts:183-200` | 只发 `{ force? }`，**其他字段被丢掉** |
| W7 HTTP | `web/api/daemon/http.ts:815-826`；`wire.ts:228-230`，`CompactSessionRequest { force? }` | POST `/v1/sessions/:id/compact` |
| W8 REST 路由 | `server/protocols/web/routes/sessions.ts:444-478` | 读 JSON（格式错或过大返回 400/413）；body 不是对象、`force` 不是布尔时都静默忽略（L463-464）；然后调 `compactSession({ force?, signal, sessionId })` |
| W9 OpenAPI | `server/app/openapi.ts:1467-1476` | 只有 summary 和 200 响应，**没有 requestBody**（`force` 也没写进去） |

### 1.3.3 共用链路（两个入口汇合之后）

| 跳 | 位置 | 现状 |
|---|---|---|
| S1 SDK 契约 | `sdk/contract/compact.ts:7-11`，`UiCompactSessionOptions { signal?, sessionId?, force? }`；`client.ts:278-280`；`index.ts:80-85` 导出 | 没有说明字段 |
| S2 SDK 的 JSON-RPC 方法（非 TUI 的 SDK 客户端） | `server/protocols/jsonrpc/client.ts:550-555`；`rpc-route.ts:645-651`；`protocol.ts:45` | 客户端发 `[options]`（去掉 signal）；服务端把 `params[0]` 原样展开，不校验 |
| S3 持久化适配器 | `agent/adapters/ui-persistent.ts:594-599` | 透传 |
| S4 进程内适配器 | `agent/adapters/ui-inprocess.ts:4695-4768`，`compactSessionInternal`；调 runtime 在 L4729-4736 | 传 `{ workdir, signal, force, reasoning, projectRoot, sessionId }` |
| S5 runtime 类型 | `agent/adapters/ui-runtime/types.ts:60-67` | `{ workdir?, signal?, reasoning?, force?, projectRoot, sessionId }` |
| S6 runtime 组合层 | `agent/adapters/ui-runtime/composition.ts:1824-1870` | 调 `contextManager.compact(sessionId, { runModel, signal, …, force, isSubagent: false, … })` |
| S7 核心选项 | `agent/core/context/types.ts:177-195`，`CompactOptions` | 没有说明字段 |
| S8 ContextManager | `agent/core/context/context-manager.ts:1854-1879` `compact`；`1570-1608` `compactUnlocked`，在 L1593-1605 构造 `runCompaction({...})` 的请求 | — |
| S9 请求类型 | `context-manager.ts:129-145` `CompactionRequest`；`147-149` `AcceptedCompactionRequest` | 没有说明字段 |
| S10 摘要请求 | `context-manager.ts:671-694`，`summaryRequest(request, bodyTokens)`，末尾追加 `{ role: "user", content: COMPRESSION_PROMPT }` | 三个调用点：L800（`requestForSummaryHistory`，模式 A 裁剪后重建）、L912（`generateSummaryCandidate`）、L1299（`runCompactionCore` 里**用来测容量**） |
| 自动压缩 | `context-manager.ts` `prepareTurnUnlocked` 1708 起，`runCompaction` 在 L1763-1779，由 `core/lifecycle/lifecycle.ts` 约 1930-1946 经 `prepareTurn` 调用 | 自己构造 `CompactionRequest`，不经过 S1～S8 |

### 1.3.4 日志和事件

| 位置 | 现状 |
|---|---|
| `agent/host/command-record.ts:150-156`，`buildUiCommandDetails` 的 `compactSession` 分支 | REST 和 SDK 方法调用时记录 `{ force, hasExplicitSessionId }` |
| `agent/host/command-record.ts:182-188`，`executeCommand` 分支 | TUI 走这条，只记 `{ argumentCount, hasSessionId }`，看不到 compact 的细节，也不记参数原文 |
| `agent/core/context/events.ts:58-64`，`context.compaction.started` | 字段：作用域加 `attemptId`。手动和自动都会发 |

## 1.4 文档与实现对照

| 文档 | 说的 | 本议题之后 |
|---|---|---|
| `docs/ohbaby-web/ui/slash-commands/structured-overlays.md:93-104` | compact 请求体是 `{force}` | 要加说明字段和输入框 |
| `docs/ohbaby-server/hono-app/02-web-api-surface.md:35` | 列了 compact 路由 | 补请求体 |
| `docs/ohbaby-web/dfd-interface.md:43, 82` | compact 数据流 | 补字段 |
| `docs/core/context/dfd-interface.md:121-132` | 手动压缩一节 | 补“手动压缩可带说明，自动不带” |
| `docs/core/context/data-model.md:141` 起 | 压缩相关数据 | 确认是否需要提一句“不保存说明” |
| `docs/ui/views/help-view.md:22` | 命令帮助 | 用 `/compact [instructions]` 展示新语法，说明旧参数也当作说明、只压当前会话 |

## 1.5 跨模块一致性

- 两个入口在 S1（SDK 契约）汇合，之后只有一条路。所以字段只需在 S1 之后加一次，入口各自负责把文字送到 S1。
- 自动压缩不经过 S1～S8，天然不会带上说明，不需要额外判断。
- S10 的三个调用点里有一个是测容量的。如果只在发请求时拼说明、测容量时不拼，长说明可能让请求超窗而容量检查没发现。

## 1.6 改动影响面

- 4 个包会动：`ohbaby-agent`（命令、适配器、runtime、core/context、日志）、`ohbaby-sdk`（契约）、`ohbaby-server`（REST、OpenAPI、JSON-RPC 校验）、`ohbaby-web`（面板、钩子、客户端）。`ohbaby-cli` 的 TUI 不用改（invocation 原样透传）。
- REST 和 SDK 增加可选字段。TUI 的旧命令语法有变化，见 02 §2.6。

## 1.7 SWE 原则审视摘要

- **数据流优先**：这是一条“一个可选字符串从入口流到提示词”的纵切，最容易出错的是中途某一跳把字段丢掉（W6 现在就会丢掉 `force` 以外的字段）。从真实入口断言最终发出的摘要请求；在会改写或丢弃字段的协议边界补断言。
- **不破坏共享代码**：`parseSessionIdArg` 被 `/resume` 共用。`/compact` 改为直接用 `rawArgs` 和 `body`，不再调用它，它本身不改。
- **YAGNI**：不加长度上限、不保存、不做常驻说明、不做预填，都是用户确认过的。

## 1.8 与既有文档关系

上一轮压缩议题的手动压缩流程是权威，本议题只加一个可选输入，不改流程。§1.4 列出的文档在实施时同步。
