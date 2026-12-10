# 讨论记录与已确认要点（improve-1：探测模型的输出上限）

> 2026-12-10 与用户讨论。来源是[小窗口下的压缩](../../2026-12-10-small-window-compaction/improve-1/00-discussion.md)的 W8、W9，以及用户另一次 astra 会话的发现。

---

## 1. 背景与勘测结果

- **问题来源**：用户另一次 astra 会话发现，`config/llm/context-window-probe.ts` 读了上下文、媒体和推理能力，却丢掉了 `/v1/models` 里的 `max_output_tokens`。不少模型是「大上下文、小输出上限」（例如 128K / 16,384，部分兼容模型 128K / 8,192 或 4,096），ohbaby 按 `min(32768, 窗口/4)` 算出 32,000 发出去，会被严格校验的服务端拒绝（astra 用本地严格 HTTP 服务复现了 128K/4K、131K/8K、1M/16K 三种情况）。
- **ohbaby 现状**：没有任何代码从模型列表读输出上限；所有默认输出都出自 `resolveEntryTokenLimits` 一个函数（`config/llm/model-document.ts:120-157`）。探测到的上下文存在模型条目的 `detectedContextWindowTokens`，只在路由不变时有效。
- **真实数据**：Magpie 给 Basalt 路由报的 `max_output_tokens` 是 65,536，比 `窗口/4` 大，取最小值时不起作用；直连 Basalt 和 omlx 的标准 `/v1/models` 不返回输出上限。所以用户之前遇到的场景不受本议题影响，受益的是经会报告输出上限的网关或官方 Anthropic 接口接入的模型。
- **astra 审查**（2026-12-10，`magpie/codex`、`magpie/openai` 两个端点，只读，结论一致）：方案正确且足够简单，M1–M6 保留。两处必改：Web 没有「未保存草稿」的检测入口，「重新检测」只对已保存条目、按条目 id 调 `/v1/settings/models/probe`；同一轮发现会先写目录元数据、再单独写推理能力，所以「目录没报告就删」必须限定在精确匹配到模型行的那次写入。建议：标清 OpenAI 兼容字段是扩展；占位文字的相等情况按 detected；Web 与后端、TUI 的路由比较统一忽略末尾 `/`；补字段回退、只报输出、换协议、清除思考偏好后的下一次请求等用例。
- **参考项目**：deepseek-harness 从 `/v1/models` 通用读取多个输出字段；pi 只读 OpenRouter，opencode 只读 Copilot、Modal，claude-code 只读官方 Anthropic 的 `max_tokens`（小于 4,096 忽略）；kimi、minimax、ZCode 用内置目录或用户配置；codex 不设输出上限。共同做法是「有目录值用目录值，没有就退回常量，再按窗口夹紧」。详见 [03](./03-reference-projects.md)。

---

## 2. 已确认

| 编号 | 决策项 | 结论 | 来源 |
| :--- | :--- | :--- | :--- |
| M1 | 读哪些字段 | Anthropic 接口读官方 `max_tokens`（Anthropic Models API 定义它为请求 `max_tokens` 的最大允许值，可为 `null`）。OpenAI 兼容接口读顶层 `max_output_tokens`、`max_completion_tokens`（按此顺序取第一个有效值）；OpenAI 官方 `Model` 类型没有这两个字段，它们是兼容服务（网关等）的可选扩展。不读 OpenRouter 嵌套字段、models.dev `limit.output`（无实际用例，用到再加）。OpenAI 兼容接口不读 `max_tokens`：各服务端含义不一，现有测试也明确它不算上下文。0、负数、非数字、`null` 视为没报告，数字字符串照常接受（与上下文字段一致）。输出字段不影响上下文的读取 | 用户确认（agent 建议，2026-12-10 按 astra 审查补充说明） |
| M2 | 默认最大输出公式 | 用户没填时 = `min(32768, 窗口/4, 探测到的输出上限)`。用户填了以用户为准，即使超过探测值也不拦截、不警告 | 用户确认（agent 建议） |
| M3 | 存储 | 模型条目新增 `detectedMaxOutputTokens`，与 `detectedContextWindowTokens` 共用路由键：路由变了就清除，只在当前路由下有效，不出现在用户可见的模型配置投影里。写回分三种情况：①精确匹配到模型行且有有效值，替换；②精确匹配到模型行但没有有效输出字段，删除旧值；③没拿到这一行（超时、401/429、未匹配到模型等），或这次写回只写推理能力，保留当前路由已有的值。注意这与上下文的「缺字段就保留」不同 | 用户确认（agent 建议，2026-12-10 按 astra 审查细化） |
| M4 | 界面显示 | Web 设置页和 TUI `/connect` 都做。最大输出的占位文字说明「输入框留空时会用什么」：当前路由有探测输出上限，且它等于算出的自动值（含与窗口公式相等的情况）时显示「N (detected)」，否则显示「N (default)」。文字由 SDK 的共享函数生成，两端改一处。Web 判断「是否同一路由」时与后端、TUI 一样忽略地址末尾的 `/`，避免两端显示不同来源 | 用户确认（agent 建议，2026-12-10 按 astra 审查细化） |
| M5 | 连带影响 | 默认输出变小可能使按 Anthropic 固定思考预算保存的思考设置失效，沿用现有「校验失败就删除」的逻辑（上下文窗口议题已记录这条风险）。小窗口压缩议题的 W6 落地后，摘要输出会自动跟着变小，不另外处理 | 用户确认（agent 建议） |
| M6 | 落点与顺序 | `docs/problem-lists/2026-12-10-detected-max-output/`，首轮 `improve-1/`；排在小窗口下的压缩议题之后实施 | 用户 |

---

## 3. 待讨论

无。
