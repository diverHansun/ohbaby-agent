# 方案与改动面（improve-1：探测模型的输出上限）

> 决策见 [00](./00-discussion.md)，问题见 [01](./01-problem-analysis-and-current-state.md)。行号为 `main@5c7626c3` 的快照，实施时以符号为准。路径省略前缀 `packages/ohbaby-agent/src/` 的均在该目录下。

---

## 2.1 总体思路

一个 Stage 完成：探测时多读一个字段，像探测到的上下文一样按路由存起来，默认输出公式里多取一个最小值，再把来源显示到界面上。不新增配置项，不改用户手填值的语义。

---

## 2.2 规则

| 项 | 规则 | 决策 |
| :--- | :--- | :--- |
| 读取字段 | Anthropic 接口：顶层 `max_tokens`（官方字段）。OpenAI 兼容接口（含 Chat、Responses）：顶层 `max_output_tokens`，其次 `max_completion_tokens`（兼容服务的扩展字段，首选无效时取次选） | M1 |
| 有效值 | `parsePositiveInteger`：正整数或数字字符串；0、负数、非数字、缺失视为没报告 | M1 |
| 默认最大输出 | 用户没填：`min(32768, floor(上下文/4), 当前路由的探测输出上限)`，结果至少为 1；用户填了：用户值 | M2 |
| 存储 | `detectedMaxOutputTokens`，与 `detectedContextWindowTokens` 共用 `detectedRouteKey`。写回三种情况：精确匹配且有效 → 替换；精确匹配但无有效字段 → 删除；没拿到这一行或只写推理 → 保留 | M3 |
| 显示 | 最大输出占位文字：当前路由有探测值且它等于自动值（含相等）时「N (detected)」，否则「N (default)」 | M4 |

示例：

| 上下文 | 探测输出上限 | 默认最大输出 | 显示 |
| :--- | :--- | :--- | :--- |
| 128,000 | 16,384 | 16,384 | 16,384 (detected) |
| 128,000 | 无 | 32,000 | 32,000 (default) |
| 128,000 | 32,000 | 32,000 | 32,000 (detected) |
| 16,384 | 65,536（Magpie 的 Basalt 路由，用户手填上下文） | 4,096 | 4,096 (default) |
| 1,048,576 | 65,536（Magpie 的 Basalt 路由，未手填上下文） | 32,768 | 32,768 (default) |
| 1,000,000 | 8,192 | 8,192 | 8,192 (detected) |

---

## 2.3 改动面

| # | 改动 | 位置 |
| :--- | :--- | :--- |
| 1 | 新增 `extractMaxOutputTokens(metadata, protocol)`；`ProbeContextWindowResult` 增加 `maxOutputTokens?`；`probeContextWindow` 从同一行 `exact` 里读出。`extractContextWindowTokens` 不动 | `config/llm/context-window-probe.ts` L35-51、L53-117、L282-301 附近 |
| 2 | `ModelEntry` 增加 `detectedMaxOutputTokens?`；`validateEntry` 做正整数校验；`projectModelEntry` 与 `detectedContextWindowTokens` 一起去掉它 | `config/llm/model-document.ts` L34-48、L493-509、L196-197 |
| 3 | `resolveEntryTokenLimits`：用户没填最大输出时，把当前路由的探测输出上限传进默认值计算 | `model-document.ts` L120-157（L134-135） |
| 4 | SDK：`defaultMaxOutputTokens(contextWindowTokens, detectedMaxOutputTokens?)` 增加可选参数；`automaticTokenLimitText` 的最大输出一栏接收探测值，按 M4 决定显示「detected」还是「default」；`UiModelSettingsNumericView` 增加 `detectedMaxOutputTokens?`；草稿探测结果 `UiProbeModelContextWindowResult` 增加 `maxOutputTokens?` | `packages/ohbaby-sdk/src/contract/connect-model.ts` L11-41、L82-98、L125 附近 |
| 5 | 写回：后台发现的目录写入（`apply-active-model-config.ts` L637-645）显式带上输出字段——精确匹配且有效时给值，精确匹配但无效或缺失时给「明确清空」；没匹配到行、请求失败时不带这个键。只写推理能力的那次写回（L697-704）也不带。`writeModelEntryMetadata` 据此替换、删除或保留；路由不符、路由变化时与上下文一起清除。旧任务仍受 generation、路由键和 signal 保护 | `config/llm/writer.ts` L439-440、L675-676、L729-786（L746-765）；`apply-active-model-config.ts` L619、L637-645、L697-704 |
| 6 | 数值视图带出 `detectedMaxOutputTokens`：`modelEntryNumericView`、REST `numericView` 的 schema | `model-document.ts` L158-188；`ohbaby-server/src/app/openapi.ts` L48-72 |
| 7 | 草稿探测接口带出输出上限：在草稿结果类型和组装处加 `maxOutputTokens?`（目录原始值）。REST `POST /v1/model/context-window-probe`（`routes/model.ts` L69-74）和 JSON-RPC（`rpc-route.ts` L767-771）是整包透传，不用逐字段改；若要在 OpenAPI 里描述响应结构，需补 `openapi.ts` L1366-1376 的 schema。该接口目前供 TUI 使用，Web 客户端不调用 | `apply-active-model-config.ts` L105-110、L228-238 |
| 8 | Web：`ModelEditor` 按路由取 `contextEvidence` 时一并取 `detectedMaxOutputTokens`，传给占位文字；路由比较改为与后端一致（忽略无查询串地址末尾的 `/`，参照 `ohbaby-llm/src/config/model-profile.ts` L75-96）；更新开发模拟数据。Web 的检测入口只有已保存条目的「Detect again」（按条目 id 调 `/v1/settings/models/probe`，再重读模型列表），不新增草稿检测按钮 | `apps/ohbaby-web/src/ui/settings/ModelEditor.tsx` L133-148、L311-317、L431、L507-509；`apps/ohbaby-web/src/dev/mock-settings.ts`、`mock-scenarios.ts`、`mock-runtime.ts`、`runtime/model-limits.test-support.ts` |
| 9 | TUI：`/connect` 面板按路由取到的 `contextModel` 一并带出探测输出上限，传给占位文字 | `packages/ohbaby-cli/src/tui/components/dialog/connect-panel.tsx` L126-136、L510-529 |

不改：

- `services/llm-model/modelProfiles.ts` 的兜底（运行时用的投影已经带了 `maxOutputTokens`）。
- `apply-active-model-config.ts` L196-202 草稿思考视图用的 `DEFAULT_MAX_OUTPUT_TOKENS`（上下文窗口议题已决定保持）。
- `run-model.ts` 的 `MODEL_TOKEN_LIMITS_INCOMPATIBLE` 检查：默认值只会变小，不会新增不兼容。

---

## 2.4 兼容与迁移

- 已有的 `model.json` 没有 `detectedMaxOutputTokens`，下次探测时补上；在此之前行为与现在一样。
- 新字段只存在 `model.json` 的探测区，不进入用户可见的配置投影。
- `defaultMaxOutputTokens` 新增的是可选参数，现有调用不受影响。
- REST 和 SDK 新增的都是可选字段，旧客户端不受影响。

---

## 2.5 风险与回滚

| 风险 | 说明 | 应对 |
| :--- | :--- | :--- |
| 同一轮发现的第二次写回擦掉探测值 | 推理能力单独写回时若把缺失当成删除，刚探到的值会被清掉 | 改动 5 的三种情况；04 T13 覆盖 |
| 服务端报的输出上限不准 | 网关可能报出过小的值，默认输出被压得过低 | 用户手填最大输出即可覆盖；占位文字显示「(detected)」，来源可见 |
| 固定思考预算失效 | 默认输出变小后，Anthropic 固定思考预算可能不再小于最大输出，现有逻辑会删掉保存的思考设置（`writer.ts` L776-782）。删除后运行时仍会选能力声明里的默认思考档，若默认档的预算也不小于最大输出，下一次请求照样失败（`ohbaby-llm/src/providers/reasoning.ts` L393-413） | 沿用现有行为（M5），不自动降档；04 T15 区分「写回成功」和「下一次请求能否发出」 |
| Anthropic `max_tokens` 与上下文混淆 | `max_tokens` 只在 Anthropic 接口读作输出上限，OpenAI 兼容接口不读；上下文读取不受影响 | 04 覆盖两种接口 |
| 摘要输出跟着变小 | 小窗口压缩议题 W6 落地后，摘要输出不超过普通最大输出 | 这是期望行为（M5） |

回滚：单次提交，整体回滚即恢复原公式；已写入的 `detectedMaxOutputTokens` 会被旧代码忽略。

---

## 2.6 决策对照

| 决策 | 落点 |
| :--- | :--- |
| M1 | 2.2 读取字段、有效值；改动 1 |
| M2 | 2.2 默认最大输出；改动 3、4 |
| M3 | 2.2 存储；改动 2、5 |
| M4 | 2.2 显示；改动 4、6–9 |
| M5 | 2.5 |
| M6 | README |

---

## 2.7 不在本轮

- OpenRouter `top_provider.max_completion_tokens`、models.dev `limit.output` 等嵌套或第三方目录字段。
- OpenAI 兼容接口的 `max_tokens`。
- 用户手填值超过探测值时的提示。
