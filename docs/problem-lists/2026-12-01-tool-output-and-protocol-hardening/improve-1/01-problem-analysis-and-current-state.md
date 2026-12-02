# 1. 问题基线与当前实施状态（improve-1）

> 时间口径：分析基于仓库 `main @ 370e5160`（2026-12-01）。本文只描述当前代码现状与缺陷，不混入目标态设计。

---

## 1.1 问题陈述

1. **Anthropic 协议缺少原生工具报错信号，且协议字段扩张存在隐性炸弹**：`ModelMessage`（`role: "tool"`）没有 `isError` 字段，Anthropic 适配器不发 `is_error: true`；与此同时，`openai-responses.ts` 对 `tool` 消息执行严格键白名单校验，任何新增字段若未同步放行会直接抛 `ModelRequestValidationError`。
2. **Anthropic 摘要边界与取消说明的拼接**。摘要在 `messageBoundary` 处直接拼接，历史末尾为 `user` 或 `tool` 时可能产生相邻的 `user`。历史中若有已提交的无工具步骤以及该步的取消说明，`serializer.ts:80-92` 会投影出相邻的两条 `assistant`。
3. **空工具结果原样发往上游，且 Anthropic 空数组分支存在 Bug**：`anthropic.ts:99-118`、`openai-compatible.ts:134-139`、`openai-responses.ts:130-137` 直接透传空串 `""`（而 `anthropic.ts:118` 收到空文本块数组时因 `if (textContent)` 为假，会跌落 `JSON.stringify([])` 发成字面量 `"[]"`）；工具正文为空不代表整条结果为空。`serializer.ts` 还会调用共享投影，MCP 的唯一返回值可能只在 `metadata.structuredContent`。只有最终可见内容仍为空时，严格网关才可能拒收这条空结果。
4. **跨厂商切模型缺少 `tool_call_id` 合法化，且存在跨轮/同轮重名与 `index` 拼串缺陷**：各厂商对 `tool_call_id` 字符集与长度约束互不兼容；`lifecycle.ts:574-575` 的默认补 ID 计数器每轮重置为 1；OpenAI 兼容代理同一轮吐出重复 `callId`（如两个 `call_0`）会在 `lifecycle.ts:2011` 直接抛 `ToolDeliveryError` 并把重复 `pending` 留在 SQLite；`streaming.ts:603-629` 在代理省略或复用 `toolCall.index` 时会静默覆盖前一条调用并把两段 JSON 拼成 `{"a":1}{"b":2}`。
5. **Anthropic 历史回放 `parseToolInput` 缺少异常兜底**：非同源历史中只要混入一条畸形或非对象 `argumentsJson`，切到 Anthropic 时就会抛出不可重试的 `ModelRequestValidationError`，整条会话永久卡死。
6. **发送层缺少 UTF-16 孤立代理字符清洗**：`packages/ohbaby-llm` 没有任何代理对清洗机制，一旦上游截断、MCP 输出或历史记录带入孤立代理字符，发送 JSON 会触发持续性 HTTP 400。

---

## 1.2 已确认的产品/技术分界

依据 [00-discussion.md](./00-discussion.md)：

- **本轮负责**：`packages/ohbaby-llm` 协议与发送层防线 + `serializer.ts` 透传 `isError` + `lifecycle.ts` 默认 `callId` 唯一化。
- **不在本轮**：畸形参数 JSON 软容错与源头 `.slice()` 修复（归 [improve-2](../improve-2/00-discussion.md)）；MCP 输出治理与工具排序（归 [improve-3](../improve-3/00-discussion.md)）；`finishReason === "length"` 续跑（归 `2026-12-01-agent-loop-hardening`）。

---

## 1.3 `services/providers` 与 `core/llm-client` 现状

### 1.3.1 goals-duty

- **文档说**：[docs/services/providers/goals-duty.md](../../../services/providers/goals-duty.md) 规定 Provider 负责把协议无关的 `ModelMessage[]` 合法投影为各厂商 wire 参数；[docs/core/llm-client/goals-duty.md](../../../core/llm-client/goals-duty.md) 规定 `prompt-cache.ts` 解析缓存策略并下发控制指令。
- **代码做**：各 Provider 直接透传 `callId` 与原始文本，不承担跨厂商 `tool_call_id` 合法化与孤立代理字符清洗。
- **Gap**：跨厂商切模型后产生的协议差异落在「调用方不管、Provider 也不管」的灰色地带。

### 1.3.2 architecture

- `packages/ohbaby-llm` 保持零 workspace 依赖，对外暴露三个 Provider 工厂：
  - `packages/ohbaby-llm/src/providers/anthropic.ts`
  - `packages/ohbaby-llm/src/providers/openai-compatible.ts`
  - `packages/ohbaby-llm/src/providers/openai-responses.ts`
- 三者均遵循 `buildRequestParams(request, ...) → client.*.create(params)` 的发送结构（分别位于 `anthropic.ts:758-765`、`openai-compatible.ts:464-468`、`openai-responses.ts:210-219`），且在 `buildRequestParams` 内部调用 `nativeOutputForMessage(message, origin)`（`native-state.ts:147-160`）做同源校验。
- **架构隐患**：若在 `buildRequestParams` 之前改写文本或 `callId`，会破坏 `validateNativeProjection`（`native-state.ts:202-226`）的严格一致性断言，也可能误修改调用方冻结的 `PreparedModelRequest`。

### 1.3.3 data-model

- `ModelMessage` 的 `tool` 变体位于 `packages/ohbaby-llm/src/providers/types.ts:157-161`：
  - 当前只有 `{ readonly role: "tool"; readonly callId: string; readonly content: string | readonly ModelTextPart[] }`，缺少 `isError?: boolean`。
- `openai-responses.ts:131` 使用 `allowedKeys(message, ["role", "content", "callId"], "tool message")`（校验 `Reflect.ownKeys(value)`，见 `openai-responses.ts:30-39`），连值为 `undefined` 的额外自有属性都会被拒。

### 1.3.4 dfd-interface

- **Anthropic 摘要边界数据流**：
  1. `context-manager.ts:671-694` 在原 `request.messages` 末尾追加 `{ role: "user", content: COMPRESSION_PROMPT }`。
  2. `prompt-cache.ts:238-259` 在 `purpose === "context-summary"` 且策略为 `anthropic-top-level-auto` / `anthropic-explicit-last-block` 时设置 `messageBoundary = messages.length - 2`。
  3. `anthropic.ts:408-431` 分别对 `slice(0, messageBoundary + 1)` 和 `slice(messageBoundary + 1)` 独立调用 `convertMessages()`，再执行 `convertedMessages.messages.push(...)`（`L427-L430`）。
  4. 结果：当 `messages[messageBoundary]` 是 `user`（如新提问、steer、reminder、`<context_summary>`）或 `tool`（被 `flushToolResults` 刷成 `role: "user"`）时，绕过 `appendUserText`（`anthropic.ts:203-218`），发出相邻两条 `role: "user"`；而在 `observe-only` 策略下（`messageBoundary === undefined`），单次 `convertMessages()` 会把两者合并成一条 `user`。
  5. 此外，`anthropic.ts:427-430` 只推了 `.messages`，若边界之后存在 `system`/`developer` 消息会被静默丢弃。
- **Anthropic `parseToolInput` 回放数据流**：
  - `anthropic.ts:133-147` 对非空字符串直接 `JSON.parse(rawArguments)` 且要求结果为非 `null` 非数组对象；无 `try/catch`，抛错后被 `anthropic.ts:757-761` 包装为不可重试的 `ModelRequestValidationError`。
- **跨厂商 `tool_call_id` 数据流**：
  - `anthropic.ts:180,277`、`openai-compatible.ts:137,171`、`openai-responses.ts:117,134` 均直接原样透传 `callId`。
  - 实测已知冲突：Kimi/Moonshot 生成 `functions.read:0`（含 `.` 和 `:`，违背 Anthropic `^[A-Za-z0-9_-]+$`）；OpenAI Responses 或代理网关生成 41–64+ 字符或含 `|` 的 ID（违背官方 OpenAI Chat 40 字符上限及 Anthropic 字符集）。

### 1.3.5 use-case

- **场景 A（中途切模型）**：用户在会话里先用 Kimi 或 OpenAI Responses 跑了几轮工具调用，再按 [2026-10-25-session-model](../../2026-10-25-session-model/README.md) 切到 Anthropic 或官方 OpenAI Chat，`updateSessionModelInternal`（`packages/ohbaby-agent/src/adapters/ui-inprocess.ts:3646-3690`）不改历史；下一轮请求直接把旧 `callId` 发给新厂商，触发 HTTP 400。
- **场景 B（Anthropic 自动压缩）**：工具执行完毕后触发自动摘要，历史末尾为 `tool`（转 `user`）或 `user`，在严格 Anthropic 兼容网关上因相邻双 `user` 报错。
- **场景 C（异常字符毒化）**：历史某条工具输出含孤立代理字符，后续每轮重放均稳定 400。

### 1.3.6 non-functional

- **不可变性约束**：`prompt-cache-wire.contract.test.ts:423,721,1136` 与 `anthropic.test.ts:201` 要求 Provider 不得修改调用方传入的 `request.messages` 与 `request.tools`。
- **零额外开销要求**：正常有效 UTF-16 文本和合法同源 ID 不应引入冗余深拷贝或改变缓存字节。

### 1.3.7 test

- 现有单测/契约测：
  - `packages/ohbaby-llm/src/providers/anthropic.test.ts` 未覆盖 `is_error`、`parseToolInput` 异常历史回放、跨厂商非法 `callId` 合法化、孤立代理字符清洗。
  - `packages/ohbaby-agent/src/core/context/prompt-cache-wire.contract.test.ts:403-419,1265-1275` 当前**反向锁死了**摘要双 `user` 的旧 wire 形态，修改合并逻辑时须同步更新这两处断言。
  - `packages/ohbaby-llm/src/providers/openai-responses.unit.test.ts` 未覆盖 `role: "tool"` 携带 `isError` 的白名单放行测试。

---

## 1.4 `core/context` 与 `core/lifecycle` 现状

- **`serializer.ts`**（`packages/ohbaby-agent/src/core/context/serializer.ts:194-198`）：
  - 当前无论 `ToolPart.state.status` 是 `"completed"`、`"error"`、`"aborted"` 还是未完成中断兜底（`"pending"` / `"running"`），统一输出 `{ role: "tool", callId: part.callId, content }`，未输出 `isError`。
  - 注意：`bash` 正常结束但 exit code 非 0 时，`bash.ts:461-474` 正常 resolve，`scheduler.ts:1790-1791` 记为 `status: "success"`，`lifecycle.ts:317-324` 持久化为 `ToolPart.state.status = "completed"`；MCP `isError: true` 会抛 `McpToolExecutionError` 落为 `ToolPart.state.status = "error"`。因此 `serializer.ts` 仅凭 `part.state.status !== "completed"` 即可精确区分「工具调用失败/中断」与「bash 非 0 正常退出」。
- **`lifecycle.ts`**（`packages/ohbaby-agent/src/core/lifecycle/lifecycle.ts:222-230,251-266,405-417,574-575,1105-1115,1171-1189,1980-2012`）：
  - `createDefaultToolCallId()` 在 `runTurn()` 内部初始化 `let nextId = 1`，当兼容模型省略 `toolCall.id` 时，每次新 run 都会重新发出 `tool_call_1`，造成同会话历史内 `callId` 重复；且 `commitModelStep`（`L1173`）早于 `normalizeToolCalls`（`L1275`）执行，带 `modelState` 的兼容模型省略 `callId` 时会先撞穿 `store.ts:598`。
  - `normalizeToolCalls()`（`L251-L266`）只为空 `callId` 生成兜底 ID，不对**同轮内重复的非空 `callId`**（如兼容代理发出两个 `call_0`）去重；后续 `appendToolParts` / `commitModelStep` 落盘两条 `ToolPart` 后压缩成大小为 1 的 `Map<callId, ToolPart>`，在 `L2011-L2012` 触发 `ToolDeliveryError("Missing tool message part")` 并留下孤儿 `pending`。
  - 流式输出中途取消时，`markAssistantMessageError` 写入 `finish: "error"`（`lifecycle.ts:395-416`），回放只取中断说明（`serializer.ts:57-59`）。工具轮已提交后再取消，`lifecycle.ts:1411-1419` 追加中断事实，回放在全部配对结果之后发送说明（`serializer.ts:80-92`）。无工具步骤同时带已提交正文和取消说明的情形，可直接用历史记录验证。
- **`streaming.ts`**（`packages/ohbaby-llm/src/client/streaming.ts:603-629`）：
  - 累积 OpenAI Compatible `toolCallDeltas` 时仅按 `toolCall.index` 查槽位；若代理省略 `index` 或复用 `index: 0` 发送第二条带不同 `id` 的并行调用，会静默覆盖前一条的 `callId`/`name` 并将两段 JSON 拼成损坏字符串。

---

## 1.5 跨模块一致性与文档对照

| 权威文档 | 文档说 | 代码做 | Gap / 冲突 |
|---|---|---|---|
| `docs/services/providers/data-model.md#L13` | `tool` 消息仅以 `callId` 关联 | `types.ts:157-161` 无 `isError` | 扩展可选 `isError?: boolean` 需同步文档 |
| `docs/services/providers/architecture.md#L37-L39` | Provider 负责严格请求投影与校验 | `anthropic.ts` 缺 `is_error`、摘要双 `user`、`parseToolInput` 无兜底、三 Provider 无 `callId` 合法化与代理对清洗 | 需补充 wire 边界护栏与容错规则 |
| `docs/core/llm-client/architecture.md#L24-L30` | `prompt-cache` 下发缓存控制指令 | `prompt-cache.ts:239-259` 设 `messageBoundary`，但边界合并行为未定义 | 需明确摘要边界与 `cache_control` 共存契约 |
| `docs/core/lifecycle/dfd-interface.md#L10,L37` | 假定 `callId` 唯一关联调用与结果 | `lifecycle.ts:574-575` 局部计数器跨轮重名 | 代码违背文档隐含唯一性假设 |
| `docs/core/context/data-model.md#L211-L220` | 定义工具配对与元数据投影 | `serializer.ts:194-198` 未透传 `isError` | 需补充错误态投影规则 |

---

## 1.6 改动影响面（现状视角）

- `packages/ohbaby-llm/src/providers/`：`types.ts`、`anthropic.ts`、`openai-compatible.ts`、`openai-responses.ts` 均位于当前协议投影与出站构造主路径上。
- `packages/ohbaby-agent/src/core/context/serializer.ts`：当前是 `ToolPart` 投影为 `role: "tool"` 消息的唯一汇聚点。
- `packages/ohbaby-agent/src/core/lifecycle/lifecycle.ts`：`createDefaultToolCallId` 与 `commitModelStep` 位于工具调用落盘与默认 ID 补齐路径上。
- 不涉及数据库 schema 变更，不涉及 `ohbaby-sdk` 或前端协议变更。

---

## 1.7 SWE 原则审视摘要

- **依赖方向与职责归位**：当前 `packages/ohbaby-llm` 保持零 workspace 依赖，但协议级兼容（跨厂商 `callId` 合法化、`is_error` 语义、摘要角色交替与出站编码清洗）目前落在调用方与适配器之间的灰色地带，应由协议适配层统一兜底，而不污染上层历史存储。
- **信息隐藏与零副作用**：调用方传入的 `PreparedModelRequest` 已深冻结；任何协议级兼容改写都必须保持纯出站投影，不得修改冻结入参或破坏 `sameModelOrigin` 原生校验。
- **反过度设计**：跨厂商切模型已有丢弃跨源 `modelState` 的既有机制，当前无需引入跨协议伪造推理块或外部依赖库。
