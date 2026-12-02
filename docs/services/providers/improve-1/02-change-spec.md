# Providers 改动说明（improve-1）

> 本文是全局方案在 `packages/ohbaby-llm/src/providers/` 的模块投影，详细设计决策见 [improve-1 02 方案](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-1/02-optimization-plan-and-change-scope.md)、[improve-2 02 方案](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-2/02-optimization-plan-and-change-scope.md) 与 [improve-3 02 方案](../../../problem-lists/2026-12-01-tool-output-and-protocol-hardening/improve-3/02-optimization-plan-and-change-scope.md)。

## 1. 目标改动（按议题轮次对应）

### 对应全局 `improve-1`

1. **扩展 `ModelMessage (role: "tool")`、协议映射与空工具结果兜底**（`types.ts`、`anthropic.ts`、`openai-compatible.ts`、`openai-responses.ts`）：
   - `role: "tool"` 新增可选 `readonly isError?: boolean`；Anthropic 当 `isError === true` 时发送 `is_error: true`；`openai-responses.ts` 的 `allowedKeys` 放行 `"isError"` 并校验 `undefined | boolean`，wire 忽略。
   - 三 Provider 出站对空串或空白字符串工具结果统一兜底为 `"(no tool output)"`（Anthropic 同时覆盖空/空白 `ModelTextPart[]` 并修复 `L118` 退化为字面量 `"[]"` 的 Bug；OpenAI Compatible 显式保留 `ModelTextPart[]` 原样透传以兼容 `openai-compatible.test.ts:114-125,195-206`）。
2. **修复 Anthropic 摘要 `messageBoundary` 与同一步的取消说明回放**（`anthropic.ts`）：
   - 已提交无工具步骤若有同一步紧邻的取消说明，在原有块后加上该说明，空正文只发说明。保持独立模型轮次的边界，保留同源 signed / redacted 思考块的内容和顺序。未完成就取消时只回放中断说明，已提交工具轮的说明仍放在全部配对结果之后。
   - `buildRequestParams()` 先对 prefix 落 `cache_control`，再合并 tail：若 prefix 末条已是 `role: "user"` 且 tail 首条为 `role: "user"`，空串 prefix 直接替换为 `tailBlocks`，否则合并置于带 `cache_control` 块之后并保证 `tool_result` 排在文本块前；`tail.system` 作为独立未缓存块追加。
3. **Anthropic 历史 `parseToolInputForReplay` 兜底**（`anthropic.ts`）：
   - 拆分专用回放助手，非 native 回放遇畸形或非对象 `argumentsJson` 降级返回 `{}`，`improve-1` 保持流式 `finalize()` 行为不变。
4. **跨厂商回放的调用 ID 与结果配对**（三个 Provider 共享）：
   - 保留合法且不冲突的 ID。必须改写时从完整原 ID 生成稳定短后缀，即使当前只有一条调用也遵循此规则。按轮配对，兼容旧库同轮重名的 FIFO 顺序。遇到后来原生 ID 与生成值完全相同，保留同源原生 ID，调整受影响的调用和结果，接受这部分前缀重新计算。
   - 规则：Anthropic 与 OpenAI Responses 均为 `^[A-Za-z0-9_-]{1,64}$`（Responses 先校验非空再截 `|` 左侧与清洗）；OpenAI Compatible 非 `sameModelOrigin` 外源 ID 统一 `<= 40`；单次 `buildRequestParams()` 共享一个实例。
5. **出站统一 `sanitizeSurrogates()`**（新增 `sanitize-unicode.ts`，接入三 Provider）：
   - 基于 Node 24 `isWellFormed()`/`toWellFormed()` 结构共享递归清洗，挂在 `buildRequestParams()` 返回之后、`client.*.create()` 之前，保留冻结入参及同源原生消息里已签名或不透明的推理内容。

### 对应全局 `improve-2`

6. **包内 `sliceHeadSafe`、流式容错与出站工具名清洗**（`sanitize-unicode.ts`、`tool-name.ts`、`anthropic.ts`、`openai-responses-stream.ts`、`openai-responses.ts`、`openai-compatible.ts`、`native-state.ts`）：
   - `sanitize-unicode.ts` 内置约 6 行 `sliceHeadSafe` 供 `streaming.ts` 截断原始摘录（零上游依赖）。
   - Anthropic 保留首段输入至收流结束：无后续片段时使用首段合法对象（含 `{}`），非法值标记为该调用的参数错误。有后续片段时解析完整参数，保留合法非空首段与合法增量互相冲突的协议校验。坏输入的回放占位与错误标记同时交付。Anthropic 与 Responses 放宽空字符串工具名接收，继续要求非空原生调用 ID。
   - 新增 `sanitizeReplayToolName(name, declaredToolNames)`，在三 Provider `validateNativeProjection` 校验之后同时覆盖 `nativeOutput.items` 克隆副本和 fallback `toolCalls`（已声明名原样，空/空白 → `"_invalid_tool_name"`，非法字符替 `_` 并截断 ≤ 64 字符），后续 `improve-3` 对旧 MCP 长名使用与注册相同的稳定短名，先于普通坏名截断生效；移除 `anthropic.ts:174` / `openai-responses.ts:118` 历史空名硬抛。
   - `native-state.ts` 加固历史 `JSON.parse` 兜底并将 `canonicalJson` 排序改为码点比较。
   - 同步迁移 `anthropic-native.integration.test.ts:475-489` 与 `openai-responses.unit.test.ts:1154`（保持 `anthropic-native.integration.test.ts:576-592` 合法冲突测全绿）。

### 对应全局 `improve-3`

7. **直调工具定义与端点兼容**
   - MCP 只稳定对象键序，数组顺序和参数约束原样保留。直调 `ohbaby-llm` 传入裸 `{}` 时补为 `{type:"object"}`。只有具体端点确实要求时才补 `properties:{}` 或在该适配器做最小兼容。

## 2. 改完后需同步的权威文档

- [../data-model.md](../data-model.md)：补充 `ModelMessage (role: "tool").isError`、空工具结果兜底与角色合并约定。
- [../architecture.md](../architecture.md)：补充 `tool_call_id` 合法化、`sanitizeReplayToolName`、`sanitizeWirePayload` 与出站工具根 Schema 兜底边界。
- [../test.md](../test.md)：纳入上述新契约验证项。
