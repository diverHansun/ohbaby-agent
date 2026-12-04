# 讨论记录与已确认要点

> 2026-12-03 与用户逐项讨论确定，2026-12-04 按用户决定改为"统一续写"（见 §1.1）。第 3 节各项均已确认。讨论过程、参考项目调研和外部审查的原始记录见 [问题总览与同类项目对比](../overview-problems-and-references.md) §3.3，本文只保留结论。正式方案见 01 至 04。

## 1. 背景

模型输出撞上 max output tokens（各协议统一映射成 `finishReason: "length"`）时，ohbaby 现在把整个 run 判失败。这带来三个连带问题：

1. Goal 被暂停，原因写成"runtime error: …"，要用户手动 `/goal resume`。
2. 子代理已经写出的正文不交回主代理，主代理只拿到一句错误信息。
3. Anthropic 的 `model_context_window_exceeded`（上下文满了）也被映射成 `length`，按"输出太长"处理，原因对不上。

现在的行为是[模型等待与错误反馈议题](../../2026-11-11-model-waiting-and-error-feedback/improve-1/00-discussion.md) D6 有意定下的："部分输出后中断，保留内容并说明，本轮不做自动续写"。本轮重新打开 D6：当时只决定"本轮不做"，现在发现判失败会连带暂停 Goal、丢掉子代理正文，代价比预想的大。

开轮前定下的方向（总览 §0）：

- C4：Goal 被暂停、子代理正文不交回，都要解决。
- C5：~~不做自动续写~~，截断的消息里有工具调用时，要让模型重发。（"不做自动续写"已于 2026-12-04 推翻，见 §1.1）
- C6 于 2026-12-04 修订。成功回复填满窗口时保留半篇，压缩后续写。输入被拒绝时压缩并重试原步，详见 §3.9。

本轮按 plan-code-improvement 的约定本应在 improve-1 验收后再开，用户要求提前写好规划文档；实施仍排在 improve-1 之后，见 §4。

### 1.1 2026-12-04 的修订：截断续写是 agent loop 的统一规则

2026-12-03 的版本里，有正文的截断（A）不续写、记为成功（终止原因 `output_truncated`），Goal 另数"连续 3 轮以截断收尾"来决定暂停。讨论 Goal 怎么处理截断时，用户指出这把 loop 层的问题放到了 Goal 里：

> 不管是不是 goal，普通的任务因为输出达到上限或者其它原因造成的截断都要进行再次的重试，这样一来，普通模式和目标模式，它们都共享一个判断的依据，而不是在目标模式下我们要专门做这种截断后不暂停，进行重试。

对照 code-cli 下的项目（03 §2）：opencode、ZCode、claude-code 都在 loop 层对截断自动续写，不分主代理、子代理和 Goal；三家的 Goal 都没有截断专用的计数或暂停。用户随后确定：

> 那就不是 goal 模块的问题了……就是 agent loop 的问题。回复撞上输出上限，不论是 A、B 还是 C，都紧跟一条系统通知让模型接着做。连续 3 次还撞上限，这个 run 才失败，不区分模式：goal 的专门逻辑基本可以删掉。output_truncated 这个终止原因可以去掉。对于任何一个 agent 实例，无论是主会话中的主代理还是右侧边对话的子代理，或者是侧边对话的侧栏任务，这些模块中的 agent 都遵循这样自动续写的规范。

由此废止的旧决定：A 记为成功、`output_truncated` 终止原因及其"粘滞"口径、`ohbaby run` 对截断成功的退出码 1、Goal 的截断计数和暂停联动、子代理的 `[Incomplete]` / `[Possibly incomplete]` 标注。它们不再出现在下文。

本轮的边界：明确的 `length`（撞上输出上限）进入下一步续写；符合现有重试条件的中途故障（可恢复的流提前结束、传输错误、空闲超时、限流、5xx 等）由模型层重试原步，普通模式和 Goal 模式都覆盖（`packages/ohbaby-llm/src/client/provider-error.ts:313` `agentStepRetry`），本轮不改；协议错误、取消等仍走各自的终止路径；上下文溢出走 §3.9。

## 2. 术语

沿用 [improve-1 的术语表](../improve-1/00-discussion.md)：run、turn（一个 run 一个 turn）、step（一次模型请求）、call（一次工具调用）。Goal turn 指经 Goal 准入的 run。

运行时文案（通知、失败信息、子代理说明）沿用代码里的现有约定写英文。本文给出英文原文，括号里是中文意思；实施时以英文原文为准，可做不改意思的润色。

回复撞上输出上限时分三种情况：

| 说法 | 意思 |
|---|---|
| A | 有正文的纯文本截断：没有工具调用，正文去掉空白后不为空 |
| B | 带工具调用的截断：有工具调用，不论有没有正文 |
| C | 没有正文的截断：没有工具调用，正文为空或只有空白（可能有思考内容） |

## 3. 已确认

### 3.1 统一规则：通知后接着做，连续 3 次才失败（2026-12-03 定 B/C，2026-12-04 扩到 A）

| 情况 | 这一步怎么处理 | 下一步 |
|---|---|---|
| A | 正文保留 | 通知模型从断处接着写 |
| B | 工具一个都不执行 | 通知模型用完整参数重发 |
| C | — | 通知模型缩短思考、直接给结果 |

- 三种情况走同一个分支：被截断的消息后面紧跟一条系统通知，run 不结束，进入下一步。
- 连续计数：A、B、C 合计连续 3 步都撞上限，run 失败。中间只要有一步没撞上限，就归零。插话、压缩不影响计数。
- 用完次数后共用终止原因 `output_length` 和错误码 `OUTPUT_LENGTH`，不新增终止原因。三种情况的区别记在 `MessageOutputLengthError` 新增的 `kind` 字段上（`text`、`tool_calls` 或 `no_text`）。
- 失败文字只写能证明的事，按最后一次的 `kind` 选：
  - A：`Model output hit the token limit in 3 consecutive steps; the response is still incomplete.`（连续 3 步输出超限，回复仍不完整）
  - B：`Model output hit the token limit in 3 consecutive steps; the tool calls could not be completed.`（……工具调用没能完成）
  - C：`Model output hit the token limit in 3 consecutive steps; the last step produced no visible text.`（……最后一步没有产出正文）
- 上限取 3，即最多续两次。opencode 也是"连续 3 条截断就失败"；ZCode、claude-code 是续 3 次、第 4 次失败。取 3 同时满足[执行可靠性议题](../../2026-09-19-execution-reliability/improve-3/04-test-and-acceptance.md) T22"不能无限续写"。
- **不分模式**：规则写在 lifecycle 的步循环里。主会话的主代理、子代理、侧边对话、Goal turn，凡是经过这个步循环的 agent 实例都一样，任何模块都不另做截断处理。

### 3.2 三条通知（2026-12-03 定 B/C，2026-12-04 加 A）

被截断的消息后面紧跟一条系统通知，措辞固定、不带条件。

- A：

  > Your previous response was cut off. Continue directly from where it stopped: no apology, no recap, and do not repeat what you already wrote. Break the remaining work into smaller pieces.

  （上次回复被截断。直接从断处接着写，不道歉、不回顾、不重复已写的内容；剩下的工作拆小做。）措辞参照 ZCode、claude-code、opencode 的续写提示（03 §3）。

- B：

  > Your previous response was cut off. These tool calls were not executed: `write`, `edit`. Their arguments may be incomplete. To perform these operations, re-issue the calls with complete arguments; split large content into several smaller calls.

  （上次回复被截断，`write`、`edit` 没有执行，参数可能不完整。要完成这些操作，必须用完整参数重发；内容过大时拆成几次提交。）

- C：`Your previous response was cut off before it produced any visible text. Shorten your reasoning and give the result directly.`（上次回复被截断时还没有产出正文，请缩短思考，直接给出结果。）

- B 的工具名先经 `escapeReminderValue` 转义；没有名字时写 `one unnamed tool call`。
- B 整批不执行，也不存成工具部分。工具名在 lifecycle 收到的 `finalEvent.messageSnapshot.toolCalls` 里已经有了，存进 `MessageOutputLengthError` 的新字段。
- 界面上，进入了续写的三种消息都不显示成一般错误（导致 run 失败的那一条照常显示成错误，见 §3.4），而是一句附注：`response cut off`、`response cut off; tool calls not executed`、`response cut off; no visible text`。

### 3.3 先机制、后用户（2026-12-03，用户确定的原则）

用户原话："用户的提示偏向于对任务的执行/方向，系统的提示/报错倾向于整体运行的机制，应该先遵循整体运行机制，按运行机制来。用户的要求要在系统正常运行的规则的前提下，按用户的要求来。"

落到实现上：

1. **顺序**：通知紧跟被截断的消息，用户插话或父代理消息排在通知后面。pi、opencode 的截断通知和 ZCode 的工具异常提醒都是这个顺序。
   - [插话送达顺序](../../2026-12-04-steer-delivery-order/README.md) 已于 `25bf7946` 合入 main。输入抵达时入库，首次模型请求登记时确定排序，之后回放沿用该位置。升级前的旧历史保持原有顺序。
2. **措辞不因插话而降级**：通知始终要求接着做。用户随后说"别写了"，模型照用户的方向停下；用户说"继续写"，模型必须守机制规则，接着写、大内容拆小。
3. 不另加全局优先级规则。现有提示词已写明提醒"只报告运行状态，不算用户授权"。

这条推翻了第一轮外部审查"有插话时不要求重发"的建议。

### 3.4 通知怎么送达（2026-12-03）

- 不走 reminder provider：reminder 总是排在本 run 待处理的插话后面，放不到被截断消息的后面。
- 改为回放历史时派生：serializer 看到带 `kind` 的 `MessageOutputLengthError`，就在这条助手消息后面加一条 user 角色的 `<system-reminder>` 通知。
- 通知不单独存库，界面不显示，随原消息一起保留或一起被压缩掉。旧消息没有 `kind`，不派生。
- **只有真的进入了续写的那一步才写 `kind`**（2026-12-04 按 Astra 审查补充）。第 3 次截断和最后一步截断直接让 run 失败，这条消息不写 `kind`，和旧数据一样只带"不完整"前缀。否则下一个 run 回放历史时，模型还会看到"请重发这些工具"之类早已过期的指令。界面上这条消息照常显示成错误，因为 run 确实失败了。
- 被截断的消息照旧存为 `finish: "error"` 加 `MessageOutputLengthError`，回放时照旧在正文前加"[Response incomplete: output limit reached.]"。A 也一样，现有回放路径（`core/context/failed-history.ts`）不用改。

### 3.5 最后一步（2026-12-03，2026-12-04 扩到 A）

- 最后一步本来就拿掉了全部工具定义，收尾指示也写明"工具已关，说明还剩哪些工作"。
- 最后一步出现 A、B 或 C：不管累计几次，当步判失败（`output_length`，文字 `Model output hit the token limit during the final response.`，即收尾时达到输出上限）。没有下一步可以续写，否则会越出步循环。

### 3.6 最终正文：拼接连续续写的几段（2026-12-04）

用户原话："如果截断后续写，请把连续续写的几段拼起来，作为最终正文"。

本节只规定模型回复本身的连续续写。起因是续写后 `finalResponse` 只剩最后一步的正文（`core/lifecycle/lifecycle.ts:932`），子代理交回的就是它（`core/agents/runner.ts:313`），主代理拿到的是从半句开始的后半截，而且没有任何标记。这并不罕见：Anthropic 和 OpenAI Responses 的输出上限包含思考 token，推理模型想得久，报告写到一半就会撞上限。

规则（lifecycle 内一个局部变量"续写正文"）：

| 这一步 | 续写正文 | `finalResponse` |
|---|---|---|
| A 截断并进入续写 | 追加这一步的正文 | — |
| C 截断并进入续写 | 不变（没有正文） | — |
| B 截断，或执行了工具的正常步 | 清空（B 的正文是工具调用前的过程说明，模型重发时会重写） | — |
| 正常结束的文字回复（不是截断，没有工具调用） | 用完后清空 | 续写正文 + 这一步的正文，直接相接，不加分隔（续写本来就从断处接上） |

- 拼的是用户看得到的正文，不含回放给模型用的"不完整"前缀。
- 主代理、子代理、CLI、SDK 读到的 `finalResponse` 一致，不另加字段或标记。
- 失败时的 `partialResponse`（§3.8）= 续写正文 + 失败那一步的正文；两者都为空时，取这几次连续截断里最后一段非空正文。
- 代价：续写时模型若重复了几句，拼出来会有重复；通知已明确要求不重复。

### 3.7 Goal（2026-12-04）

Goal 不做任何截断专用的处理，只看 run 成功还是失败：

- 续写成功：run 成功，Goal 照常续跑。
- 连续 3 次失败：run 以 `output_length` 失败，Goal 照现有失败路径暂停，原因是现有的 `runtime error: ` 加 run 的失败文字。这个前缀对所有失败都一样（`goals/driver.ts:76`、两个唤醒入口），不为截断单独改。

03 §2 的三家都是这样：Goal 依赖 loop 层的续写，没有自己的截断计数。2026-12-03 版本里的 Goal 计数、暂停联动和"Goal 例外"随之取消。

### 3.8 子代理截断后的最终回复

主代理继续通过现有结果通道接收子代理的最终回复。

| 情况 | 子代理状态 | 主代理收到什么 |
|---|---|---|
| 续写后正常结束 | 完成 | 拼好的最终回复（§3.6） |
| 连续 3 次截断或收尾步截断 | 失败，`reason: output_length` | 错误信息，加 §3.6 定义的 `partialResponse`（没有就不带），加现有的"实例还开着，可以发消息让它继续"，文案加"或写得更简短" |
| 已保存正文，满窗后的续写因压缩失败或压缩后仍超窗而结束 | 失败，保留实际终止原因 | 错误信息，以及已落库且可接续的正文（如有） |

- 失败时 `finalResponse` 仍是错误信息，已写出的正文走新字段，免得半截正文混进 run 错误、stderr 和 Goal 暂停原因。
- 失败时的正文要一层层传到子代理宿主（lifecycle → `RunCompletion` → `AgentRunner` → 宿主），中间每层都不能丢。终止原因现在已经能传到宿主。
- 结果太大落成文件时，"内容不完整"写在文件路径前面。

### 3.9 输入被拒绝与生成途中填满窗口（2026-12-04 开发前确认）

用户确认「输入被拒绝时压缩重试；成功回复在生成途中填满窗口时，保住半篇，压缩后续写」。以下按协议实际返回的结果区分，空正文单独不足以判断请求遭拒。

| 收到什么 | 本步如何结算 | 接下来做什么 |
|---|---|---|
| 请求因输入过长被拒绝，例如 HTTP 400 `prompt is too long` | 没有可接续的成功回复。保留失败请求记录，有供应商用量回执时计一次 | 在同一个逻辑 step 内强制压缩并重试一次。再次因输入超窗被拒绝，按 `context_overflow` 结束 |
| 流按协议完整结束，明确给出 `model_context_window_exceeded` | 保存本步已有正文和实际用量。按 §3.1 分类，带工具调用的整批不执行，没有可见文字时按 C 处理。本步占一个 step，与普通输出截断共用连续计数 | 还有续写次数和下一步时，保存续写标记，先强制压缩，再从下一步接着写、重发完整工具参数或直接给结果。第三次连续截断或已是最后一步，按原上限结束 |
| 普通输出截断，如 Anthropic `max_tokens` | 按 §3.1 保存并计数 | 下一步沿用正常容量检查。只有明确的窗口停止信号才要求为续写强制压缩 |

例子：步骤 4 已经写出报告的前两节才填满窗口。续写请求带上压缩后的旧历史、步骤 4 的半篇和紧跟它的一条通知。有已送达的插话时，插话在通知之后。步骤 5 只生成第三节。逐步历史保留各步原文，run 交付完整报告。压缩不能腾出空间时保留已落库的半篇，按现有压缩失败原因结束，不发送原样的过大请求。取消和未走完协议的断流沿用各自的处理。

协议依据见 [Anthropic 上下文窗口说明](https://platform.claude.com/docs/en/build-with-claude/context-windows)。实施细节和验收例见 [02 的 D11](02-optimization-plan-and-change-scope.md) 和 [04 的 L1–L10](04-test-and-acceptance.md)。

### 3.10 不调高输出上限（2026-12-03）

运行中不调高 max output tokens 重试。输出上限是用户的显式配置和预算，偷偷调高等于绕过它；通知让模型拆小，调高是让它写更多，方向相反；重新生成也要多花一倍 token。claude-code 的调高到 64k 默认关闭（03 §2）。

### 3.11 其他约定（2026-12-03）

| 项 | 结论 |
|---|---|
| 怎么观察效果 | 用消息记录：按 `runId` 比对被截断的消息和之后的步，看续写或重发是否成功。本轮不给 `run_ledger` 加终止原因列 |
| 内容过滤 | `content_filter` 仍判失败，不跟着改 |
| 步数和预算 | 每次截断占一步，实际 token 照计；同一 run 里的续写不另占 Goal 轮数 |

## 4. 本轮范围与文档约定

| 项 | 结论 |
|---|---|
| 本轮范围 | §3.1 至 §3.11 |
| 不在本轮 | 运行中调高输出上限；没撞上限但只有思考的回复（kimi-code 会当成空回复重试，ohbaby 留作观察）；run 内的专注机制（improve-3） |
| Goal | 本轮不改 Goal 模块（§3.7）。Goal 模式本身的优化见 [Goal 模式优化](../../2026-12-03-goal-mode-optimization/README.md) |
| 前置条件 | [插话送达顺序](../../2026-12-04-steer-delivery-order/README.md) 的 improve-1 已合入 main。§3.3 的回放顺序依赖它 |
| 实施顺序 | 排在 improve-1 之后：两轮都改 lifecycle 的 step 收尾分支，improve-1 还会把 `prepareTurn` 等符号改名为 `prepareStep`。本文和 01、02 的符号名以 `1f869ed9` 为准，实施时按 improve-1 改名后的名字对应 |
| 关键改动清单 | 不写，02 只写到文件一级 |
| 03 参考项目 | 写，记录七个参考项目在截断、续写、通知顺序上的做法与本轮取舍 |
| 权威文档 | `docs/core/lifecycle/architecture.md:38`（length/filter 一律算运行失败）要改，见 02 |

## 5. 以后再做

| 项 | 触发条件 | 做法备忘 |
|---|---|---|
| 改用 pi 式工具错误结果 | 实施后发现模型收到通知却经常不重发 | 把截断的调用存成工具部分，配一条错误 tool_result，要改三种协议的回放 |
| `run_ledger` 加终止原因列 | 需要在重启后查询准确的终止原因 | 迁移加列 |
| 正常结束但没有正文 | 出现真实会话 | 参考 kimi-code 的 `empty_response`：有界重试 |
