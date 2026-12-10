# 讨论记录与已确认要点（improve-1：子代理思考配置）

> 2026-12-10 开启。来源：[思考开关议题 R11](../../2026-12-10-reasoning-toggle/improve-1/00-discussion.md)。

---

## 1. 现状

- **存储**：`model.json` 里有 `subagentModel: { entryId, reasoning? }`（`packages/ohbaby-agent/src/config/llm/model-document.ts`）。`reasoning` 是完整的 `{ enabled, effort }`。
- **生效方式**：子代理有自己的选择时，整体替换模型条目的默认值（`resolveSubagentReasoning`，`packages/ohbaby-agent/src/config/llm/subagent-reasoning.ts`）；能力未识别或选择无效时，退回模型默认，并提示「Subagent reasoning preference unavailable」（`packages/ohbaby-agent/src/adapters/ui-inprocess/subagent-model.ts`）。
- **Web**：设置页的「Subagent model」一行（`apps/ohbaby-web/src/ui/settings/SubagentModelRow.tsx`）有两个下拉框：模型（含「Follow chat」）和强度。强度下拉框与模型编辑页共用 `thinkingOptions`，能关闭时第一项是 "Off"。选「Follow chat」时不显示强度。
- **TUI**：没有设置子代理模型的入口。
- **SDK**：`selectSubagentModel({ entryId, reasoning })`（`packages/ohbaby-sdk/src/contract/client.ts:310`）。

也就是说，子代理现在已经能单独选「关闭」和强度，只是形式还是「Off 混在强度列表里」。

---

## 2. 已确认

| 编号 | 决策项 | 结论 | 来源 |
| :--- | :--- | :--- | :--- |
| S1 | 目标 | 子代理能单独选择思考开关和强度档位 | 用户 |
| S2 | 依赖关系 | 在思考开关议题实施之后进行，复用它的组件与显示规则 | 用户（R11） |
| S3 | 行的形态 | 设置页子代理那一行放三个控件：模型下拉、思考开关、强度下拉。开关和强度的显示规则与主模型设置页相同 | 用户确认（agent 建议） |
| S4 | 未单独设置时 | 子代理选了某个模型、但还没单独设置时，开关和强度跟随该模型条目的设置；改过之后独立保存，不再随模型条目变化 | 用户确认（agent 建议） |
| S5 | 「Follow chat」 | 不单独设置，跟随聊天当前的模型、开关和强度 | 用户确认（agent 建议） |
| S6 | 覆盖端 | 只做 Web，TUI 不加子代理设置 | 用户确认（agent 建议） |
| S7 | 后端 | 复用思考开关议题的后端组件（目录关闭值识别等）。子代理的保存与生效路径已经支持 `{ enabled, effort }`，不新增后端逻辑 | 用户 |
| S8 | 回到跟随模型、不能关闭的模型 | 强度下拉不可见时（binary 模型或开关关闭），用开关旁的文字按钮「Use model default」回到跟随模型；开关只因残留 `enabled: false` 出现时只能打开。审查后补充，见 02 D7、D8 | agent，待用户审查 |

---

## 3. 待讨论

无。
