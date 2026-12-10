# 1. 问题基线与当前实施状态

> 时间口径：`main@f4de7c02`（v0.1.23），2026-12-10 分析。行号是当时的快照，定位以符号为准。

---

## 1.1 问题陈述

1. **经 Magpie 接入的 Basalt 没有关闭选项。** Magpie 的目录声明了 `none`，ohbaby 把它过滤掉了，`supportsDisabled` 也没有据此设为 true，界面上只显示 `low`、`high`、`xhigh`。
2. **「关闭」和「强度」混在一个列表里。** 后端早已把两者分成 `enabled` 和 `effort` 两个字段，但 Web 和 TUI 都把 "Off" 当成强度列表里的一项展示。用户要的是：开关属于模型设置，输入框只管强度。
3. **开关状态有两个来源。** 模型条目和会话都能保存 `enabled`，会话里的值会覆盖模型设置。开关搬进设置页后，会话层的 `enabled` 就成了一个用户看不见、也改不了的隐藏状态。

---

## 1.2 已确认的分界

见 [00 §2](./00-discussion.md)：开关在模型设置页（R1），输入框只显示强度（R2），探测流程不变（R3），开关只在能关闭的模型上出现（R8），会话只存强度（R9），TUI 开关放 `/connect`（R10），子代理不在本议题（R11），目录里的关闭值算作能关闭（R12）。

---

## 1.3 现状

### 1.3.1 数据模型：后端已经分开了

- 用户选择的类型是 `ReasoningConfig { enabled?: boolean; effort?: string }`（`packages/ohbaby-llm/src/config/types.ts:12-15`），SDK 里对应 `UiReasoningConfig`（`packages/ohbaby-sdk/src/contract/connect-model.ts`）。
- `validateReasoningConfig` 拒绝把 `none`/`off`/`disabled` 当作 `effort`，提示「use enabled=false to disable」（`packages/ohbaby-llm/src/config/validation.ts:322-345`）。它允许 `{ enabled: false, effort: "high" }` 这种组合，所以「关闭时记住上次的档位」不需要改校验。
- 能力声明 `ReasoningCapabilities` 有 `mode`（`none`/`binary`/`effort`）、`supportsDisabled`、`efforts` 等字段（`types.ts:18-37`）。界面拿到的是净化后的 `UiReasoningCapabilityView`（`reasoning-view.ts`），带 `status`、`mode`、`supportsDisabled`、`efforts`、`default`。

### 1.3.2 两层偏好如何合并

| 层 | 存放位置 | 写入入口 |
| :--- | :--- | :--- |
| 模型条目默认值 | `~/.ohbaby/model.json` 的 `ModelEntry.reasoning`（`model-document.ts:33-53`） | 设置页 `PATCH /v1/settings/models/profiles/{id}`，字段 `reasoning`；Web 在 `ModelEditor.tsx:228` 发出 |
| 会话偏好 | `UiSession.reasoning`（`packages/ohbaby-sdk/src/contract/snapshot.ts:111`），持久化在 `packages/ohbaby-agent/src/adapters/ui-state/persistent-store.ts:383` | `updateSessionReasoningInternal`（`ui-inprocess.ts:3736`），路由 `PATCH /v1/sessions/:id/reasoning`；另有首条消息写入（L2270-2290）、入队快照（L2400-2416）、切模型（L3802-3818）、复制与分叉（`services/session/copy-history.ts:260、321`）等写入点 |
| 单次提交 | `SubmitPromptOptions.reasoning` | `submitPromptInternal`（`ui-inprocess.ts:5053`）在 L5343-5346 取值，会话偏好作为后备。排队消息、自动唤醒、目标轮次、回退重提都经过这里 |

运行时，`mergeReasoningIntent(base, override)` 用会话或单次提交的值逐字段覆盖模型默认值（`packages/ohbaby-llm/src/providers/reasoning.ts:41-62`；调用点 `lifecycle.ts:606-614`、`composition.ts:1841`）。所以会话里的 `enabled: false` 能把一个设置为「开」的模型关掉，反过来也一样。

子代理是另一条路：显式选择经 `resolveSubagentReasoning` 变成 `ReasoningIntent` 下发（`ui-inprocess/subagent-model.ts:33-52`），`lifecycle.ts:608` 对意图不再合并；继承父会话时拿的是父会话已合并的意图（`subagent-host.ts:639`）。

`GET /v1/model` 返回的能力视图里，`default` 已经合并了模型条目保存的偏好（`ui-inprocess.ts:3634-3643`），TUI 底栏正是据此显示 `off`（`footer.ts:51`）。Web 输入框对已有会话和草稿会话都能拿到模型条目（含 `reasoningDefault`）。

### 1.3.3 目录识别漏掉了关闭值

`catalogReasoning`（`packages/ohbaby-agent/src/config/llm/context-window-probe.ts:183-217`）读取 `reasoning_levels` 或 `supported_reasoning_levels`：

- `catalogEfforts` 用 `isReasoningEffort` 过滤，`none`/`off`/`disabled` 被直接丢掉（`context-window-probe.ts:219-231`）。
- `supportsDisabled` 只从「同一 wire 的上一次证据」抄过来，目录本身声明的关闭值不起作用。
- 拿到了档位列表就算有效证据，`apply-active-model-config.ts:684-695` 不会再发主动探测，关闭能力也就永远验证不到。

实测 Magpie 对 Basalt 路由返回 `["none","low","high","xhigh"]`，识别结果是 `low`/`high`/`xhigh`、`supportsDisabled: false`。

### 1.3.4 Web 界面

- **设置页**：`ModelEditor.tsx` 的 `ReasoningEffortRow`（L573-660）是一行下拉框，标签「Reasoning Effort」，右侧有 Detect again。选项来自 `thinkingOptions`（`model-form.ts:329-343`）：能关闭时第一项是 "Off"，后面是各档位；空值表示「用模型默认」。`reasoningFrom`（L346-350）把 "off" 转成 `{ enabled: false }`。
- **输入框**：`useReasoning.ts` 生成控件状态。能关闭时 "off" 排在选项第一位（L208-213），选中后写 `{ enabled: false }` 到会话（L224-231）。`levelLabel` 把 `enabled: false` 显示成 "off"（L43）。菜单本体在 `ModelMenu.tsx`：模型按钮旁显示灰色强度（L139-154），Effort 子菜单列出选项（L167-200）。
- 会话偏好与当前模型不兼容时，`useReasoning` 会清掉它（L94-110）；后端也会在提交和切模型时做同样的检查，并弹出「Reasoning preference reset」提示（`ui-inprocess.ts:3652-3680`、`3802-3818`、`5347-5359`）。

### 1.3.5 TUI 界面

- `/effort` 面板 `EffortPanel`（`packages/ohbaby-cli/src/tui/components/dialog/effort-panel.tsx:27-39`）先列档位，能关闭时最后加一项 "Off"，选中后写会话偏好。
- 底栏 `footerEffort`（`packages/ohbaby-cli/src/tui/components/prompt/footer.ts:28-52`）显示成 `模型 · 强度`，关闭时显示 `off`。
- `/connect` 面板的字段是 Provider、Base URL、API key、Model name、Context window、Max output tokens、Protocol（`connect-panel.tsx:57-66`），没有思考相关的字段。TUI 目前没有任何地方能设置模型条目的思考默认值。

### 1.3.6 测试现状

- 目录识别：`reasoning-discovery.unit.test.ts:64-109` 的「reads the first usable catalog list in upstream order」用例里，目录带有 `OFF`、`none`、`DISABLED`、`off`，并用 `toEqual` 断言整个能力对象，其中 `supportsDisabled: false`。它锁定的正是「关闭值被丢弃」的现状。
- Web：`ModelMenu.unit.test.tsx`、`settings-forms.unit.test.ts`、`model-editor-refresh.integration.test.tsx` 覆盖输入框菜单与设置页；`useReasoning.ts` 没有独立的单测文件。
- TUI：`effort-panel.unit.test.tsx`、`footer.unit.test.ts` 覆盖 `/effort` 与底栏，其中 `footer.unit.test.ts` 断言了关闭时显示 `off`。
- 没有任何测试覆盖「模型条目关闭、会话偏好开启」这类两层冲突的场景。

---

## 1.4 改动影响面（现状视角）

| 区域 | 会动到的原因 |
| :--- | :--- |
| `ohbaby-agent` 目录识别 | 关闭值的识别（问题 1） |
| `ohbaby-agent` 会话偏好的读写与合并 | 会话层不再承载开关（问题 3） |
| `ohbaby-sdk` 连接参数 | TUI 的 `/connect` 要能写开关，`UiConnectModelInput` 目前没有思考字段（后端 `ApplyActiveModelConfigInput.reasoning` 已支持） |
| `ohbaby-web` 设置页、输入框菜单 | 问题 2 |
| `ohbaby-cli` `/connect`、`/effort`、底栏 | 问题 2 |

子代理的思考设置（`SubagentModelRow.tsx`、`subagent-reasoning.ts`）不在本议题，见 [子代理思考配置](../../2026-12-10-subagent-reasoning-config/README.md)。

---

## 1.5 SWE 原则审视摘要

- **单一事实来源**：开关同时存在于模型条目和会话两层，会话层还能覆盖，违反「一个状态只有一个主人」。收敛到模型条目后，状态更容易推理。
- **信息隐藏**：界面不应该知道 `none`/`off`/`disabled` 这些协议细节。现状已经做到了（关闭统一是 `enabled: false`，由适配器转换），本次不能倒退。
- **KISS**：后端的数据结构和协议适配都不用改，改动集中在识别规则、偏好合并的一个入口，以及界面。

---

## 1.6 与既有文档的关系

| 文档 | 关系 |
| :--- | :--- |
| [2026-11-22 输入框模型与思考强度合并](../../2026-11-22-composer-model-effort/README.md) | 那次把模型和强度合并成一个按钮和菜单。本议题沿用这个菜单，只是从 Effort 子菜单里拿掉 "Off"，并在模型关闭思考时隐藏 Effort 子菜单和按钮上的灰色强度 |
| [2026-09-17 connect 与思考错误](../../2026-09-17-connect-reasoning-errors/README.md) | 定义了 `supportsDisabled` 与关闭请求的转换。本议题不改转换，只改「何时认定能关闭」 |
| `docs/ohbaby-web/redesign-2026-10/` 中的输入框与设置页设计文档 | 实施后需要同步：设置页新增思考开关、Effort 子菜单不再有 Off |
