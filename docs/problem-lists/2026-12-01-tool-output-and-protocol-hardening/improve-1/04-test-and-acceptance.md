# 4. 测试与验收标准（improve-1：LLM 协议与发送层加固）

> 注：本仓库无项目级 `test-blueprint` 文档，测试遵循根目录 `package.json` 约定（`*.unit.test.ts`、`*.contract.test.ts`、`*.integration.test.ts`，通过 `pnpm vitest run <path>` 和 `pnpm run preflight` 执行），并遵守 `docs/services/providers/test.md` 包边界约定（纯 `ohbaby-llm` 测试放 `packages/ohbaby-llm/src/`，涉及 `serializer`/`lifecycle` 放 `packages/ohbaby-agent/src/`）。

---

## 4.1 测试范围

- **单元测试（`*.unit.test.ts` / `*.test.ts`）**：覆盖 `isError` 映射与白名单、`parseToolInput` 回放降级、`tool-call-id.ts` 跨厂商规则与碰撞、默认 `callId` 跨轮唯一性、`sanitize-unicode.ts` 边界与结构共享。
- **契约测试（`*.contract.test.ts`）**：覆盖 `prompt-cache-wire.contract.test.ts` 的 Anthropic 摘要 `messageBoundary` 合并与 `cache_control` 断点位置，以及不可变入参契约。
- **手工 / 真实模型验证（可选但强烈建议）**：有真实 Anthropic 凭据时执行 `pnpm run test:cache:real:anthropic` 验证摘要前缀缓存命中率无回退。

---

## 4.2 关键场景与用例

| ID | 场景 | 类型 | 验证点 | 对应 02 Stage |
|---|---|---|---|---|
| T1 | Anthropic `isError` 透传 | unit | `ToolPart` 为 `error` / `aborted` / 中断兜底时，Anthropic `tool_result` 含 `is_error: true`；`completed`（含 `bash` exit code 1）不含 `is_error` 键 | Stage 1 |
| T2 | OpenAI Responses & Compatible 兼容 `isError` | unit | `role: "tool"` 带 `isError: true` / `false` / `undefined` 时，`openai-responses.ts` 不抛 `ModelRequestValidationError` 且 wire 无多余键；非布尔值仍被拒绝；`openai-compatible.ts` 不泄漏 `isError` | Stage 1 |
| T3 | Anthropic 摘要边界三种尾消息合并 | contract | `messageBoundary` 之前最后一条分别为 `user`（含空串 `""`）、`tool`、`assistant` 时：最终 `messages` 中无任何相邻两个 `role: "user"`、无空文本块、`tool_result` 位于文本块之前；`cache_control: { type: "ephemeral" }` 紧贴在摘要指令之前的最后一个合法块上；`tail.system` 作为独立未缓存块追加 | Stage 1 |
| T4 | Anthropic 历史畸形/非对象 `argumentsJson` 回放 | unit | 非同源历史 `toolCalls` 含 `"{bad"`、`""`、`"null"`、`"[1,2]"`、`'"str"'` 时，`parseToolInputForReplay` 降级为 `{}` 且不抛异常；流式 `AnthropicNativeAccumulator.finalize()` 行为在本轮保持不变 | Stage 1 |
| T5 | 跨厂商回放的 ID 保留、改写与配对 | unit | 合法且不冲突的 ID 原样保留。覆盖非法字符、超长 ID、同前缀复合 ID 和跨轮重名；第一次必须改写时即带稳定短后缀，调用与其结果使用相同 ID。按三种目标协议验证字符和长度约束，Responses 原始空 ID 仍拒收。追加消息的两种情况见 §4.6 第 2 项。 | Stage 2 |
| T6 | 同源原生回放路径零扰动 | unit / contract | `sameModelOrigin` 命中时，原生 `items` 与配对 `tool` 消息的 `callId` 保持原字节不变，`validateNativeProjection` 正常通过 | Stage 2 |
| T7 | 省略 `callId` 的默认 ID 跨轮唯一且早于 `commitModelStep` | unit | 同一会话连续两轮（含带 `modelState` 场景）省略 `toolCall.id` 时，两次生成的默认 `callId` 互不相同且 `commitModelStep` 不因空 ID 报错 | Stage 2 |
| T8 | 三 Provider 出站 `sanitizeSurrogates` | unit | `system`、`user`、`assistant`、`tool`、`tools[].description`/`inputSchema` 中注入孤立高代理 `\uD83D` 与孤立低代理 `\uDC00` 时，三 Provider 出站参数全部合法（`isWellFormed() === true`），正常 emoji `🚀` 与中文不受损，且冻结入参未被修改 | Stage 3 |
| T9 | `sanitizeWirePayload` 结构共享快路径 | unit | 全量合法对象经 `sanitizeWirePayload(obj)` 后返回同一引用（`===`），无多余拷贝 | Stage 3 |
| T10 | 三 Provider 空工具结果兜底 & Anthropic 空数组修复 | unit | 空正文配有可见投影（例如 MCP 返回 `false`）时，下一轮请求保留该投影且无占位。`role: "tool"` 的最终内容为 `""` / `"   "` 字符串（及 Anthropic 传入 `[]` / `[{ type: "text", text: "" }]`）时，三 Provider 统一发出 `"(no tool output)"`，绝不发出 `""` 或字面量 `"[]"`；同时 `openai-compatible.test.ts:114-125,195-206` 的 `ModelTextPart[]` 原样透传断言保持全绿 | Stage 1 |
| T11 | Anthropic 取消历史回放 | unit / integration | 复用 `failed-history.unit.test.ts` 和 Anthropic 原生回放用例。未完成即取消时只发说明；已提交无工具步骤自带取消说明时，空正文只发说明，含 signed 或 redacted 块时在原块之后追加说明。断言原生块内容、签名、顺序及独立模型轮次边界保持原样。沿用工具轮用例，确认全部结果按调用 ID 配对后才发取消说明。 | Stage 1 |
| T12 | 同轮重复 `callId` 去重 & 缺失/复用 `toolCall.index` 分槽 | unit / integration | 正常交错时按可区分调用的编号或 ID 还原各自参数，覆盖稍后补 ID、只有工具名的首片接无标识参数、复用编号后仍带明确 ID。反例包括 A、B 后出现无编号无 ID 的片段，以及 A、B 共用编号后出现只带该编号的片段。两者都报告协议异常，从生命周期入口断言本步所有工具执行次数为零，即使 A 的参数已完整。同轮收到 `["call_0", "call_0", "call_0__2"]` 时用 `seen` 循环避让去重不碰撞且不抛 `ToolDeliveryError`；旧库遗留同轮双 `call_0` 回放按 FIFO 1:1 配对 | Stage 2 |

---

## 4.3 集成边界

- `ohbaby-agent` `serializeForLlm()` → `ohbaby-llm` 三 Provider 的 `isError` 字段契约。
- `ohbaby-llm` `prompt-cache.ts` `messageBoundary` 与 `anthropic.ts` `buildRequestParams()` 的缓存断点协同。
- `ohbaby-llm` 保持零 workspace 反向依赖（纯 `ohbaby-llm` 测试须能独立通过）。

---

## 4.4 回归清单

- `prompt-cache-wire.contract.test.ts` 全量通过（除明确更新的 2 处双 `user` 摘要断言外，其余缓存断点与入参不可变断言不得放松）。
- `packages/ohbaby-llm` 全部既有单测与原生状态集成测试（`anthropic-native.integration.test.ts`、`openai-responses*.test.ts`、`openai-compatible.test.ts`）全部通过。
- `bash` exit code 非 0 在 UI 状态与 `ToolPart.state.status === "completed"` 上行为零变化（不发 Anthropic `is_error: true`）。

---

## 4.5 验收标准（发布门）

| 项 | 标准 | 如何验证 |
|---|---|---|
| `ohbaby-llm` 单测与协议测 | 100% 通过，覆盖 T1、T2、T4、T5、T6、T8、T9、T10、T11、T12 | `pnpm vitest run packages/ohbaby-llm` |
| 上下文与缓存契约测 | 100% 通过，覆盖 T1、T3、T7、T11、T12 | `pnpm vitest run packages/ohbaby-agent/src/core/context packages/ohbaby-agent/src/core/lifecycle` |
| 全仓门禁 | 格式化、lint、类型检查、全量测试、构建全绿 | `pnpm run preflight` |
| 真实缓存回归（有凭据时） | Anthropic 摘要缓存读取保持高命中（无 0 read 回退） | `pnpm run test:cache:real:anthropic` |

---

## 4.6 对抗性审查要点

1. **攻击面：摘要前缀末尾为纯 `thinking` 块或空串 `user` 时的 `cache_control` 放置**
   - **防御**：`applyLastBlockCacheControl` 先在 prefix 最后一个非空非 `thinking` 块落点（同时把非空字符串 `user` 转为带 `cache_control` 的数组），再合并 tail 的 `user` 块；若 prefix 末条是空字符串 `""`，直接以 `tailBlocks` 替换，绝不构造空文本块；合并时保证 `tool_result` 排在文本块之前；若 tail 含 `system`，对数组形式的 `convertedMessages.system` 追加独立未缓存块。
   - **残余风险**：部分 Anthropic 兼容代理对单条 `user` 内块级 `cache_control` 的命中策略需通过真实 `test:cache:real:anthropic`（覆盖官方与 ZenMux）实测锁死。
2. **在已回放过的历史后追加原生调用（T5）**
   - 第一次投影外源 `call:a`，记录实际生成的 ID。追加原生 `call_a` 后再次投影，早先改写的 ID 应保持稳定，新增的原生 ID 保持原样。
   - 从同一初始历史出发，这次让新增的原生调用使用第一次实际生成的完整 ID，构造真碰撞。给两个结果不同的正文标记，验证原生 ID 保留、旧调用和旧结果一起改名、两个结果仍各归其主，其他无关 ID 保持原样。此例允许原有前缀改变。
3. **攻击面：孤立代理字符隐藏在对象的 key 或深层嵌套 `inputSchema` 中**
   - **防御**：`sanitizeWirePayload` 递归清洗可改写的对象键和嵌套字符串，原生已签名及不透明推理内容仍按 T11 原样回放。
   - **残余风险**：经 `JSON.stringify` 已转成 6 字符 ASCII 文本 `\ud8xx` 的历史坏串不会触发 UTF-16 孤立代理检测（由 `improve-2` 源头截断修复堵死）。
4. **攻击面：`openai-responses.ts` 严格 `allowedKeys` 被其他调用路径传入 `isError: undefined`**
   - **防御**：白名单同时允许键存在（值为 `undefined` 或 `boolean`），且 `serializer.ts` 默认只在 `isError === true` 时写入该键。
   - **残余风险**：无。
