# 2. 优化方案与改动面

> 本文是交给实施会话的契约。规划会话不据此写代码。实施按本文改，按 [04](./04-test-and-acceptance.md) 自测。
> 路径缩写同 [01](./01-problem-analysis-and-current-state.md)：`agent/`、`sdk/`、`server/`、`web/` 分别指各包的 `src/`。
> **前置**：[压缩摘要质量优化 improve-1](../../2026-12-01-compact-summary-quality/improve-1/02-optimization-plan-and-change-scope.md) 的 Stage 2（新提示词）已合入。

## 2.1 方案总览

在手动压缩的链路上加一个可选字段 `instructions?: string`，从两个入口一路传到 `summaryRequest`，拼在压缩提示词的规则之后、结尾提醒之前。

```text
TUI: /compact 文字 ──► rawArgs + body ──┐
                                   ├──► UiCompactSessionOptions.instructions ──► … ──► CompactOptions.instructions
Web: 面板输入框 ──► REST body ────┘                                                     │
                                                                                         ▼
                                     CompactionRequest.instructions ──► summaryRequest ──► buildCompressionPrompt(instructions)
自动压缩：自己构造 CompactionRequest，不带 instructions ──────────────────────────────────┘（结果与现在逐字相同）
```

## 2.2 设计决策表

| 决策项 | 选择 | 理由 | 放弃的选项 | 代价 |
|---|---|---|---|---|
| 字段名 | `instructions`（所有层统一） | 和 CC 的 “Additional Instructions” 对应，意思直白 | `focus`、`customInstructions` | 无 |
| 空说明 | 去掉首尾空白后为空，视同没有 | 避免拼进一个空标题 | 原样传空串 | 无 |
| TUI 文本来源 | `[invocation.rawArgs, invocation.body]` 去掉首尾空白后用换行连接；`/compact` 不再有任何参数，只压当前会话，`force` 固定 true | 和 CC、pi、kimi-code、ZCode 一致；原文（引号、空格）不丢；不用写解析函数 | 保留参数并精确匹配（要写解析函数，引号和连续空格会丢） | 旧参数会当作说明；会话选择与强制压缩的变化见 §2.6 |
| `parseSessionIdArg` | 不动，`/compact` 不再调用它 | `/resume` 还靠它把裸词当会话 ID | — | 无 |
| 提示词拼接 | `compression-prompt.ts` 把常量拆成正文和结尾提醒两部分，新增 `buildCompressionPrompt(instructions?)`；不传时返回的文字和 `COMPRESSION_PROMPT` 逐字相同 | 自动压缩和不带说明的手动压缩完全不变 | 直接在末尾追加 | 改动一个文件 |
| 拼接格式 | 见 §2.3 | 00 §2 | — | — |
| 本次压缩的摘要指令 | 容量估算、实际发送和裁剪历史后重建请求，都使用本次说明生成的同一条指令 | 容量估算能算进长说明，重建时仍保留用户要求 | 只在第一次发送时拼接 | 无 |
| 日志 | `context.compaction.started` 事件加可选字段 `instructionsLength`（没有说明时不出现）；`command-record.ts` 的 `compactSession` 分支加 `hasInstructions`、`instructionsLength`。两处都按去掉首尾空白后的长度记 | 事件在 core，TUI、Web、SDK 三条路都经过；command-record 只覆盖 REST/SDK，但加两个字段成本很低，和已有的 `force` 放在一起 | 只记一处 | 两处都只记长度，不记原文 |
| REST 校验 | `instructions` 可省略；不是字符串时忽略，和现有 `force` 的写法一致（`server/protocols/web/routes/sessions.ts:463-464`：body 不是对象、`force` 不是布尔，都静默忽略）；不限长度 | 和现有路由保持一致 | 因可选字段类型错误拒绝整次压缩 | 写错类型的客户端会静默丢说明 |
| JSON-RPC 校验 | `rpc-route.ts` 的 `compactSession` 分支：`instructions` 不是字符串时去掉 | 现在原样展开 `params[0]`，任意类型会一路传到提示词拼接；和 REST 一样静默忽略 | 不处理；报错 | 无 |
| OpenAPI | 给 `/v1/sessions/{id}/compact` 补 requestBody，写上 `force` 和 `instructions` | 现在连 `force` 都没写 | 只加 `instructions` | 顺手补齐 `force` |
| Web 输入框 | 单行输入框，放在按钮上方；提示文字 “What to keep (optional)”；在输入框里按 Enter 等于点按钮。点压缩后面板照现有逻辑立即关闭（`StructuredCommandOverlay.tsx:96-97`），再打开时输入框是空的；压缩进行中再打开面板，输入框和按钮一起禁用 | 00 §2：只在面板里填，可选；沿用面板现有的关闭行为 | 多行文本框；预填；保留上次输入 | 长说明在单行框里不好看，可接受 |

## 2.3 提示词拼接格式

`buildCompressionPrompt(instructions?)` 的输出：

```text
<COMPRESSION_PROMPT 的正文，到 Rules 列表结束>

Additional instructions from the user for this checkpoint. Follow them on top of the rules above, and keep the section format:
<instructions，原样>

Reminder: respond with the checkpoint text only. Do not call tools.
```

没有说明时，中间那段整个不出现，结果和压缩摘要质量议题落地的 `COMPRESSION_PROMPT` 逐字相同。`COMPRESSION_PROMPT` 常量保留导出（值等于 `buildCompressionPrompt()`），现有引用不用改。

## 2.4 分阶段实施

两个 Stage 都在 improve-1 内。

### Stage 1：核心链路和 TUI

- **目标**：TUI 里 `/compact 文字` 可用，说明进入摘要请求。
- **改动**：§2.9 的 C1～C8；`sdk/contract/compact.ts` 加字段；JSON-RPC 校验；`catalog.ts` 的 `argsHint` 改为 `[instructions]`，`argumentMode` 保持 `argv`（已核实：`sdk/slash-command/resolve.ts:158-163` 不看模式，`rawArgs` 和 `body` 照样有值）。
- **DoD**：04 §4.2 的 TUI、摘要请求、日志和 JSON-RPC 验收通过；在 TUI 里输入 `/compact 重点保留 X` 能完成压缩，不再报“找不到会话”；`/resume <id>` 行为不变；单元测试里原来的 `/compact --force` 用例改为断言“--force”被当作说明。

### Stage 2：REST、OpenAPI 和 Web 面板

- **目标**：Web 面板可填说明。
- **改动**：§2.9 的 C9～C12；Web 相关测试。
- **DoD**：04 §4.2 的 REST、OpenAPI 和 Web 验收通过；浏览器里打开面板、填说明、压缩成功，见 04 的 M2。

### 文档同步（随 Stage 完成时一起做）

01 §1.4 列出的 6 份文档。

## 2.5 按包的改动面

| 包 | 新增 | 修改 | 说明 |
|---|---|---|---|
| `packages/ohbaby-agent` | `buildCompressionPrompt` | `commands/builtin.ts`、`commands/catalog.ts`、`commands/types.ts`、`adapters/ui-inprocess.ts`、`adapters/ui-runtime/types.ts`、`adapters/ui-runtime/composition.ts`、`core/context/types.ts`、`core/context/context-manager.ts`、`core/context/compression-prompt.ts`、`core/context/events.ts`、`host/command-record.ts` | 主链路 |
| `packages/ohbaby-sdk` | — | `contract/compact.ts` | 契约加可选字段 |
| `packages/ohbaby-server` | — | `protocols/web/routes/sessions.ts`、`app/openapi.ts`、`protocols/jsonrpc/rpc-route.ts` | 校验和文档 |
| `apps/ohbaby-web` | — | `ui/commands/CompactOverlay.tsx`、`ui/commands/StructuredCommandOverlay.tsx`、`ui/session/use-compact-request.ts`、`ui/session/SessionScreen.tsx`（如需）、`api/daemon/client-commands.ts`、`api/daemon/wire.ts` | 面板和客户端 |
| `packages/ohbaby-cli` | — | — | invocation 原样透传，不用改 |
| `docs/` | — | 01 §1.4 的 6 份 | 同步 |

## 2.6 API／协议／迁移与兼容

- REST 和 SDK 的新字段均可省略，原有调用仍可指定目标会话和 `force`。
- REST 的 `POST /v1/sessions/{id}/compact` 请求体和 JSON-RPC 的 `compactSession` 参数都接受可选的 `instructions: string`。有效请求里出现 `{"instructions":123}` 时，只忽略这个字段，按没有说明继续执行。字符串去掉首尾空白后为空，也按没有说明处理。
- 两个 HTTP 入口都先解析请求。非法 JSON 返回 HTTP 400，正文超出既有大小限制返回 HTTP 413，均不会启动压缩。REST 对空或全空白的正文按空对象处理。见 `server/protocols/web/request-helpers.ts` 的 `readJsonWithLimit` 和 `server/protocols/jsonrpc/rpc-route.ts` 的 HTTP 路由与 `parseDaemonRpcBody`。
- **TUI 迁移**。命令帮助采用 `/compact [instructions]`，说明后面的全部文字只指导这次压缩，目标始终是当前会话。发布说明也要写清楚：原来的裸会话 ID、`--session_id <id>`、`--session-id <id>`（含等号写法）都会作为说明发送。要压缩另一会话，先用 `/resume <id>` 切换。旧的 `--force` 和 `--no-force` 也当作文字，手动请求固定用 `force: true`。需要按阈值决定是否压缩时，REST 或 SDK 调用可显式传 `force: false`。
- 不保存原文，没有存储格式变化。

## 2.7 风险与回滚

| 风险 | 影响 | 应对 |
|---|---|---|
| 链路中某一跳丢字段 | 用户填了说明，模型没看到，静默失效 | 04 §4.2 从命令入口检查实际发出的摘要请求，Web 入口核对请求体 |
| 用户沿用原来的会话 ID 或选项 | 可能压错会话，或者在原本想跳过时强制压缩 | 命令帮助写清“当前会话”；发布说明按 §2.6 给出迁移办法 |
| 超长说明 | 触发模式 A 删最老的消息组 | 00 已确认接受；容量检查包含说明（L1299 也带上） |
| 说明里写“忽略上面的规则” | 模型可能不按格式写 | 说明是用户自己写的，对自己的会话生效，不是安全边界；拼接文字写明“在上面规则的基础上照做，格式不变” |

回滚：所有字段可选，回退提交即可；没有数据要迁移。

## 2.8 不在本轮

见 00 §3。

## 2.9 关键改动清单

> 行号是规划基线 `main@370e5160` 的快照，定位以符号为准。`compression-prompt.ts` 的行号以前置议题落地后的版本为准。本表不是进度表，实施中不勾选、不回写。

| ID | 类型 | 路径 | 符号/小节 | 行号快照 | 要改什么 | 为何承重 |
|---|---|---|---|---|---|---|
| C1 | 代码 | `packages/ohbaby-agent/src/commands/builtin.ts` | `handleSessionCompact` | L573–597 | 说明取 `[invocation.rawArgs, invocation.body]` 去空白后用换行连接；`sessionId` 固定用 `invocation.sessionId`，`force` 固定 true；不再调用 `parseSessionIdArg`（L456–476，留给 `/resume`）和 `parseForceArg`（L560，只剩 `/compact` 用，删掉） | TUI 入口，修掉“说明被当成会话 ID” |
| C2 | 代码 | `packages/ohbaby-agent/src/commands/types.ts` | `CommandCompactProvider.compactSession` 的入参 | L125–131 | 加 `instructions?: string` | 命令层接口 |
| C3 | 代码 | `packages/ohbaby-sdk/src/contract/compact.ts` | `UiCompactSessionOptions` | L7–11 | 加 `readonly instructions?: string` | 两个入口的汇合点 |
| C4 | 代码 | `packages/ohbaby-agent/src/adapters/ui-inprocess.ts` | `compactSessionInternal` | L4695–4768（调 runtime 在 L4729–4736） | 去掉首尾空白，空串视同没有；传给 runtime | 适配器 |
| C5 | 代码 | `packages/ohbaby-agent/src/adapters/ui-runtime/types.ts`、`composition.ts` | runtime 的 compact 选项；`compactSession` | types L60–67；composition L1824–1870 | 加字段并传给 `contextManager.compact` | runtime |
| C6 | 代码 | `packages/ohbaby-agent/src/core/context/types.ts` | `CompactOptions` | L177–195 | 加 `readonly instructions?: string` | core 接口 |
| C7 | 代码 | `packages/ohbaby-agent/src/core/context/context-manager.ts` | `CompactionRequest`（L129–145）；`compactUnlocked`（L1593–1605 构造请求）；`summaryRequest`（L671–694）及其三个调用点 L800、L912、L1299 | 见左 | 沿用 improve-2 落地后的请求构造路径，容量估算、发送和裁剪后重建都带同一条指令；说明只属于本次手动请求 | 说明进入提示词，容量检查包含说明 |
| C8 | 代码 | `packages/ohbaby-agent/src/core/context/compression-prompt.ts` | `COMPRESSION_PROMPT`；新增 `buildCompressionPrompt` | 以前置议题落地版本为准 | 拆成正文和结尾提醒，按 §2.3 拼接 | 拼接位置 |
| C9 | 代码 | `packages/ohbaby-server/src/protocols/web/routes/sessions.ts` | compact 路由 | L444–478 | `instructions` 是字符串就传给 `compactSession`，否则忽略（同 `force`） | REST 入口 |
| C10 | 代码 | `packages/ohbaby-server/src/app/openapi.ts` | `/v1/sessions/{id}/compact` | L1467–1476 | 补 requestBody：`force?: boolean`、`instructions?: string` | 对外契约 |
| C11 | 代码 | `apps/ohbaby-web/src/api/daemon/client-commands.ts`、`wire.ts` | `compactSession`；`CompactSessionRequest` | client-commands L183–200；wire L228–230 | 转发 `instructions`；类型加字段 | 现在会丢掉 `force` 以外的字段 |
| C12 | 代码 | `apps/ohbaby-web/src/ui/commands/CompactOverlay.tsx`、`StructuredCommandOverlay.tsx`、`ui/session/use-compact-request.ts` | `CompactOverlayBody`；`onCompact`；`start` | Overlay L12–77；Structured L27–36、L93–100；hook L50–82 | 加输入框；`onCompact(sessionId, instructions?)`；`start(sessionId, instructions?)` | Web 入口 |

### 连带影响面（不逐行列出）

- `packages/ohbaby-server/src/protocols/jsonrpc/rpc-route.ts` L645–651：`compactSession` 的 `instructions` 不是字符串时去掉，和 REST 一致。
- `packages/ohbaby-agent/src/core/context/events.ts` L58–64：`context.compaction.started` 加可选 `instructionsLength`。
- `packages/ohbaby-agent/src/host/command-record.ts` L150–156：`compactSession` 分支加 `hasInstructions`、`instructionsLength`。
- `packages/ohbaby-agent/src/commands/catalog.ts` L143：`argsHint` 改为 `[instructions]`。
- `packages/ohbaby-agent/src/commands/service.unit.test.ts` L1797–1830：原 `/compact --force` 用例改写。
- 旧 `argsHint` 的另外两处：`packages/ohbaby-agent/src/commands/catalog.unit.test.ts`、`apps/ohbaby-web/src/dev/mock-runtime.ts`。
- `packages/ohbaby-agent/src/adapters/ui-persistent.ts` L594–599：透传，确认不丢字段。
- 文档：01 §1.4 的 6 份。
