# 3. 优秀项目借鉴（improve-1：LLM 协议与发送层加固）

---

## 3.1 借鉴来源

| 项目 | 本地路径 | 调研范围 |
|---|---|---|
| `deepseek-harness`（`dsh`） | `/Users/hansun025/Projects/code-cli/deepseek-harness` | `packages/llm/llm-deepseek/src/serialize.ts`、`packages/shell/tool-bash/src/render.ts` |
| `opencode` | `/Users/hansun025/Projects/code-cli/opencode` | `packages/ai/src/protocols/{anthropic-messages,openai-chat}.ts`、`packages/ai/src/utils/sanitize.ts`、`packages/core/src/tool/plugin/shell.ts` |
| `kimi-code` | `/Users/hansun025/Projects/code-cli/kimi-code` | `packages/core/src/llm/protocol/rules/tool-call-ids.ts`、`packages/core/src/llm/builtin/protocol/anthropic/lower.ts` |
| `ZCode` | `/Users/hansun025/Projects/code-cli/ZCode` | `apps/zcode-cli/packages/core/src/runtime/helpers/provider-request-messages.ts`、`apps/zcode-cli/packages/adapters/src/model/transform.ts` |
| `pi` | `/Users/hansun025/Projects/code-cli/pi` | `packages/ai/src/api/{transform-messages,anthropic-messages,openai-completions,openai-responses-shared}.ts`、`packages/ai/src/utils/sanitize-unicode.ts` |

---

## 3.2 可借鉴点

| 项目 | 做法 | 为何相关 | `ohbaby-agent` 取舍 |
|---|---|---|---|
| `dsh` / `opencode` / `pi` / `ZCode` | Anthropic `tool_result` 透传原生 `is_error: true`；其中 `dsh` 与 `opencode` 明确不把 `bash` 正常结束的非 0 退出码标成 `is_error: true` | 解决 `ohbaby-llm` Anthropic 缺少 `is_error` 的问题，同时避免与 `ohbaby` 既有 `bash` 完成态契约冲突 | **Adopt**：透传 `is_error: true`，且仅对 `ToolPart` 非 `completed` 状态设置 |
| `pi` / `kimi-code` | Pi 在跨模型回放时同步改写调用与结果；OpenAI Chat 转换超长复合 ID 时从完整原值取短哈希。kimi-code 在请求内先保留合法 ID，再给撞名项分配可用后缀 | 缩短后的不同 ID 可能相同，调用和结果需要一起改写 | ohbaby 在首次需要改写时就带稳定短后缀。确实撞名时优先保留同源原生 ID 和结果配对 |
| `opencode` / `pi` | `opencode` 用 Node 原生 `value.isWellFormed() ? value : value.toWellFormed()` + 结构共享递归清洗所有出站请求字段；`pi` 在每个 Provider 序列化前统一调用 `sanitizeSurrogates()` | 防止孤立 UTF-16 代理字符毒化整条会话 | **Adopt**：直接借鉴 `opencode` 的 `isWellFormed()`/`toWellFormed()` 结构共享实现，挂在 `ohbaby-llm` 3 个 Provider 的 `buildRequestParams()` 之后 |
| `ZCode` / `dsh` | `ZCode` 在摘要场景给倒数第二块打 `cache_control` 且确保 `tool_result` 与后续 `user` 文本规范合并不破角色交替；`dsh` 在 `serialize.ts:143` 将连续 `tool`/`user` 合并并确保 `tool_result` 块排在文本块前 | 直接解决 `ohbaby` Anthropic `messageBoundary` 吐出相邻双 `user` 的隐患 | **Adopt**：将摘要 `user` 块合并入前一条 `user.content` 数组且排在带 `cache_control` 块之后 |
| `opencode` / `pi` / `kimi-code` / `dsh` | **空工具结果兜底**：`opencode`（`packages/ai/src/tool-history.ts:3`）与 `pi` 统一将空/空白工具结果兜底为 `"(no tool output)"`；`kimi-code` 在协议规则层强制工具结果非空；`dsh` 对空 MCP 响应填充占位 | 给严格网关提供非空工具结果，并保留空正文中可由共享投影提供的事实。同步修复 `anthropic.ts:118` 空数组发 `"[]"` Bug | **Adopt**：在 `ohbaby-llm` 三 Provider 出站层按最终可见内容判断，仅实际为空的文本结果兜底为 `"(no tool output)"` |
| `kimi-code` / `opencode` / `pi` | **同轮重复 `callId` 去重 + 缺失/复用 `index` 分槽**：`kimi-code`（`tool-call-ids.ts:128-220`）在流摄入阶段对同轮重复 ID 追加 `__2`/`__3`；`pi`（`openai-completions.ts:488-493`）先查编号，未命中时再查 ID。编号命中时，Pi 沿用原调用块，Kimi 也沿用该编号的缓冲区（`openai/decode.ts:274-310`）。两者都没有根据 JSON 是否闭合来区分调用 | 解决兼容代理同轮吐双 `call_0` 导致 `lifecycle.ts:2011` `ToolDeliveryError` 以及省略/复用 `index` 把两段 JSON 拼在一起的真实崩溃 | **Adopt**：借鉴 Pi 用编号和 ID 定位的方式。ohbaby 对无法唯一定位的片段按协议异常结束本步，所有工具零执行。在 `lifecycle.ts` `commitModelStep` 前对同轮重复 `callId` 去重 |
| `dsh` / `pi` | dsh 在 `packages/llm/llm-deepseek/src/serialize.ts:17-36` 为历史坏参数提供 `{}`，按原次序投影块。Pi 在 `packages/ai/src/api/anthropic-messages.ts:1707-1740` 区分有签名、缺签名和 redacted 的思考块 | 参考历史参数和原生块的处理 | 非原生路径回放坏参数时使用 `{}`。同源原生思考块沿用已有回放格式和顺序 |

---

普通跨源 ID 的长度策略有一处差别。Pi 主要对官方 OpenAI Chat 限 40 字符，OpenCode 还匹配 Azure 等路由，Kimi 的 Chat 实现设为 64。ohbaby 支持自定义端点名和转发代理，无法总是识别下游。本轮经复核，统一将需要适配的 Chat 历史 ID 控制在 40 字符内。改写只影响本次请求中的调用和对应结果，数据库保留原值。

## 3.3 明确不借鉴

- **`kimi-code` / `dsh` 持久化并回放真原始 `argumentsJson` 字符串**：需在 `ToolState` 各终态扩展字段，改动与收益不成比例；`opencode` / `pi` / `ZCode` 均直接重新 `JSON.stringify(input)`，本轮按 KISS 原则保持现状。
- **`opencode` 的 Mistral 9 字符 `MistralToolID` 专规**：`ohbaby-llm` 当前没有独立 Mistral Provider，暂不引入专用哈希器（YAGNI）。
- **`pi` 的 Anthropic `splitErrorToolResultImages`**：当前 `ohbaby-llm` 的工具结果只支持文本。MCP 在入口跳过图片原件，Provider 沿用文本回放。
- **`ZCode` 的 `signedReasoningReset` 跨轮签字修复状态机**：`ohbaby` 已通过 `sameModelOrigin` 自动剥离跨源 `modelState`，无需额外引入重写历史的状态标记。
- **`kimi-code` 放弃 Anthropic `is_error`、全靠 `<system>ERROR:...</system>` 文本**：`ohbaby` 已有清晰 `ToolPart.state.status`，补一个可选布尔字段成本极低，使用原生协议位更规范。

---

## 3.4 对 02 方案的影响

- `02` Stage 1 的 `isError` 语义边界直接采纳 `dsh` / `opencode`（非 0 `bash` 不标 `is_error`）；摘要合并采纳 `ZCode` / `dsh` 思路；`parseToolInput` 降级 `{}` 采纳 `dsh`。
- `02` Stage 2 的 `tool-call-id.ts` 分厂商规则与短 hash 防碰撞直接吸收 `pi` 与 `kimi-code` 经验，并针对 `ohbaby` 的 `sameModelOrigin` 做了针对性适配。
- `02` Stage 3 的 `sanitize-unicode.ts` 直接采用 `opencode` 基于 Node 24 `isWellFormed()`/`toWellFormed()` 的结构共享策略。
