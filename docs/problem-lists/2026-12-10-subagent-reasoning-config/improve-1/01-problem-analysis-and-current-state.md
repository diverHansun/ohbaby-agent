# 1. 问题基线与当前实施状态

> 时间口径：`main@f4de7c02`（v0.1.23），2026-12-10 分析。本议题在[思考开关议题](../../2026-12-10-reasoning-toggle/README.md)实施之后进行，下文的「现状」指当前代码；思考开关议题会带来的变化单独注明。

---

## 1.1 问题陈述

1. **子代理的「关闭」还混在强度列表里。** 设置页子代理那一行的强度下拉框，第一项是 "Off"。思考开关议题把主模型改成「开关 + 强度」之后，同一页里会出现两种交互。
2. **思考开关议题给子代理留了一个临时版本。** 为了不动子代理，那边的 02 要求暂时保留带 "Off" 的表单函数。本议题要把它换成正式的开关组件，并删掉临时版本。

---

## 1.2 已确认的分界

见 [00 §2](./00-discussion.md)：一行三个控件（S3），没单独设置时跟随模型、改过后独立（S4），「Follow chat」不单独设置（S5），只做 Web（S6），不新增后端逻辑（S7）。

---

## 1.3 现状

### 1.3.1 存储与生效（后端，不需要改）

- `model.json` 的 `subagentModel: { entryId, reasoning? }`（`packages/ohbaby-agent/src/config/llm/model-document.ts:51`）。读取时 `normalizeSubagentModel`（L301-325）只保留 `enabled` 和 `effort` 两个字段，两者都没有时去掉 `reasoning`。
- 保存：`selectSubagentModel`（`packages/ohbaby-agent/src/config/llm/writer.ts:500-545`）。`id` 为 `null` 表示「Follow chat」，删除整个设置；否则校验所选模型配置完整，并用 `resolveSubagentReasoning` 按实际请求校验 `reasoning`，`{ enabled: false }` 遇到不支持关闭的模型会被拒绝（`VALIDATION_FAILED`）。
- 生效：子代理有自己的 `reasoning` 时整体替换模型条目的默认值（`packages/ohbaby-agent/src/config/llm/subagent-reasoning.ts`）；没有时用模型条目的默认值（`packages/ohbaby-agent/src/adapters/ui-inprocess/subagent-model.ts:50-53`）。这是 [2026-11-20 子代理模型](../../2026-11-20-subagent-model/README.md) D13「显式选择整体应用」的实现。
- 「Follow chat」时，子代理继承父会话已合并的思考意图（`subagent-host.ts:635-638`）。思考开关议题实施后，父会话的开关以模型条目为准，子代理随之继承。

结论：「没设置就跟随模型、设置了就整体独立」这套语义后端已经具备，与 S4 一致。

几个会影响前端写法的后端细节：

- 关闭时不检查强度：`{ enabled: false, effort: X }` 只要模型能关闭就能保存，X 不在当前档位里也不报错（`reasoning.ts:371-377`）。
- 开启时检查强度：`{ enabled: true, effort: X }` 的 X 不在当前档位里，保存报 `VALIDATION_FAILED`（`reasoning.ts:393-397`）。
- binary 模型不接受任何显式强度（`reasoning.ts:385-390`）。
- 保存的值缺少强度时（例如旧数据 `{ enabled: true }`），由于整体替换，生效的是能力默认强度，不是模型条目保存的强度。

### 1.3.2 Web 界面

`apps/ohbaby-web/src/ui/settings/SubagentModelRow.tsx`：

- 模型下拉：「Follow chat」加所有配置完整的模型。
- 强度下拉：只在选了具体模型、且能力已知时出现（`thinkingOptions`）。第一项「Model default (X)」，X 由模型条目的能力默认值与保存的偏好合并而来（L53-59），选它表示不单独设置；能关闭时接着是 "Off"，然后是各档位。
- 每次改动立即保存，调用 `settings.selectSubagentModel({ id, reasoning })`（L61-85）。换模型时强度重置为「Model default」。

### 1.3.3 思考开关议题会带来的变化

- 目录里声明了 `none` 的路由会被识别为能关闭（该议题 D1），子代理选这类模型时也会出现关闭选项。
- 设置页会有「Thinking」开关组件和开关显示规则（该议题 D5、D8），本议题直接复用。
- `thinkingOptions` 等表单函数会去掉 "off"，只给子代理保留一个临时的带 Off 版本（该议题 Stage 2）。

### 1.3.4 测试现状

`SubagentModelRow.unit.test.tsx` 覆盖模型选择、Needs setup、强度选项；`SettingsDialog.integration.test.tsx` 覆盖设置页整体。后端 `selectSubagentModel` 与子代理生效路径已有测试，本议题不改它们。

---

## 1.4 改动影响面

只在 Web：`SubagentModelRow.tsx` 与 `model-form.ts`（删除临时版本），以及相应样式与测试。

---

## 1.5 SWE 原则审视摘要

- **复用而非复制**：开关组件和显示规则与主模型设置页共用，避免两套规则各自漂移。
- **不动后端**：语义已经满足需求，改后端只会增加风险。
- **一致性**：同一个设置页里，主模型和子代理用同一种「开关 + 强度」交互。

---

## 1.6 与既有文档的关系

| 文档 | 关系 |
| :--- | :--- |
| [2026-11-20 子代理模型](../../2026-11-20-subagent-model/README.md) | D3（一个全局设置）、D5（跟随会话时不单独设）、D13（显式选择整体应用）都保持不变，本议题只改交互形态 |
| [2026-12-10 思考开关](../../2026-12-10-reasoning-toggle/README.md) | 复用其开关组件与显示规则；本议题完成后删除其 Stage 2 为子代理保留的临时版本 |
