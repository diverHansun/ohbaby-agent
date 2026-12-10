# 方案与改动面（improve-1：小窗口下的压缩）

> 本文是给实施会话的契约。决策来源见 [00-discussion.md](./00-discussion.md)，问题编号见 [01](./01-problem-analysis-and-current-state.md)。`CM` 指 `packages/ohbaby-agent/src/core/context/context-manager.ts`，行号为 `main@4f350ac1` 的快照（到 `5c7626c3` 为止这些文件没有变化），实施时以符号为准。

---

## 2.1 总体思路

1. **一个预算入口。** 每次压缩只算一遍预算，得到 A、正文目标、尾段、引文上限、摘要输出，作为参数往下传。不再把 16,384、20,000 散落在各处。
2. **摘要输出跟着普通请求走。** 摘要输出不超过普通请求的实际最大输出，思考算在总量里。
3. **尾段和正文按 A 规划。** 压缩后给新对话留出空间，触发提前量同步调小，避免每轮都压。
4. **窗口实在太小就明确报错。** 不做预检、不做精简模式。
5. **先改行为，再删机制。** Stage 1 改预算和触发；Stage 2 删掉新规则下多余的机制，目标是行为不变。

依赖：[上下文窗口识别](../../2026-12-10-context-window-detection/README.md)议题（正确的窗口值、默认最大输出 `min(32768, 窗口/4)`），已在 `0ffde043`、`c00d3714` 落地。本议题完成后，再新开议题处理 `/v1/models` 的 `max_output_tokens`（W8、W9）。

---

## 2.2 预算规则

记号：

- W = 上下文窗口；M = 1,024 安全余量。
- O = 普通请求的实际最大输出（用户手填值；未填时为 `min(32768, W/4)`）。在 `runCompactionCore` 里就是现有的 `ordinaryOutput`（`CM:1564-1566`）。
- F = 本次普通请求去掉历史后的估算 token（系统提示、工具、提醒、本次受保护输入），用于算 A。可沿用 Mode B 里 `measureCandidate(reviseCandidate(candidate, []))` 的做法（`CM:1697`）。
- F_fixed = F 去掉本次受保护输入，只用于 W3 的判断，避免把一次大输入误报成窗口太小。
- B = 固定思考预算 budgetTokens（只有 anthropic-budget 档有），即 `req.request.settings.reasoning.budgetTokens`。

| 量 | 规则 | 决策 |
| :--- | :--- | :--- |
| 普通输入预算 | `W − O − M`（不变） | — |
| A | `max(0, 普通输入预算 − F)` | W5 |
| q | `floor(A / 4)` | W7 |
| 摘要输出 S | 不开思考：`min(16384, O)`；开思考且没有 budgetTokens（effort、binary、service-default）：`min(32768, O)`；固定预算：`min(O, B + 16384)`，`S − B < 1024` 时明确失败 | W6、W11 |
| 正文目标 | `min(16384, q, S − B)`（非固定预算时 B 记为 0）。提示词里写的数字是「正文目标 − 宿主附加文字」，宿主文字仍按现有 hostText 逻辑扣减（Stage 2 再简化）；S 不扣宿主文字 | W7、W11 |
| 正文硬上限 | 仍为 16,384，含宿主附加文字（文件列表、图片路径、遗漏提示） | W7 |
| 近期尾段 | `min(20000, q)` | W7 |
| 引文上限 | `min(20000, floor(A/8), 压缩后距触发线的剩余 − 提前量)` | W12 |
| 容量压力提前量 | `min(O, 正文目标)` | W10 |

计量口径：F、A 和完整请求一律用同一套估算（校准后），传给 `findCutPoint` 和引文选择器时换算到它们使用的口径。F 每次压缩算一次。压缩前后环境提醒的位置会变，F 会相差约 160，可以接受。

数值示例（默认主代理，F ≈ 12.3K，不开思考）：

| W | O | A | 正文目标 / 尾段 | S（关思考 / 开思考） |
| :--- | :--- | :--- | :--- | :--- |
| 32K | 8,192 | ≈ 11.3K | ≈ 2.8K / 2.8K | 8,192 / 8,192 |
| 48K | 12,288 | ≈ 23.6K | ≈ 5.9K / 5.9K | 12,288 / 12,288 |
| 64K | 16,384 | ≈ 35.9K | ≈ 9.0K / 9.0K | 16,384 / 16,384 |
| 128,000 | 32,000 | ≈ 82.7K | 16,384 / 20,000 | 16,384 / 32,000 |

A ≥ 80,000 时正文目标和尾段与现在一致。128,000 窗口只多出约 2.7K，AGENTS.md 或 MCP 工具稍多，尾段就会低于 20K。

---

## 2.3 Stage 1：预算与触发

| # | 改动 | 位置 | 决策 |
| :--- | :--- | :--- | :--- |
| 1.1 | 新增纯函数 `compactionBudget`，输入 W、O、M、F、思考档与 B，输出 2.2 表中的各量（以及 B ≥ S 时的失败原因）。只放计算，不读状态 | `core/context/compaction-policy.ts` | W5–W7、W10–W12 |
| 1.2 | `runCompactionCore` 开头算一次 F 和预算，作为参数传给 `generateSummaryCandidate` 及后续步骤。不用闭包里的可变状态（原型那样写，并发压缩时会串） | `CM:1555` 起 | W5 |
| 1.3 | `summaryRequest` 的 `maxTokens` 改为 S；删除思考 +16,384 附加量 | `CM:750-777` | W6、W11 |
| 1.4 | 提示词的正文数字改用正文目标：`buildCompressionPrompt(instructions, bodyTarget)`；报错文本里的 16384 改成实际值 | `compression-prompt.ts:3`，`CM:1261`、`CM:1733` | W7 |
| 1.5 | 首次切点和 Mode B 的尾段改用 `min(20000, q)`；Mode B 现有的 `min(20000, available)` 改为 `min(尾段, available)` | `CM:968`、`CM:1709` | W7 |
| 1.6 | 容量压力第二个条件的提前量改为 `min(O, 正文目标)`。边界以代码为准：容量条件相等时触发（`>=`），普通请求相等时算放得下（`fitsRequest` 的 `<=`），`architecture.md` 和 `test.md` 照此写清 | `CM:1569-1572`，`fitsRequest` `CM:808-818` | W10 |
| 1.7 | 引文预算改为 `min(20000, floor(A/8), 压缩后距触发线的剩余 − 提前量)`；现在只减了普通输出 | `CM:1750-1777`，`user-trail.ts:98-107` | W12 |
| 1.8 | Mode A 里「释放旧摘要的引文」调到「删最旧组」之前，只改摘要请求的副本，不改存储 | `CM:1125-1179` | W13 |
| 1.9 | 删除 gpt-6.1-sol 摘要输出扩展：`run-model.ts` 里的 `summaryOutputLimit` 计算、`RunModel.summaryOutputLimit` 字段、`outputLimit` 夹紧与扩展、`releasedOutput` 参数和重试分支。普通溢出恢复和 `MAX_SUMMARY_PROVIDER_ATTEMPTS` 不动 | `adapters/ui-runtime/run-model.ts:46-60`，`core/run-model.ts:14-17`，`tests/fixtures/model-fixtures.ts:102-115`，`CM:1056-1067`、`1101-1123`、`1185-1205`、`1270-1277` | W13 |
| 1.10 | 运行下限报错：在 `runCompactionCore` 开头（算完 F_fixed 后、调用模型前）判断 F_fixed > 普通输入预算，成立就直接失败，报「窗口太小」。`compression.status` 用 `skipped`，结束原因 `context_overflow`、不可重试（`lifecycle.ts:240-250` 的现有映射）。这样会话中途换小窗口、有更早历史时也能报对。单次大输入（F_fixed 放得下，本次输入或最新一组放不下）保持原报错 | `CM:1555` 起，`CM:1626-1640` | W3 |

1.10 的报错文案（英文，与现有报错一致）：

> The model's context window (W tokens) is too small for this agent: the system prompt, tools and reminders need about F tokens, plus O tokens reserved for output and a 1,024-token safety margin (about N tokens in total). Use a model with a larger context window, or lower the output limit.

数字按本次请求实际值填写，N = F_fixed + O + 1,024，是按本次输出预留估算的。`prepareStep` 在压缩失败后会对本次输入另抛 `Current-run input batch exceeds…`（`CM:2153-2160`）；压缩因 W3 失败时要跳过这个抛错，直接返回 W3 的报错，并用 T9 从真实发送入口验证。

---

## 2.4 Stage 2：删除多余机制

目标是行为不变。每一项单独提交，便于回滚。

| # | 改动 | 位置 | 前提 |
| :--- | :--- | :--- | :--- |
| 2.1 | 删文件列表二分拟合，改用已有的每类 50 条、合计 8 KiB 上限；放不下时整块省略文件列表，保留结构化 `fileOps` 和省略标记 | `CM:912-935`，`file-ops.ts:14`、`118`、`201` | 接受一处行为变化：小窗口里二分原本能保留部分文件列表，改后可能整块省略（8 KiB 约 2K token，32K 下约占 A 的 18%） |
| 2.2 | hostText 只按实际切点算一次；删除「最短尾段」预演 `minimumKeptIds` | `CM:1036-1043`、`1074-1078` | 与 2.3 一起做 |
| 2.3 | Mode B 缩成「完整普通请求复核 + 一次不带文件标签的回退」：删重切尾段和 `fitsProjection`，保留占用严格下降检查 | `CM:1656-1725`、`1678-1688` | **门槛**：Stage 1 完成后，先临时关掉 Mode B 的重切尾段，跑通现有可恢复场景（`compaction-plan.integration.test.ts` 约 L684-730、L851-905；`file-ops-compaction.integration.test.ts` 约 L466-524，均用 Stage 1 改过之后的版本）。「跑通」指最终状态（compacted 或 failed）和保留的片段与开着重切尾段时一致。跑不通就保留重切尾段，在 05 中记录原因 |

保留不删：Mode A（按完整组裁剪摘要输入）、占用下限 floor（`CM:1573-1594`、`1841-1844`）、inflated 检查（`CM:1778-1795`）、校准 EMA、`MAX_SUMMARY_PROVIDER_ATTEMPTS = 2`、`KEEP_RECENT_TOKENS` 与 `SUMMARY_BODY_TOKENS` 两个常量（改作上限使用）。

---

## 2.5 规范文档同步

| 文档 | 改动 |
| :--- | :--- |
| `docs/core/context/architecture.md` §5 | 改写摘要输出（S）、正文目标与硬上限、尾段 `min(20000, q)`、容量压力提前量、引文预算；删除 65,536 扩展；删除「尾段目标固定为 20,000，不按窗口比例缩放」 |
| `docs/core/context/goals-duty.md` | 「沿用已解析 reasoning，不缩小 thinking 预算」改为「思考算在摘要总输出里；固定预算按 W11」；16,384 改为「硬上限」 |
| `docs/core/context/test.md` | L33 容量公式、L56 边界、L66 固定 20,000 尾段、L170「完整预留不缩小」、L182「budget 大于半窗也不得静默缩小」、L189 扩额与回退的测试要求，按新规则改写；补小窗口多轮压缩的测试要求 |

不新建 `docs/core/context/improve-N/` 模块级文档（W14）。

---

## 2.6 兼容与迁移

- 无数据迁移。旧会话里已存的长引文由 1.8 在摘要请求副本上处理，不改存储。
- `RunModel.summaryOutputLimit` 是内部类型，删除不影响 SDK 和前端。
- Web、TUI 不改（W14）。报错文本通过现有错误通道显示。

---

## 2.7 风险与回滚

| 风险 | 说明 | 应对 |
| :--- | :--- | :--- |
| 32K 压缩频繁 | 物理空间有限：固定开销加输出预留占去窗口六成以上，原型里每两三轮压一次 | 已知限制；报错和文档建议 48K 或 64K 以上 |
| 思考耗尽摘要输出 | 开思考时 S 较小，模型想得太多会被截断（`length`） | 保留现有「截断或空正文不提交」的行为，原历史不变，下一步再试 |
| 最新一组超过 A/4 | 例如 32K 下一次读 11K 的文件 | 不拆最新组；放不下按现有路径失败，报错不误报成「窗口太小」 |
| 单次大工具结果越过提前量 | 任何提前量都不能保证零遗漏，Mode A 可能删掉未经摘要的旧组（原件仍在库） | 验收要求正常负载零遗漏；硬保证列为下一轮候选（2.9） |
| 128K 长引文变短 | 引文上限从 20K 变为 `A/8`，A < 160K 时更短 | 接受；起始用户消息仍优先保留 |
| 删除 gpt-6.1-sol 扩展 | 该路由高思考摘要的输出额度变小 | [摘要质量议题](../../2026-12-01-compact-summary-quality/README.md)的验收里没有复现基线截断；截断时不提交 |
| 大窗口触发推迟 | W10 让 128K、200K 的触发点推迟（128K 不开思考由普通输入约 77.5K 推迟到约 93K），提前量从 32K 变成 16K，大工具结果更容易让 Mode A 删掉未经摘要的旧组 | T13 记录新触发点，加一次 128K 大工具结果用例 |
| 正文目标等于 S | 用户手填较小的 O 且不开思考时（如 131K、O = 4,096），正文目标与 S 相同，模型多写就被截断 | 截断不提交，原历史不变；04 T24 覆盖 |
| 128K 尾段变短 | 默认主代理 128K 下 A 只比 80K 多约 2.7K，AGENTS.md、MCP 工具稍多尾段就低于 20K | 接受；属于按 A 规划的预期行为 |
| Stage 2 改变行为 | Mode B 删减不是无损重构 | 2.3 的门槛；每项单独提交，可单独回滚 |

回滚：Stage 1、Stage 2 各自独立提交。Stage 1 回滚即恢复全部旧预算；Stage 2 每项可单独回滚。

---

## 2.8 决策对照

| 决策 | 落点 |
| :--- | :--- |
| W1、W4 | 2.1；不新增精简请求路径 |
| W3 | 1.10 |
| W5–W7 | 2.2，1.1–1.5 |
| W8、W9 | 2.1 依赖说明；2.9 |
| W10 | 1.6 |
| W11 | 2.2，1.3 |
| W12 | 1.7 |
| W13 | 1.8、1.9，2.4 |
| W14 | 2.5、2.6 |
| W15 | 04 |

---

## 2.9 不在本轮

- **16K 可用、精简模式、精简摘要请求**：W1、W4 不做。
- **`/v1/models` 的 `max_output_tokens`**：本议题完成后在 `docs/problem-lists/` 下新开议题（W8）。
- **零遗漏硬保证**：`omittedPartIds` 非空就不提交，代价是极端输入下停步。属于产品取舍，下一轮候选。
- **llama.cpp 溢出报错解析**：认不出时退回到逐组删除，行为正确，不做。
- **占用下限 floor 改成连续失败熔断**：本轮保留 floor，不动。
