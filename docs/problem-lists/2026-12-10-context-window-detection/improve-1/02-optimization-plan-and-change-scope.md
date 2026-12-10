# 2. 优化方案与改动面

> 本文是交给实施会话的契约。规划会话不据此写代码。

---

## 2.1 方案总览

两处改动：

1. `extractContextWindowTokens` 在读顶层字段之前，先看 `meta.n_ctx`。有正整数就用它，没有再按现有顺序读顶层字段。
2. 用户没填最大输出时，默认值不再固定为 32,768，而是 `min(32768, floor(上下文 / 4))`。上限识别对了以后，小窗口模型也能正常发请求。

压缩本身在小窗口里放不下的问题（01 问题 5）本轮不处理（C8），见 2.6 与 2.8。

```
/v1/models 的模型条目
  ├─ meta.n_ctx 是正整数 ─────────→ 识别值（新增，最高优先级：Basalt 等）
  ├─ 顶层 8 个字段之一 ───────────→ 识别值（现状不变）
  └─ 都没有 ──────────────────────→ 用户填写值，或默认 1,000,000（现状不变）
```

---

## 2.2 设计决策表

| 编号 | 决策项 | 选择 | 理由 | 放弃的选项 | 代价 |
| :--- | :--- | :--- | :--- | :--- | :--- |
| D1 | 新增字段 | 嵌套字段 `meta.n_ctx` | 表示「当前实际运行的上限」，Basalt 用它，pi 的 llama.cpp 扩展也优先读它 | `meta.n_ctx_train`：训练上限，和 1M 是同一类错误 | 无 |
| D2 | 优先级 | 排在所有顶层字段之前 | 顶层字段常是模型规格；同时带两者时，运行上限更准 | 追加到末尾（模型发现议题 D1 的做法）：同时带顶层规格时读不到运行上限 | 带 `meta.n_ctx` 的已有端点，识别值会从规格变成运行上限，这正是预期 |
| D3 | 无效值 | 0、负数、非数字视为没有报告，继续读顶层字段；`meta` 必须是非数组的对象 | Basalt 在运行值、历史值、配置值都缺失时会报 0；现有 `isRecord` 也接受数组，需要额外排除 | — | 无 |
| D4 | 网关场景 | 不改上限识别，靠用户在模型设置里手填上限 | C4 | 从溢出报错里解析上限：各家措辞不同，需要维护一组正则 | 网关报错上限时需要用户手动处理一次；手填后 D5 自动收紧输出，不必再改最大输出 |
| D5 | 默认最大输出 | 在 SDK 新增 `defaultMaxOutputTokens(contextWindowTokens)`，返回 `Math.max(1, Math.min(DEFAULT_MAX_OUTPUT_TOKENS, Math.floor(contextWindowTokens / 4)))`（加下限 1 防止极小输入算出 0）。`resolveEntryTokenLimits` 与 `modelProfiles.ts` 在 `maxOutputTokens` 缺失时改用它；占位文字 `automaticTokenLimitText("maxOutputTokens", …)` 也按有效上下文显示算出来的值。占位文字用的有效上下文：表单里已输入的上下文 > 检测值 > 默认 1,000,000；探测进行中时按当前已知的值计算 | C7。四分之一给输入留出四分之三，16K 窗口得到 4,096，与 Basalt 日志里成功的请求量级相当；131,072 及以上结果不变，128,000 从 32,768 变为 32,000 | 只提醒用户手填（方案 C）；按「窗口 − 1024 − 最小输入」倒推：规则更复杂 | 小窗口模型的单次输出变短，需要更长输出时用户手填 |

---

## 2.3 分阶段实施

只有一个 Stage。

### Stage 1

- `packages/ohbaby-sdk/src/contract/connect-model.ts`：新增 `defaultMaxOutputTokens`；`automaticTokenLimitText` 的 `maxOutputTokens` 分支改为按传入的有效上下文计算（调用方需要把有效上下文传进来）。
- `packages/ohbaby-agent/src/config/llm/model-document.ts`：`resolveEntryTokenLimits` 改用 `defaultMaxOutputTokens(contextWindowTokens)`。投影（`llmParams.maxTokens`、模型档案）都取它的结果，自动跟上。
- 直接回退到常量的其余位置：连接草稿里的 `maxTokens`（`apply-active-model-config.ts:198-201`）只用于生成能力视图，不读最大输出；运行时模型档案注册（`modelProfiles.ts:71-74、92-97、208-216`）中的空模型名 fallback（`4_096` 窗口）与 `normalizeUserProfile` 同步改用 `defaultMaxOutputTokens(contextWindowTokens)`，避免非用户条目/单元测试路径出现窗口小于默认输出的不兼容预算。
- Web 开发用的模拟数据同步改用 `defaultMaxOutputTokens`：`apps/ohbaby-web/src/dev/mock-settings.ts`、`mock-scenarios.ts`，以及测试辅助 `runtime/model-limits.test-support.ts`。
- `packages/ohbaby-agent/src/config/llm/context-window-probe.ts`：`extractContextWindowTokens` 先检查 `metadata.meta` 是否为非数组对象、其 `n_ctx` 是否为正整数（复用 `parsePositiveInteger`），再走 `CONTEXT_WINDOW_FIELDS`。连接草稿的预览也走这条路径，自动受益。
- `packages/ohbaby-agent/src/config/llm/__tests__/context-window-probe.unit.test.ts`：补用例，见 04 T1–T5。

**完成定义**：Basalt 形态的条目识别出 16384，默认最大输出为 4,096，不再报 `MODEL_TOKEN_LIMITS_INCOMPATIBLE`；只有顶层字段、上下文 131,072 及以上的条目结果不变；hansun-desktop 直连实测通过（04 T6）。

---

## 2.4 按包/目录的改动面

| 包/目录 | 修改 | 说明 |
| :--- | :--- | :--- |
| `packages/ohbaby-agent/src/config/llm/` | `context-window-probe.ts`、`model-document.ts` 及其测试 | D1–D3、D5 |
| `apps/ohbaby-web/src/dev/`、`apps/ohbaby-web/src/runtime/` | 模拟数据与测试辅助 | D5 |
| `packages/ohbaby-sdk/src/contract/` | `connect-model.ts` | D5 |
| Web 设置页、TUI `/connect` | 调用 `automaticTokenLimitText` 处传入有效上下文 | D5 占位文字 |

---

## 2.5 协议、迁移与兼容

- 不改接口和存储格式。`automaticTokenLimitText` 多一个参数，调用方要同步。
- 已填写最大输出的模型条目不受 D5 影响。旧格式迁移时，`llmParams.maxTokens` 不是 8192 的值会作为显式值写入条目（`model-document.ts:450-455`），这类条目同样不受影响。
- D5 只在计算时生效，不会把默认值写进 model.json。
- 已保存的检测值不会自动刷新；下一次后台刷新或用户点 Detect again 时按新规则重新检测。用户手填的值始终优先。

---

## 2.6 风险与回滚

| 风险 | 可能性 | 应对 |
| :--- | :--- | :--- |
| 某个服务的 `meta.n_ctx` 是别的含义（例如单个槽位的上限） | 低 | 用户手填可以覆盖；回滚只需删掉新增的判断 |
| 运行上限会随服务重启而变（例如换了 `--max-context`） | 中 | 现有的后台刷新和 Detect again 会更新；没刷新前以旧值为准，与现状一致 |
| 已知限制（C8）：16K 窗口首条消息就会因固定开销（约 12.3K）被本地拦下；32K–64K 的长对话压缩也会失败（后续勘测结果，见[小窗口下的压缩](../../2026-12-10-small-window-compaction/improve-1/01-problem-analysis-and-current-state.md)） | 高（小窗口必然发生） | 本轮不处理。用户可以开新会话，或换更大上下文的部署。发版说明里写明 |
| 上下文 131,072 以下、未填最大输出的已有条目，单次输出会变短（例如 64K 窗口从 32,768 变成 16,384，128,000 变成 32,000） | 中 | 这些条目以前留给输入的空间偏小；需要更长输出时手填最大输出。发版说明里写明 |
| 本地档案用 `wire: "anthropic-budget"`、思考预算不小于新默认输出的条目（如 64K 窗口、预算 20,000、未填最大输出），请求时报「Reasoning budget must be … strictly less than maxTokens」（`reasoning.ts:402-411`）；保存时才校验，已有条目到请求时才暴露 | 低 | 用户手填最大输出即可；发版说明里写明 |

---

## 2.7 与 00 的对齐检查

| 00 条目 | 落点 |
| :--- | :--- |
| C1 不做 Basalt 专属适配 | D1 按字段的通用含义读取 |
| C2 默认 1M 不变 | 2.1 第三分支不变 |
| C3 压缩救不回来的原因 | 识别正确是前提，但还不够：压缩本身在小窗口里放不下 |
| C8 本轮不改压缩 | 2.6 已知限制、2.8 下一轮候选 |
| C4 网关场景走方案 A | D4 |
| C5 `meta.n_ctx` 排最前 | D1、D2、D3 |
| C6 直连实测 | 04 T6 |
| C7 小窗口下的默认最大输出 | D5 |

---

## 2.8 不在本轮

- 从溢出报错里解析上限（参考 claude-code 的做法）：用户选择方案 A，不做。
- Magpie 的上限报告：见 [magpie-issue.md](../magpie-issue.md)。
- 引擎专用接口（llama.cpp `/props`、LM Studio `/api/v1/models`、Ollama `/api/show`）。
- 调整默认上下文 1,000,000（C2）。
- **下一轮候选：小窗口下的压缩（C8）。** 摘要请求的输出总量随上下文缩放（讨论中的思路是不超过上下文的四分之一）。本轮 05 闭环后再开规划。
