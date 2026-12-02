# 2. 优化方案与改动面（improve-1：LLM 协议与发送层加固）

> 本文是交给后续实施会话的规划契约（本规划会话不写代码）。按用户要求省略 §2.9 关键改动清单。

---

## 2.1 方案总览

本轮在 `packages/ohbaby-llm` 的出站投影边界建立四道零副作用护栏，并在 `ohbaby-agent` 补齐两处小接线，确保任何合法或历史跨厂商会话在发往 Anthropic / OpenAI Chat / OpenAI Responses 时都不再因协议细节或非法编码触发 400：

```text
ToolPart (SQLite 不可变事实)
  │
  ├─ streaming.ts: 累积 OpenAI 兼容 delta 时用编号或 ID 唯一定位参数片段，归属有歧义则本步零执行
  ├─ lifecycle.ts: commitModelStep 前统一补齐唯一默认 callId 并对同轮重复 callId 去重
  ├─ serializer.ts: 非 completed 工具状态投影可选 isError: true（仍沿用 JSON.stringify(input)）
  ▼
PreparedModelRequest（deepFreeze，调用方只读）
  ▼
packages/ohbaby-llm/src/providers/{anthropic, openai-compatible, openai-responses}.ts
  ├─ 1. 跨源 tool_call_id 按轮配对。合法且不冲突的 ID 保持原样，改写时加稳定短后缀
  ├─ 2. 协议投影：
  │     ├─ 全 Provider: 空工具结果统一兜底为 "(no tool output)"（顺手修 Anthropic 空数组变 "[]" Bug）
  │     ├─ Anthropic: is_error: true + 摘要 messageBoundary 合并进前一条 user（保 cache_control）
  │     │             + 在已提交的无工具步骤后附上该步紧邻的取消说明
  │     │             + parseToolInputForReplay 历史非对象/畸形 JSON 降级为 {}
  │     ├─ OpenAI Responses: allowedKeys 放行可选 isError（undefined/boolean，wire 忽略）
  │     └─ OpenAI Compatible: 保持忽略 isError，非同源外源 ID 统一 <= 40
  ├─ 3. buildRequestParams() 产出全新 wire params
  ├─ 4. sanitizeSurrogates(wireParams)（Node 24 isWellFormed 快路径，出站前统一兜底）
  ▼
client.*.create(wireParams)
```

---

## 2.2 设计决策表

| 决策项 | 选择 | 理由 | 放弃的选项 | 代价 |
|---|---|---|---|---|
| `ModelMessage (role: "tool")` 错误字段 | 增加可选 `readonly isError?: boolean`；仅在为 `true` 时写入该键，成功时省略 | 最小侵入、兼容现有契约快照与 `token-estimation`；Anthropic 获得原生报错语义 | 始终写入 `isError: boolean` | 需在 `openai-responses.ts` 白名单中显式放行 `"isError"` |
| `bash` 非 0 退出码是否设 `isError: true` | **不设**（保持 `ToolPart.state.status = "completed"`）；仅 `error` / `aborted` / 中断兜底设 `isError: true` | 对齐 `dsh` 与 `opencode`，兼容既有 `2026-08-18-web-tool-failure-presentation` 约定，避免 `grep`/`diff` 返回 1 被当成工具故障 | 全部非 0 退出码设 `is_error: true` 或维护命令豁免表 | 模型通过正文中的 `Exit code: N`（见 `improve-2`）识别命令失败 |
| 空工具结果兜底 | 三个 Provider 对已经投影、实际为空白的文本返回 `"(no tool output)"`，Anthropic 空文本数组同样处理 | 共享投影可能是 MCP 唯一结果。按最终可见内容判断可以保住 `0`、`false`、`""`、`null`，也能让严格网关收到有效文本 | 在工具正文为空时直接填占位 | 直接调用 `ohbaby-llm` 的空白文本也会得到同一占位 |
| Anthropic 摘要边界与取消说明 | 摘要的相邻 `user` 在缓存块后合并。已提交的无工具步骤和该步紧邻的取消说明一起发送，保留原生块顺序及独立模型轮次边界 | 工具轮的取消说明仍在全部配对结果之后；中途取消的半步只回放中断说明 | 按角色无条件合并相邻的原生消息 | 更新 `prompt-cache-wire.contract.test.ts` 的两处摘要断言，取消沿用已有失败历史用例 |
| Anthropic 历史 `parseToolInput` 兜底 | 拆分 `parseToolInputForReplay()`，非 native 路径回放遇到畸形或非对象 `argumentsJson` 时降级返回 `{}` | 防止跨模型或旧日志里一条畸形调用永久毒死 Anthropic 会话；不提前改变流式 `finalize()` 行为 | 继续直接抛 `ModelRequestValidationError` | 历史上极少数坏 JSON 在切到 Anthropic 时会以 `{}` 呈现（原始错误仍在 `tool_result` 正文里） |
| `tool_call_id` 合法化与同轮重复/`index` 容错 | ① `streaming.ts` 仅在归属唯一时拼接参数，有歧义时本步零执行；② `lifecycle.ts` 在 `commitModelStep` 前补齐唯一默认 ID 并对**同轮重复 `callId`** 去重（`__2`/`__3`）；③ 回放时保留合法且不冲突的 ID，必须改写时加稳定短后缀 | 同轮调用和结果各自配对，兼容旧库重名；同源原生 ID 优先保留 | 为缓存另外持久化映射 | 后续原生 ID 与已生成的完整 ID 真正撞名时，允许调整受影响的一对并重新计算对应前缀 |
| 非原生回放 `argumentsJson` 是否持久化原始格式 | **不做**，继续沿用 `serializer.ts` 直接 `JSON.stringify(part.state.input)` | 多数模型本就输出紧凑 JSON，与 `opencode`/`pi`/`ZCode` 一致；无需修改 `ToolState` 持久化结构（KISS） | 在 `ToolState` 全部终态新增原始 `argumentsJson` 字段 | 极少数带空格 JSON 的兼容模型在非原生路径回放时会按紧凑 JSON 序列化 |
| `sanitizeSurrogates` 落点 | 在 3 个 Provider 的 `buildRequestParams()` 之后、`client.*.create()` 之前递归清洗新构造的 wire 对象 | 同时保护直调 Provider 与经 `streamResponse` 调用；不破坏 `validateNativeProjection`；不修改冻结入参；覆盖 `system`、`messages`、`tools` 中可改写的文本与键，原生签名和不透明推理块原样保留 | 仅在 `streaming.ts` 入口或 `serializer.ts` 清洗 | 需遍历一次出站对象（利用 `isWellFormed()` 快路径，正常文本零分配） |

---

## 2.3 分阶段实施

> 以下 Stage 均属 `improve-1` 同一轮内纵切，实施完成后统一汇总写入 `improve-1/05-implementation-acceptance.md`。

### Stage 1：工具错误语义贯通、空工具结果兜底与 Anthropic 角色交替/回放修复

- **目标**：打通 `ModelMessage.isError` 到 Anthropic `is_error`，三 Provider 在收到共享投影渲染出的内容后统一兜底空文本结果，修复 `openai-responses.ts` 白名单、Anthropic 摘要边界与同一步的取消说明以及 `parseToolInput` 历史回放兜底。
- **改动文件清单**：
  - `packages/ohbaby-llm/src/providers/types.ts`：`ModelMessage`（`role: "tool"`）新增 `readonly isError?: boolean`。
  - `packages/ohbaby-llm/src/providers/anthropic.ts`：
    - `tool` 分支按 `rawMessage.isError === true` 输出 `is_error: true`。
    - `normalizeToolResultContent()`：当输入为 `""`、纯空白字符串、`null`/`undefined` 或空/纯空白文本块数组时，统一返回 `"(no tool output)"`（彻底修复 `L118` 空数组跌落 `JSON.stringify([])` 输出字面量 `"[]"` 的 Bug）。
    - Anthropic 回放已提交的无工具步骤时，若历史投影紧接着给出同一步的取消说明，将说明放在该步原有内容块之后。正文为空串时只发说明，避免空文本块。以该步的中断事实为依据，保留独立模型轮次的消息边界，同源 `thinking`、`signature`、`redacted_thinking` 的内容和顺序沿用已提交记录。
    - `buildRequestParams()` 的 `messageBoundary` 拼接逻辑：先对 prefix 执行 `applyLastBlockCacheControl()` 与 `applyStableSystemCacheControl()`，再合并 tail：
      - 若 prefix 末条已是 `role: "user"` 且 tail 首条为 `role: "user"`，当 prefix 末条 `content` 为空串 `""` 时直接以 `tailBlocks` 替换（绝不构造会被 Anthropic 400 拒绝的空文本块 `{ type: "text", text: "" }`），否则将 `tailBlocks` 追加到同一 `content` 数组、置于带 `cache_control` 的块之后，并确保任何 `tool_result` 块均位于非 `tool_result` 文本块之前（同时校验 `tail` 不得以 `role: "tool"` 开头）。
      - 摘要边界两侧若恰好都是 `assistant`，仍保留独立模型消息边界。只有已确认属于同一已提交无工具步骤的取消说明才随该步发送。
      - 若 tail 含 `system` 文本，当 `convertedMessages.system` 已是带 `cache_control` 的 `TextBlockParam[]` 数组时，必须追加一条独立的未缓存 `{ type: "text", text: tail.system }` 块，绝不拼改已缓存的 system 块。
    - 拆分出专供非 native 回放路径使用的 `parseToolInputForReplay()`，对畸形 JSON 或非 plain object 降级返回 `{}`；同时保持流式 `AnthropicNativeAccumulator.finalize()` 既有严格行为不变，留待 `improve-2` 随软容错统一调整。
  - `packages/ohbaby-llm/src/providers/openai-responses.ts`：`role: "tool"` 的 `allowedKeys` 增加 `"isError"`；校验条件为 `message.isError !== undefined && typeof message.isError !== "boolean"`（允许键值为 `undefined` 或 `boolean`），wire `function_call_output` 不输出该字段；`output` 字符串为空或纯空白时兜底为 `"(no tool output)"`。
  - `packages/ohbaby-llm/src/providers/openai-compatible.ts`：`role: "tool"` 转换时，仅当 `typeof message.content === "string" && message.content.trim() === ""` 时兜底为 `"(no tool output)"`（显式保留 `ModelTextPart[]` / `[]` 与 `cache_control` 原样透传语义，确保 `openai-compatible.test.ts:114-125,195-206` 既有透传契约零破坏）。
  - `packages/ohbaby-agent/src/core/context/serializer.ts`：`ToolPart.state.status !== "completed"`（即 `"error"`、`"aborted"`、未完成中断兜底 `"pending"`/`"running"`）时输出 `isError: true`，`"completed"` 省略该键。
- **完成定义（DoD）**：
  - Anthropic 单测验证 `is_error: true` 仅在错误工具结果上出现。
  - 最终结果仅有有效 `<tool_metadata>` 时完整保留，可见字段中 `structuredContent` 的值即使为 `false` 或 `null` 也有意义。三 Provider 收到空串或空白字符串工具结果（以及 Anthropic 收到空 `ModelTextPart[]`）均输出 `"(no tool output)"`，绝不发出 `""` 或字面量 `"[]"`；同时 `openai-compatible.test.ts:114-125,195-206` 的数组透传测试保持全绿。
  - Anthropic 摘要请求在末尾为 `user`（含空串边界）、`tool`、`assistant` 三种历史下均不产生相邻双 `user` 与空文本块，且 `cache_control` 仍准确落在摘要指令之前的最后一个合法块；`tail.system` 不污染已缓存 system 块。
  - 未完成就取消的步骤只回放中断说明。已提交的无工具步骤可附上同一步的说明，已有原生块及独立轮次边界保持原样。有工具时，调用和结果按 ID 配对后再发中断说明。
  - OpenAI Responses 接收带 `isError: true`、`isError: false`、`isError: undefined` 的工具消息不报错，非布尔值仍拒绝。
  - Anthropic 非 native 回放含畸形/非对象 `argumentsJson` 的历史消息降级为 `{}` 且不抛异常，且不误改流式 `finalize()` 行为。

### Stage 2：跨厂商 + 同轮 `tool_call_id` 合法化、去重与 `toolCall.index` 容错

- **目标**：消除跨厂商切换模型、历史跨轮重名、同轮重复 `callId` 与 OpenAI 兼容流缺失/复用 `toolCall.index` 导致的 400 或 `ToolDeliveryError` 崩溃，并修复默认 ID 生成跨轮撞车 Bug。
- **改动文件清单**：
  - `packages/ohbaby-llm/src/providers/types.ts`（`L65-L70`）、`openai-compatible.ts`（`L202`）与 `packages/ohbaby-llm/src/client/streaming.ts`（`L601-L630`）：
    - 将 `InterfaceProviderToolCallDelta.index` 声明为可选，OpenAI Compatible 按上游实际返回值透传编号。
    - 只有能唯一确定所属调用时才拼接参数。正常并行流按可区分调用的 `index` 或 `id` 续接；有编号的首片可以稍后补 ID。本步第一片仅有明确工具名时可以建立首个调用；随后没有编号和 ID 的纯参数片段，只有一个候选时才续接。
    - 两个调用复用同一编号时，后续片段仍可用明确 ID 区分。若片段只带已复用的编号，或同时缺少编号和 ID 且有多个候选，在累积分片处显式标记 `ProviderStreamInterruptedError(err, "protocol")`，按协议异常结束该步。本步所有工具都不执行，包括参数已收齐的调用。工具名和到达先后不能区分两个并行调用。
  - 三个 Provider 在构造请求时使用同一套 ID 改写规则，Anthropic 的摘要边界前后共用本次请求的映射。
    - 目标协议接受且没有冲突的历史 ID 保持原样。同源原生调用及其结果优先保留原 ID。遇到非法字符、超长、复合 ID 需拆分或历史重名，第一次改写就加上由完整原 ID 生成的稳定短后缀，并为后缀预留长度。重复出现的同一原 ID 可用出现次序区分。
    - 在每个 assistant 工具调用轮次内，把结果配回生成它的调用。旧库同轮同名按出现顺序配对。若之后的原生 ID 恰好与先前生成的完整 ID 撞名，保留原生 ID，让发生冲突的那一对使用另一个确定且可用的 ID。此时允许相关前缀重新计算，映射仅用于本次请求。
    - **分 Provider 规则**：
      - Anthropic：`[^A-Za-z0-9_-] -> _`，`maxLength = 64`，清洗后若为空串兜底为 `tool_call_<8-hex>`。
      - OpenAI Responses：先沿用既有 `string(callId, "callId", true)` 拒绝原始空串（不破坏 `openai-responses.unit.test.ts:337` 契约）；再对含 `|` 的复合 ID 取左侧主体、执行 `[^A-Za-z0-9_-] -> _`，`maxLength = 64`，仅在截取/清洗后变空（如 `"|fc_1"`）时兜底为 `tool_call_<8-hex>`。
      - OpenAI Compatible：对非 `sameModelOrigin` 的外源 ID 统一按 `maxLength = 40` 规整（覆盖官方 OpenAI、自定义 provider ID、Azure 与转发代理，不局限于 `options.id === "openai"`）；同源旧历史若存在跨轮/同轮重复 `callId` 同样做去重（`openai-compatible` 原生状态不含 `toolCalls`，不撞 `validateNativeProjection`）。
    - 后缀使用完整原值，包括复合 ID 的右半段。同样的历史与目标协议应得到同样的调用和结果 ID。
  - `packages/ohbaby-llm/src/providers/anthropic.ts`、`openai-compatible.ts`、`openai-responses.ts`：在 `buildRequestParams()` 中校验原始非空 `callId` 之后接入合法化器。
  - `packages/ohbaby-agent/src/core/lifecycle/lifecycle.ts`：
    - `createDefaultToolCallId()` 改用 `randomUUID()`（如 `tool_call_${randomUUID().replace(/-/g, "").slice(0, 16)}`），替代每轮重置为 1 的局部计数器。
    - 将 `normalizeToolCalls()` 提前到 `commitModelStep`（`L1171`）之前**单次执行**（后续 `L1275` 直接复用结果，不得二次归一化），同时负责省略 `callId` 补齐与**同轮内重复 `callId` 去重**（维护 `seen: Set<string>`，重复时按 `while (seen.has(candidate))` 递增 `__2`/`__3`... 避让同轮已有如 `"call_0__2"` 的 ID；仅针对不携带 native `toolCalls` 的 OpenAI Compatible 等调用，避免触碰 Anthropic/Responses 原生校验），彻底避免撞 `store.ts:598` 与 `lifecycle.ts:2011` `ToolDeliveryError`。
- **完成定义（DoD）**：
  - 正常交错的调用分别收到自己的参数，单调用缺编号或稍后补 ID 也能完成。两个调用后出现无标识参数片段，或复用编号后出现只带该编号的参数片段，两种情况均以协议异常结束，本步工具执行次数为零。
  - 同一步 OpenAI Compatible 返回 `["call_0", "call_0", "call_0__2"]` 时，在落盘前自动去重为互不碰撞的 3 个 ID，全部正常调度落盘，不触发 `ToolDeliveryError`。
  - Kimi（`functions.read:0`）、含 `|` 复合 ID（`call_1|fc_a` 与 `call_1|fc_b`）、70 字符超长 ID、历史跨轮重复 `tool_call_1`、旧库同轮重复 `call_0`（FIFO 配对）、以及外源 `call:a` 排在同源原生 `call_a` 之前的抢占场景，在三 Provider 下全部合法、无碰撞、call/result 1:1 匹配。追加普通调用后既有映射保持稳定；追加与已生成完整 ID 同名的原生调用后，原生 ID 保留，每条结果仍配回原来的调用。
  - 同源 native 回放路径 ID 字节零变化；`openai-responses.unit.test.ts:337` 原始空 `callId` 仍拒收。
  - 同一会话连续两轮省略 `callId`（含带 `modelState` 场景）时生成的默认 ID 互不相同且持久化成功。

### Stage 3：发送层统一 `sanitizeSurrogates()`

- **目标**：在 3 个 Provider 出站前建立统一孤立 UTF-16 代理字符兜底防线。
- **改动文件清单**：
  - 新增 `packages/ohbaby-llm/src/providers/sanitize-unicode.ts`：
    - `sanitizeString(value: string): string`：使用 Node 24 原生 `value.isWellFormed() ? value : value.toWellFormed()`。
    - `sanitizeWirePayload<T>(value: T): T`：递归遍历数组与普通对象（同时清洗字符串值与对象键），采用结构共享（子树全部合法时返回原引用，零冗余分配），跳过二进制/非普通对象类型（`Uint8Array`/`Buffer`）。同源原生消息中的 signed `thinking`、`redacted_thinking` 和 Responses 加密推理内容原样保留，不把显示文本的清洗规则用于这些原生数据。
  - `packages/ohbaby-llm/src/providers/anthropic.ts`、`openai-compatible.ts`、`openai-responses.ts`：在 `buildRequestParams()` 返回之后、`client.*.create()` 之前调用 `sanitizeWirePayload(params)`。
- **完成定义（DoD）**：
  - `system`、`messages`、`tools`、`tool_result`、`tool_use.input` 中可改写的文本或键混入孤立高代理（`\uD83D`）或孤立低代理（`\uDC00`）时，出站载荷全部被替换为合法 UTF-16（`\uFFFD`），而正常 emoji（如 `😀`）与中文完全不变。
  - 调用方传入的冻结 `request` 对象不被修改；正常载荷无多余分配。

---

## 2.4 按包/目录的改动面

| 包/目录 | 新增 | 修改 | 删除 | 说明 |
|---|---|---|---|---|
| `packages/ohbaby-llm/src/client/` | 无 | `streaming.ts` | 无 | OpenAI 兼容流缺失/复用 `toolCall.index` 槽位防覆盖 |
| `packages/ohbaby-llm/src/providers/` | `tool-call-id.ts`、`sanitize-unicode.ts` | `types.ts`、`anthropic.ts`、`openai-compatible.ts`、`openai-responses.ts` | 无 | 协议类型、空工具结果兜底、Anthropic 摘要边界与取消说明回放、跨厂商 ID 改写与结果配对、出站代理清洗 |
| `packages/ohbaby-agent/src/core/context/` | 无 | `serializer.ts` | 无 | 非 `completed` 工具结果透传 `isError: true` |
| `packages/ohbaby-agent/src/core/lifecycle/` | 无 | `lifecycle.ts` | 无 | `createDefaultToolCallId` 唯一化 + 同轮重复 `callId` 去重前置到 `commitModelStep` 之前 |
| 测试文件 | 对应 `*.unit.test.ts` | `anthropic.test.ts`、`openai-compatible.test.ts`、`openai-responses.unit.test.ts`、`prompt-cache-wire.contract.test.ts`、`serializer`/`lifecycle`/`streaming` 相关单测 | 无 | 补齐契约与边界测试，更新 2 处双 `user` 摘要断言 |

### 关联模块级改进文档（双向链接）

- Providers：[docs/services/providers/improve-1/02-change-spec.md](../../../services/providers/improve-1/02-change-spec.md)
- LLM Client：[docs/core/llm-client/improve-4/02-change-spec.md](../../../core/llm-client/improve-4/02-change-spec.md)
- Lifecycle：[docs/core/lifecycle/improve-5/02-change-spec.md](../../../core/lifecycle/improve-5/02-change-spec.md)
- Context：[docs/core/context/improve-8/02-change-spec.md](../../../core/context/improve-8/02-change-spec.md)

实施完成后需同步更新的权威文档章节：`docs/services/providers/{architecture,data-model,test}.md`、`docs/core/llm-client/architecture.md`、`docs/core/context/data-model.md`、`docs/core/lifecycle/dfd-interface.md`。

---

## 2.5 API / 协议 / 迁移与兼容

- **数据库迁移**：无。所有改动均不改变 SQLite `message`/`part` 表结构或已有历史记录格式。
- **历史会话兼容**：旧会话里 `ToolPart` 与 `callId` 无需回填；下次打开并切换厂商时由请求级 `tool-call-id.ts` 动态合法化。
- **包边界兼容**：`packages/ohbaby-llm` 仍保持零 workspace 上游依赖，`isError` 为可选字段，外部直接调用 `ohbaby-llm` 的老代码完全向后兼容。
- **契约测试迁移**：`prompt-cache-wire.contract.test.ts:403-419` 与 `L1265-1275` 原先断言摘要请求末尾有两条独立 `role: "user"`，须更新为断言「尾条 `user` 合并入前一条 `user.content`、且 `cache_control` 保持在前序块上」。

---

## 2.6 风险与回滚

| 风险 | 影响 | 缓解措施 | 回滚方式 |
|---|---|---|---|
| Anthropic 摘要合并改动导致 `cache_control` 错位或丢失 | 摘要时缓存命中率从 ~98% 跌到 0% | 用 `prompt-cache-wire.contract.test.ts` 精确校验 `cache_control` 落在摘要指令前最后一个合法块，并运行 `test:cache:real:anthropic` 验证 | 回退 `anthropic.ts` `messageBoundary` 合并提交即可 |
| 跨厂商 `tool_call_id` 合法化误改同源原生回放 ID | 触发 `validateNativeProjection` 异常或打穿同源缓存 | 合法化前显式检测 `sameModelOrigin` 并记录原 ID 到 `used`，跳过该轮 assistant 及对应 tool 结果的改写 | 按 Provider 独立开关/回退 `tool-call-id.ts` 调用 |
| `openai-responses.ts` 或其他严格校验漏放行 `isError` | 工具出错后下一轮 Responses 请求直接抛 `ModelRequestValidationError` | Stage 1 同步改 `allowedKeys` 并加单测锁死 `isError: true` 与 `isError: false` 两种情况 | 独立提交易于局部回退 |

---

## 2.7 与 00 边界对齐检查

- 所有 00 确认项（`isError` 语义、空工具结果兜底、Anthropic 摘要边界与同一步的取消说明、`parseToolInputForReplay` 兜底、跨厂商 + 同轮 `tool_call_id` 合法化与 `index` 容错、默认 `callId` 唯一化、发送层 `sanitizeSurrogates`）均在 Stage 1–3 完整落地。
- 所有 00 排除项（畸形 JSON 与空/非法工具名软容错、源头 `.slice()`、持久化真原始 `argumentsJson`、MCP、`length` 截断、跨源伪造推理块）均未渗入本轮。

---

## 2.8 不在本轮

以下事项不在本轮实施：

- **非原生路径持久化真原始 `argumentsJson` 格式**：经确认保持 `serializer.ts` 直接 `JSON.stringify(part.state.input)` 回放，不改动 `ToolState` 持久化结构（KISS，与 `opencode`/`pi`/`ZCode` 一致）。
- 畸形工具参数 JSON 与空/非法工具名软容错、`AnthropicNativeAccumulator` 流式加固、前台 `bash` 30/70 交错流、精简内置工具的共享投影并补齐 Bash 状态正文、源头代理对与 `\x00` 清洗 → 见 [improve-2](../improve-2/02-optimization-plan-and-change-scope.md)。
- MCP 图音跳过与其他资源处理、新 MCP 结果在正文去重、旧结构化结果只读补全，以及完整工具结果的容量限制、调度器 64 KiB 安全网、MCP 64 字符名与根 Schema 规范化、工具列表确定性排序 → 见 [improve-3](../improve-3/02-optimization-plan-and-change-scope.md)。
- `finishReason === "length"` 工具重发与 `model_context_window_exceeded` 独立路由 → 见 `2026-12-01-agent-loop-hardening`。
