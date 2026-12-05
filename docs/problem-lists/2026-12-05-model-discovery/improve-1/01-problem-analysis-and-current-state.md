# 1. 问题基线与当前实施状态

> 时间口径：`main` 分支，提交 `e01313ec`（2026-12-05）。行号是这个基线的快照，定位以符号为准。

## 1.1 问题陈述

1. **oMLX 的上下文识别错了。** oMLX 在标准 `/v1/models` 里用 `max_model_len: 262144` 报上下文，ohbaby 不认这个字段名，落到默认值 1,000,000。
2. **有的引擎在标准接口里根本不报上下文。** LM Studio 的 `/v1/models` 只有 `id` 和 `owned_by`，上下文只出现在它自己的 `/api/v0/models` 里。只读标准接口，ohbaby 一定识别不到，也会落到 1,000,000，而实测加载的上下文只有 32,768。用户在设置页只能看到占位符 `1,000,000 (default)`，没有任何提示告诉他这个值不可靠。
3. **推理档位的识别在本地引擎上两个方向都会出错**（本轮决定不改，记录在案）。oMLX 收到无效档位会回退到默认档位并返回 200，ohbaby 判定为"忽略档位"，于是不显示，实际档位却是生效的。LM Studio 严格校验档位名，ohbaby 判定为全部支持，实际对测试模型基本不起作用。

## 1.2 已确认的分界

见 [00-discussion.md](00-discussion.md)：只读标准接口，不按地址区分，现有端点的识别结果不能变。

## 1.3 实测基线

测试模型：Qwen3.8-27B-Uncensored-MLX（同一份权重），本机内存 48 GiB，同一时间只在一个引擎里加载。

### 1.3.1 模型目录

| 引擎 | 标准 `/v1/models` 给出的上下文 | 标准 `/v1/models` 给出的档位 | 只在引擎专用接口里的信息 |
| --- | --- | --- | --- |
| oMLX | `max_model_len: 262144` | 无 | `/v1/models/status`：`reasoning_levels`、`max_tokens` |
| LM Studio | 无 | 无 | `/api/v0/models`：`max_context_length: 262144`、`loaded_context_length: 32768` |
| Magpie | 云端模型都有 `context_length` 等字段；`omlx/*` 和 `copilot/auto` 没有 | 云端模型有 `reasoning_levels`；`omlx/*` 是 `reasoning: false` | — |

### 1.3.2 推理档位（Chat 协议 `reasoning_effort`）

同一道短算术题，统计回复里的推理 token 数：

| 发送的档位 | oMLX | LM Studio |
| --- | --- | --- |
| 无效值 | 返回 200，44 | 返回 400，报错里列出合法值 |
| 不传 | 39 | 56 |
| `none` | 0 | 39 |
| `off` | 0 | 未测 |
| `low` | 19 | 56 |
| `medium` | 16 | 56 |
| `high` | 37 | 39 |
| `xhigh` | 28 | 56 |

### 1.3.3 ohbaby 实际的识别结果

直接调用 `probeContextWindow` 和 `probeReasoningCapabilities` 得到：

| 引擎 | 上下文 | 推理档位 |
| --- | --- | --- |
| oMLX | 识别不到，落到 1,000,000 | `ignored-reasoning`，不显示 |
| LM Studio | 识别不到，落到 1,000,000 | minimal 到 xhigh 全部可选，并且"支持关闭" |

## 1.4 ohbaby-agent：上下文识别现状

### 1.4.1 职责与结构

`packages/ohbaby-agent/src/config/llm/context-window-probe.ts` 负责读模型目录：

- `probeContextWindow`（L52）请求 `/models`，找到同名条目后，调 `extractContextWindowTokens`（L107）读上下文，调 `catalogReasoning` 读档位，调 `catalogMediaInputs` 读输入类型。
- `CONTEXT_WINDOW_FIELDS`（L10–18）是上下文字段名清单，一共 7 个：`context_length`、`contextWindow`、`context_window`、`context_window_tokens`、`contextWindowTokens`、`max_input_tokens`、`max_context_tokens`。`extractContextWindowTokens`（L273 起）按顺序取第一个正整数。
- 识别不到上下文时，只返回 `warning`（L111–113），不返回数值。

全仓库只有这一处读字段清单。`/connect`、Web、SDK、CLI 用的都是 `probeContextWindow` 这一个结果。

### 1.4.2 数据流

```
GET {baseUrl}/models
  → 找到 id 相同的条目
  → extractContextWindowTokens：按 CONTEXT_WINDOW_FIELDS 顺序取值
  → 有值：存为识别值 detectedContextWindowTokens
  → 没值：返回 warning，不存
```

最终生效的上下文由 `resolveContextWindow`（`apply-active-model-config.ts` L372–397）决定，优先级是：用户手填 > 目录识别 > 默认值 `DEFAULT_CONTEXT_WINDOW_TOKENS`（1,000,000，`packages/ohbaby-sdk/src/contract/connect-model.ts` L8）。

### 1.4.3 问题与根因

| 现象 | 根因 | 锚点 |
| --- | --- | --- |
| oMLX 识别不到上下文 | 字段清单里没有 `max_model_len` | `context-window-probe.ts` L10–18 |
| LM Studio 识别不到上下文 | 标准接口里没有任何上下文字段。按原则不读引擎专用接口，ohbaby 这边无法识别 | — |

已保存的 oMLX 条目要重新探测才能拿到新值。保存编辑时，如果条目配置完整、改动有实质内容，并且上下文未知，会自动重探（`writer.ts` L462–475），用户也可以点 Detect again。

## 1.5 ohbaby-web：设置页现状

### 1.5.1 Context window 输入框

`apps/ohbaby-web/src/ui/settings/ModelEditor.tsx`：

- 输入框在 L454–467，位于默认折叠的 More options 里。`moreOpen` 只在 `tokenBudgetIssue` 存在时默认展开（L138）。
- 输入框为空时，占位符由 `automaticTokenLimitText`（`connect-model.ts` L12–26）给出，依次是：识别值 `(detected)`、`Detecting…`、`1,000,000 (default)`。
- `contextEvidence`（L129–135）只在表单的 provider、model、baseUrl、协议都和已保存的条目一致时才有值。新增模型，或者改了这四项时，它是 `undefined`，此时占位符也显示 `(default)`，但其实还没探测过。

### 1.5.2 已有的失败提示

Reasoning Effort 那一行已经有一条关于上下文的提示 `contextNote`（计算在 L596–602，渲染在 L652）：

- 由 `detectionFailure`（L54 起）决定：认证失败、限流、其他失败时有文案。
- `missing-fields`、`model-not-found`、`ignored-reasoning`、`unsupported-efforts` 会被过滤掉，不显示。

也就是说，"端点连上了，但目录里没有上下文字段"这种情况，现在没有任何提示。

### 1.5.3 探测状态不持久

`contextDiscovery` 的失败原因只存在内存里。服务重启后只剩 `{ status: "unknown" }`，没有原因（`packages/ohbaby-agent/src/config/llm/model-document.ts` L179–182）。所以新提示的显示条件不能依赖 `reason === "missing-fields"`。

### 1.5.4 问题

| 现象 | 根因 |
| --- | --- |
| 用户看到 `1,000,000 (default)`，不知道这个值可能远大于引擎实际加载的上下文 | 占位符只说"默认"，没有说明"没识别到，建议手填" |

## 1.6 推理档位现状（本轮不改）

`packages/ohbaby-agent/src/config/llm/reasoning-active-probe.ts`：先发一个无效档位 `ohbaby-invalid-effort` 当对照（L8），对照被接受就判定为 `ignored-reasoning`（L133–134）。对照被拒绝，再并发试探各档位，用 HTTP 状态码判断是否支持。

这个设计对校验严格的云端 API 有效，现有端点都正常。在本地引擎上会出现 1.3.3 里的两种误判。按 00 的结论维持现状。

## 1.7 七维诊断小结

| 维度 | 结论 |
| --- | --- |
| goals-duty | 识别模块的职责清楚：只读目录，识别不到交给默认值。缺口在字段覆盖和提示。 |
| architecture | 不涉及结构调整。 |
| data-model | 不新增字段，不改存储格式。 |
| dfd-interface | 不改接口。前端只用已有的 `contextEvidence` 数据。 |
| use-case | 受影响的场景：在设置页添加或编辑本地引擎模型。 |
| non-functional | 不涉及性能和安全变化。 |
| test | 已有 `__tests__/context-window-probe.unit.test.ts`，其中断言 `max_tokens` 不算上下文（L84）。Web 有 `model-numeric-input.integration.test.tsx`、`model-editor-refresh.integration.test.tsx`，可以加提示的用例。 |

## 1.8 SWE 原则审视

- **开闭原则**：字段清单是数据，往末尾追加一项属于扩展，不改变已有字段的优先级。
- **YAGNI**：不为单个引擎写适配器，不新增"运行预算"之类的概念。
- **信息隐藏**：前端提示只读 `contextEvidence` 已有的字段，不新增 SDK 契约。
- **最小惊讶**：提示只在"端点连上了，但没给上下文"时出现，不和已有的失败提示重复。

## 1.9 与既有文档的关系

- `docs/problem-lists/connect-command-model-switch/05-context-window-sync.md` 记录了上下文同步的早期设计，本轮不改变其中的优先级规则。
- 本轮不涉及与既有设计文档冲突的改动，不需要撰写模块级改进文档。
