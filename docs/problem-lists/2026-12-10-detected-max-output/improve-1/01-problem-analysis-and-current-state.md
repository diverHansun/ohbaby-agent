# 现状与问题分析（improve-1：探测模型的输出上限）

> 代码基线 `main@5c7626c3`。行号是这个基线上的快照，实施时以符号为准。下文路径省略前缀 `packages/ohbaby-agent/src/` 的，均在该目录下。

---

## 1. 现状

### 1.1 探测

`config/llm/context-window-probe.ts`：

- `probeContextWindow`（L53）请求 `GET /models`（Anthropic 为 `/v1/models`，带 `x-api-key`），按 `has_more`/`last_id` 翻页（L120），按 `id ?? model ?? name` 精确匹配模型（L102），拿到这一行 `exact`。
- 返回 `ProbeContextWindowResult`（L35-51）：`mediaCapabilities`、`contextWindowTokens` 或 `warning`、`reasoningCapabilities` 或 `reasoningReason`。**没有输出上限字段。**
- `extractContextWindowTokens`（L282-301）先读 `meta.n_ctx`，再按 `CONTEXT_WINDOW_FIELDS`（L10-19）的顺序读顶层字段；`parsePositiveInteger`（L350）接受数字字符串，拒绝 0、负数、非整数。
- 现有测试 `context-window-probe.unit.test.ts` L65-85 明确：`max_tokens: 16_384` 不算上下文。

### 1.2 存储与触发

- 探测结果写进 `model.json` 的模型条目（`config/llm/model-document.ts:34-48`）：`detectedContextWindowTokens` 和 `detectedRouteKey`。只有 `hasCurrentDetection(entry)`（L117-119，路由键等于当前路由）时才生效。
- 写回入口 `writeModelEntryMetadata`（`config/llm/writer.ts:729-786`）：L757-762 路由不符时清除旧探测值，L776-782 重新校验思考设置，校验失败就删除 `entry.reasoning`。
- 路由变化时清除探测值：`writer.ts` L439-440（修改）、L675-676（`setActiveLLMConfig`）。
- 触发探测：连接保存（`apply-active-model-config.ts` L327）、设置页新建/修改/选择（`writer.ts` L408、L474、L492、L542）、「重新检测」（`probeModelEntry`，L547-559）、后台发现（`startModelEntryDiscovery`，`apply-active-model-config.ts` L541，L619 调探测，L638-645 写回）。
- 草稿预览：`probeActiveModelContextWindow`（`apply-active-model-config.ts` L169、L175），对外是 `POST /v1/model/context-window-probe`（`ohbaby-server/src/protocols/web/routes/model.ts` L37-77）和 JSON-RPC `probeModelContextWindow`。

### 1.3 默认最大输出

- SDK `packages/ohbaby-sdk/src/contract/connect-model.ts`：L11-16 `defaultMaxOutputTokens(ctx) = max(1, min(32768, floor(ctx/4)))`；L19-41 `automaticTokenLimitText`，最大输出一栏固定显示「N (default)」。
- `resolveEntryTokenLimits`（`model-document.ts:120-157`）：上下文 = 用户值 ?? 当前路由的探测值 ?? 1,000,000；最大输出 = 用户值 ?? `defaultMaxOutputTokens(上下文)`（L134-135）。它是 `modelEntryNumericView`（L158-188）、`projectModelEntry`（L190-218，L196-197 去掉 `detected*` 字段）、`llmParams.maxTokens`（L243-244）、`validateEntry`（L519）的唯一来源。运行时 `createRunModel`（`adapters/ui-runtime/run-model.ts`）用的也是这个结果。
- 数值视图 `UiModelSettingsNumericView`（`connect-model.ts` L82-98）有 `detectedContextWindowTokens`，没有输出相关的探测字段；REST 的 `numericView`（`ohbaby-server/src/app/openapi.ts` L48-72）同样。
- Web：`apps/ohbaby-web/src/ui/settings/ModelEditor.tsx` L138-148 按路由取 `contextEvidence`，L507-509 用 `automaticTokenLimitText("maxOutputTokens", …)` 生成占位文字。开发用模拟数据在 `apps/ohbaby-web/src/dev/mock-settings.ts`、`mock-scenarios.ts`、`mock-runtime.ts`、`runtime/model-limits.test-support.ts`。
- TUI：`packages/ohbaby-cli/src/tui/components/dialog/connect-panel.tsx` L126-136 按路由取 `contextModel`，L510-529 生成最大输出占位文字。

### 1.4 已有的「max_output_tokens」只是请求参数

`reasoning-active-probe.ts` L84、L86，`ohbaby-llm` 的 `openai-responses.ts` L340、`openai-compatible.ts` L93 里出现的 `max_output_tokens`、`max_completion_tokens` 都是发出去的请求参数，不是从目录读的。

---

## 2. 问题

### 问题 1：默认输出可能超过服务端的输出上限

服务端在 `/v1/models` 声明了 `max_output_tokens: 16384`、上下文 128,000 时，ohbaby 的默认输出是 `min(32768, 32000) = 32,000`。严格校验的服务端会直接 400 拒绝，每次请求都失败。用户只能自己去设置页手填最大输出，而界面上看不出原因。

### 问题 2：压缩请求同样受影响

小窗口压缩议题 W6 让摘要输出不超过普通请求的最大输出。普通请求的最大输出本身就超过服务端上限时，摘要请求一样会被拒。

### 问题 3：界面看不到输出上限的来源

最大输出的占位文字固定显示「(default)」，用户不知道这个数是按窗口算的还是服务端给的。

---

## 3. 约束

- 不改变上下文的读取结果：输出字段不能混进上下文（L65-85 的测试保持）。
- [模型发现议题](../../2026-12-05-model-discovery/README.md)约定只读 `/v1/models` 的标准响应，不读引擎专用接口（如 omlx 的 `/v1/models/status`）。
- 用户手填的值永远优先。
