# 1. 问题基线与当前实施状态

> 时间口径：`main@f4de7c02`（v0.1.23），2026-12-10 分析。行号是当时的快照，定位以符号为准。外部服务的数据于同日在 hansun-desktop 上采集。

---

## 1.1 问题陈述

1. **直连读不到部署上限。** Basalt 只在嵌套字段 `meta.n_ctx` 里报告实际运行上限，ohbaby 只读顶层字段，结果退回默认值 1,000,000。
2. **经网关拿到的是模型规格。** Magpie 对 Basalt 路由报告 1,048,576，ohbaby 照单全收。这是 Magpie 的问题（C4），本轮只记录。
3. **上限识别错了，压缩就救不回来。** ohbaby 按 1M 判断「还没满」，不会提前压缩；被后端拒绝后强制压缩一次，压缩的目标仍按 1M 算，压完照样超过 16K。
4. **识别对了也发不出去。** 上限识别成 16,384 后，默认最大输出 32,768 比整个窗口还大，输入预算为负，ohbaby 会直接拒绝运行。用户手填 16,384（C4 的方案 A）也会撞上同一个问题。
5. **压缩在小窗口里放不下。** 生成摘要的请求不用模型的最大输出，而是自己定输出量：正文 `SUMMARY_BODY_TOKENS = 16_384`（`packages/ohbaby-agent/src/core/context/constants.ts:13`），思考模式为 effort 时再加 16,384（`context-manager.ts:750-764` 的 `summaryRequest`）。放得下的条件是「输入 + 输出 + 余量 ≤ 上限」（`fitsRequest`，L808-817；`trimForCapacity`，L1099-1108），16K 窗口在算输入之前就已经超了，压缩以「Summary request exceeds the model input budget」失败（L1180-1184），运行随即以「Context overflow could not be recovered by compaction」结束（`lifecycle.ts:252-261`）。开思考时，大约 33K 以下的窗口都有这个问题。本轮不处理（C8）。后续勘测修正了这个判断：16K 窗口首条消息就会因固定开销被本地拦下，根本走不到摘要请求；32K–64K 也会因 20K 尾段等原因失败，见[小窗口下的压缩](../../2026-12-10-small-window-compaction/improve-1/01-problem-analysis-and-current-state.md)。

---

## 1.2 已确认的分界

见 [00 §2](./00-discussion.md)：不做 Basalt 专属适配（C1），检测不到时仍按 1M（C2），网关场景靠用户手填上限、不解析报错（C4），新增 `meta.n_ctx` 并排在最前（C5），实施后直连实测（C6），小窗口下自动收紧默认最大输出（C7）。

---

## 1.3 现状

### 1.3.1 上限从哪里来

`resolveEntryTokenLimits`（`packages/ohbaby-agent/src/config/llm/model-document.ts:118-153`）按以下顺序取值：

1. 用户在模型设置里填的 `contextWindowTokens`；
2. 当前路由检测到的 `detectedContextWindowTokens`（路由变了就作废）；
3. 默认值 `DEFAULT_CONTEXT_WINDOW_TOKENS = 1_000_000`（`packages/ohbaby-sdk/src/contract/connect-model.ts:8`）。

输入预算是「上限 − 最大输出 − 1024」（`packages/ohbaby-agent/src/services/llm-model/modelProfiles.ts:130-168`），压缩策略也按这个上限判断（`packages/ohbaby-agent/src/core/context/compaction-policy.ts:46-64`）。

最大输出的取值更简单：用户填的 `maxOutputTokens`，否则是默认值 `DEFAULT_MAX_OUTPUT_TOKENS = 32_768`（`connect-model.ts:9`），没有检测。当「上限 − 最大输出 − 1024 ≤ 0」时，`resolveEntryTokenLimits` 报 `MODEL_TOKEN_LIMITS_INCOMPATIBLE`，`createRunModel` 直接抛错（`packages/ohbaby-agent/src/adapters/ui-runtime/run-model.ts:31-43`），Web 输入框禁止发送（`Composer.tsx`）。

### 1.3.2 检测怎么读字段

`extractContextWindowTokens`（`packages/ohbaby-agent/src/config/llm/context-window-probe.ts:274-288`）按 `CONTEXT_WINDOW_FIELDS`（L10-19）的顺序读顶层字段，取第一个正整数：

```
context_length, contextWindow, context_window, context_window_tokens,
contextWindowTokens, max_input_tokens, max_context_tokens, max_model_len
```

不看任何嵌套对象。数字字符串也接受，0 和负数被 `parsePositiveInteger`（L337-348）拒绝。

### 1.3.3 各后端实际返回什么

| 后端 | `/v1/models` 中的上下文字段 | ohbaby 现状 |
| :--- | :--- | :--- |
| Basalt（直连） | 只有 `meta.n_ctx`，例如 16384。取值顺序是运行上限、上次启动的上限、配置值，模型未加载时通常是配置值；三者都没有时理论上为 0（Basalt 源码 `serve/service.py` 的 `model_entry`、`serve/startup.py` 的 `placeholder`） | 读不到，退回 1M |
| Magpie（Basalt 路由） | `context_length`、`context_window`、`max_input_tokens` 都是 1,048,576 | 读到 1,048,576（错误的规格值） |
| omlx（本机） | 顶层 `max_model_len`，例如 65536 | 能读到 |

### 1.3.4 溢出后的恢复路径

- 后端返回 `context_length_exceeded`（Basalt 的错误码，见其 `serve/handler.py`），ohbaby 归类为 `context_overflow`（`packages/ohbaby-llm/src/client/provider-error.ts:496`），不做普通重试（`retry.ts:114`）。
- 生命周期遇到溢出时强制压缩一次再试（`packages/ohbaby-agent/src/core/lifecycle/lifecycle.ts:891-930`），仍失败就以「Context overflow could not be recovered by compaction」结束（L259）。
- 用户日志中，后几次请求的输入已经是 16,436 token，超过 16,384，缩小输出预算也无济于事。两次会话在 12 月 9 日 23:39、23:40 以上述原因失败。

### 1.3.5 测试现状

`context-window-probe.unit.test.ts` 覆盖顶层字段的读取与顺序，没有嵌套字段的用例。

---

## 1.4 改动影响面

- `context-window-probe.ts` 的 `extractContextWindowTokens` 及其测试。它只被 `probeContextWindow`（L108）调用，后者服务两处：保存后的后台检测与写回（`apply-active-model-config.ts:619`），以及连接草稿的预览（`POST /v1/model/context-window-probe`，`apply-active-model-config.ts:175`、`ohbaby-server/src/protocols/web/routes/model.ts:37`）。两处都会受益，没有其他代码解析上下文字段。
- 问题 4 会动到最大输出的默认取值：`resolveEntryTokenLimits`（`model-document.ts:133`）是模型条目的唯一来源，`llmParams.maxTokens` 与模型档案的投影都取它的结果（`model-document.ts:209-224`）；设置页与 `/connect` 的占位文字来自 `automaticTokenLimitText`（`connect-model.ts:12-26`），目前固定显示「32,768 (default)」。另有几处直接回退到常量：连接草稿（`apply-active-model-config.ts:198-201`）、运行时模型档案注册（`modelProfiles.ts:71-74、213-216`）。

---

## 1.5 SWE 原则审视摘要

- **KISS**：一个字段解决直连问题，不引入引擎专用接口（如 llama.cpp 的 `/props`），也不解析报错文本。
- **按语义排序**：运行上限比模型规格更接近「这次请求能用多少」，所以排在最前。
- **网关问题归网关**：ohbaby 无法判断网关给的数字是规格还是部署值，硬猜会误伤云端模型；用户手填加上游修复是更稳的分工。

---

## 1.6 与既有文档的关系

| 文档 | 关系 |
| :--- | :--- |
| [2026-12-05 模型发现](../../2026-12-05-model-discovery/README.md) | D1 把 `max_model_len` 加在字段清单末尾，理由是不改变已有端点的结果。本议题把 `meta.n_ctx` 放在最前，看似相反，但只影响带 `meta.n_ctx` 的条目，而这正是要修正的对象。那次 03 不采用 pi 读 llama.cpp `/props` 的做法，理由是引擎专用接口；本议题读的是标准 `/v1/models` 里的字段，不请求额外接口，不冲突 |
| [Magpie issue 记录](../magpie-issue.md) | 问题 2 的去向 |
