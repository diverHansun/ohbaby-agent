# 方案与改动面

> 本文是交给实施会话的执行契约，现状证据见 [01](01-problem-analysis-and-current-state.md)，已确认的决定见 [00](00-discussion.md)，验收标准见 [04](04-test-and-acceptance.md)。路径约定同 01：除特别说明外，都相对于 `packages/ohbaby-agent/src/`。
>
> 按 00 §4 的约定，本文只写到文件一级，不列关键改动清单。行号是 `1f869ed9` 的快照，定位以符号为准；improve-1 实施后部分符号会改名（例如 `prepareTurn` 改为 `prepareStep`），`AgentRunResult` 也会删掉 `steps`、`toolCalls`，按 improve-1 改完后的代码对应。
>
> 运行时文案的英文原文见 00，本文不重复。2026-12-04 按"统一续写"重写（00 §1.1）。
>
> **前置条件**：[插话送达顺序](../../2026-12-04-steer-delivery-order/README.md) 的 improve-1 已合入 main（`25bf7946`）。

## 1. 方案总览

本轮做三件事：

1. **区分两种超窗**。输入被拒绝时压缩重试原步。成功回复在生成途中填满窗口时，保留本步输出，先压缩再续写。
2. **截断统一续写**：A、B、C 都不直接判失败，被截断的消息后面紧跟一条系统通知，run 进入下一步；合计连续 3 次才失败。规则在 lifecycle 的步循环里，所有 agent 实例共用。
3. **下游跟上**：子代理失败时交回已写出的正文；TUI、Web 把截断显示成附注而不是错误；改 `docs/core/lifecycle/architecture.md` 里"length 一律算失败"的说法。

Goal、CLI 退出码策略不改（00 §3.7）。

一步结束时的新分支（lifecycle）：

```
finalEvent.finishReason
  ├─ 被取消 ─────────────────────────► 原有取消分支
  ├─ content_filter ─────────────────► 原有失败分支（不变）
  ├─ length
  │    ├─ 有工具调用 ───────────────► kind = tool_calls（B）
  │    ├─ 无工具调用、正文为空白 ───► kind = no_text（C）
  │    └─ 无工具调用、正文非空白 ───► kind = text（A）
  │    然后（三种相同）：
  │      连续计数 +1
  │      isFinalStep 或 计数达到 3 ──► 标记 MessageOutputLengthError（不带 kind）
  │                                    run 失败（output_length）
  │      否则 ──► 标记 MessageOutputLengthError { kind, toolNames? }
  │               不发 turn:end，parentMessageId = 这条消息，进入下一步
  │               下一步回放时，serializer 在这条消息后面派生通知
  └─ 其他 ───────────────────────────► 原有分支；连续计数归零
```

## 2. 设计决策

| # | 决策 | 选择 | 理由 | 放弃的选项 | 代价 |
|---|---|---|---|---|---|
| D1 | 截断怎么处理 | A、B、C 走同一个分支：通知后进入下一步，连续 3 次失败 | 00 §1.1、§3.1；opencode、ZCode、claude-code 都在 loop 层续写，不分模式 | A 记为成功、不续写（2026-12-03 版本） | 推翻 C5"不做自动续写" |
| D2 | 三种情况怎么区分 | `MessageOutputLengthError.kind`：`text` / `tool_calls` / `no_text`，只写在进入了续写的消息上 | 只有通知和失败文字不同；`kind` 同时是"派生通知"的开关，失败的那一步不写，避免下一个 run 看到过期指令（00 §3.4） | 新增终止原因；另加一个"是否续写"字段 | 失败文字按 lifecycle 内存里最后一次的种类选，不从存储读 |
| D3 | 通知怎么送达 | serializer 回放时在被截断消息后面派生一条 `<system-reminder>` | 00 §3.3、§3.4：只有这样才能排在插话前面；数据只有消息上的标记一份 | reminder provider（排在插话后面）；`tailDirectives`（只在下一步出现一次，之后不再回放）；存一条独立的通知消息（ZCode、opencode 的做法，要多一种存储形状） | 通知文字的改动会影响旧会话回放的前缀 |
| D4 | 通知措辞 | 固定、无条件，见 00 §3.2 | 00 §3.3 先机制后用户 | 有插话时不要求续写 | 无 |
| D5 | 连续计数放在哪 | lifecycle 局部变量 | 判 run 失败本来就在 lifecycle；和 `forceRecoveryStep` 一样 | 从历史现算（opencode 查最近 3 行） | 无 |
| D6 | 最后一步的截断 | 当步失败 | 00 §3.5；没有下一步可续，否则越出步循环 | 让它继续 | 无 |
| D7 | 被截断消息的存储 | 三种都存为 `finish: "error"` 加 `MessageOutputLengthError`，和现在一样 | 现有回放路径已经给它加"不完整"前缀，A 不用新分支 | A 存为完成、`finish: "length"`（要给回放、压缩输入、界面各加一个分支） | run 成功时历史里仍有 error 状态的消息，界面靠 D10 显示成附注 |
| D8 | 最终正文 | 拼接连续续写的几段（00 §3.6 的表） | 00 §3.6 用户决定；连续续写的最终回复应完整 | 只取最后一步（opencode、ZCode、claude-code，它们另有简短汇报的提示词和读完整对话的兜底） | 续写时模型若重复，拼出来有重复 |
| D9 | 子代理失败时的正文 | 走新字段 `partialResponse`，`finalResponse` 仍是错误信息；内容按 00 §3.6 定义，没有就不带 | 00 §3.8；半截正文不混进错误通道 | 用正文替换 `finalResponse`；取本 run 任意一段非空正文 | `LifecycleResult`、`RunCompletion`、`AgentRunResult` 各加一个可选字段 |
| D10 | 截断消息在界面上 | `UiMessage` 新增可选字段 `outputLimit`（`text` / `tool_calls` / `no_text`），界面据此显示附注，不显示成一般错误 | 00 §3.2；run 还在跑，红色错误会误导 | 把错误名整个暴露给界面 | SDK 的 `UiMessage` 加一个可选字段 |
| D11 | 输入被拒绝或生成途中填满窗口 | 被拒绝时恢复原步。完整流返回窗口停止原因时，保留半篇，下一步强制压缩后续写 | 00 §3.9 | 对两者都抛错重做 | lifecycle 需要从成功终态读出原始停止原因 |

## 3. 分阶段实施

Stage 1 先接通协议信号并验证输入被拒绝的恢复路径。成功回复的完整行为依赖 Stage 2 的续写分支，两部分一起验收后交付。

### Stage 1：区分请求被拒绝与成功回复填满窗口

1. Anthropic 保留现有的 `finishReason: "length"` 和 `rawFinishReason`。Chat 兼容适配器仅在收到明确的 `model_context_window_exceeded` 时也输出这两个值。保留终态后才到达的 usage 帧，待流正常结束再接受结果。Responses 沿用已有协议语义。仅收到中间帧或原始停止原因，随后断线或用户停止时，走现有断流或取消路径。
2. 把完整流的原始停止原因从 `StreamingResponse` 带进 lifecycle 内部的 step 结果。复用现有 `length` 路径，截断的工具参数不解析、不执行，不提交不完整的原生模型状态。正文写入本步消息，用量沿成功终态的现有入口累计一次。
3. 输入过长被供应商拒绝时，复用 `isContextOverflowError`、同一步的 `forceRecoveryStep` 和原输入批次。强制压缩成功后重试一次。再次被拒绝就终止。错误回执有已观察的用量时按请求计入 run 和 `onStepUsage` 各一次，无回执时不推算。压缩调用沿现有统计渠道结算。
4. 成功回复填满窗口时，先完成 Stage 2 的 A/B/C 分类、次数检查和标记入库。允许续写才让**下一步**按原有顺序取输入、准备上下文，并请求 `force: true`。复用 `contextPreparationFailure(prepared, true)` 检查是否真正腾出了空间。请求保留最近的截断消息与派生通知；插话仍走原送达顺序。一次性强制压缩属于这一个逻辑续写步，输入重新登记和网络重试不能重复触发；已强制压缩的同一步若仍被明确拒绝，按超窗结束。这两种恢复失败（无法完成压缩、压缩后仍超窗）均保留实际错误；已有可接续的正文时，沿 2b 和 3b 交付。
5. 未能腾出空间时，用现有的 `context_overflow` 或 `context_compaction_failed` 报告具体失败，保留原消息，停止发送模型步骤。最后一步、连续第三次截断、用户 Stop 或标记写库失败都不能再启动续写压缩。

### Stage 2：截断统一续写（lifecycle 与回放）

#### 2a 数据与回放

1. `core/message/types.ts`、`core/message/events.ts`：`MessageOutputLengthError` 加两个可选字段：`kind`（`"text" | "tool_calls" | "no_text"`）和 `toolNames`（字符串数组，只有 `tool_calls` 带）。zod schema 同步。旧数据没有这两个字段，照常加载。
2. `core/context/serializer.ts`（`:67` 附近的失败消息分支）：消息带 `MessageOutputLengthError` 且有 `kind` 时，在这条助手消息投影出的模型消息后面，再加一条 user 角色消息，内容用 `renderReminderText`（`core/message/origin.ts:49`）包成 `<system-reminder>`，文字按 `kind` 取 00 §3.2 的三条通知之一：
   - `tool_calls`：工具名先经 `escapeReminderValue`（`core/message/origin.ts:41`）转义，再用反引号逐个列出；名字为空的写 `one unnamed tool call`。
   - 这条消息算在原消息的 `messageRanges` 范围内，压缩、缓存断点计算时和原消息作为整体。
3. 被截断消息的正文回放不改：`selectFailedHistoryText`（`core/context/failed-history.ts:27`）已经对 `MessageOutputLengthError` 加"不完整"前缀。C 有两种形状：没有正文时由 `ensureInterruptionFact` 补事实 part；正文只有空白时不补（`core/message/interruption.ts:54` 按 `text !== ""` 判断），回放成"前缀 + 空白"。两种都有一条助手消息，通知有依附的位置（04 S4 分别测）。压缩摘要的输入（`core/context/serialization.ts:81`）同理不改。

#### 2b lifecycle

文件：`core/lifecycle/lifecycle.ts`、`core/lifecycle/types.ts`。

1. `LifecycleResult` 加可选字段 `partialResponse`：截断次数用尽或收尾步截断时按 00 §3.6 取正文。满窗后的续写因压缩失败或压缩后仍超窗而终止时，只取已落库、仍可接续的正文。空正文省略。
2. 把现在 `length` / `content_filter` 共用的分支拆开：`content_filter` 和取消保持原样；`length` 按 §1 的图走统一分支。
3. **统一分支**（A、B、C 相同）：
   - 按 §1 的图判定 `kind`；"正文为空白"指去掉空白后为空，只有思考也算 C。
   - 连续计数加 1。
   - `isFinalStep` 为真，或计数达到 3：调 `markAssistantMessageError`，错误**不带** `kind`（00 §3.4）；run 失败，`terminalReason: "output_length"`，`finalResponse` 按 00 §3.1 拼失败文字（按本步的种类选，最后一步时用 00 §3.5 的文字），`partialResponse` 按 00 §3.6 取（续写正文 + 本步正文；都为空时取这几次连续截断里最后一段非空正文），都没有就不带。
   - 否则：调 `markAssistantMessageError`，错误带 `kind`，B 另带 `toolNames`（来自 `finalEvent.messageSnapshot.toolCalls`）；不发 `turn:end`，`parentMessageId` 设为这条助手消息，`continue` 到下一步，写法照现有"`beforeFinish` 返回继续"的分支（`:1236-1245` 附近）。下一步照常取待处理的插话，插话会排在派生通知后面。
   - B 不执行工具，不存工具部分（流式层本来就不解析）。标记写库失败时沿用现有处理（`:1096-1103` 附近）：run 以 `model_state_persistence_failure` 结束，不进入下一步，因为没有标记就派生不出通知。
   - 这一步的用量照现有方式计入 run（现在分支之前已累计），续写不改变用量的算法。
4. **其他正常步**：连续计数归零。
5. **续写正文**（00 §3.6）：lifecycle 局部变量，和连续计数放在一起。A 进入续写时追加本步正文；C 不变；B 截断或执行了工具的步清空；正常结束的文字回复时，`finalResponse` = 续写正文 + 本步正文（直接相接），随后清空。每步入库及原生协议校验始终使用本步原文。仅在交付 run 结果与最终 turn 事件时拼接，避免最后一步存入前面已经保存的正文。`beforeFinish` 返回继续时，下一步从空的续写正文开始。
6. 终止原因不新增：成功仍是 `completed` 或 `max_steps_finalized`，截断达到上限时为 `output_length`；满窗后恢复失败时沿用 `context_overflow` 或 `context_compaction_failed`。

规则只在 lifecycle 一处，不在任何调用方另写截断处理。已核实所有 agent 实例都经过这个步循环（2026-12-04）：

- 源码里只有一处 `new Lifecycle(...)`（`adapters/ui-runtime/composition.ts:1181`），只交给 `RunManager`；`lifecycle.run` 只在 `runtime/run-manager/worker.ts:257` 调用；`purpose: "agent-step"` 的模型请求只在 `lifecycle.ts:1552`。
- 共用路径：`runtime.startSession` → `agents/service.ts:34` → `core/agents/runner.ts:164` `runAgent` → `RunManager` → `RunWorker` → `Lifecycle.run`。
- 主代理：prompt 调度 → `submitPromptInternal`（`adapters/ui-inprocess.ts:4852`）→ 共用路径。
- 子代理：`agents/subagent-host.ts:1876` 创建实例 → `instance.turn` → 共用路径。
- 侧边对话：`openSideChat`（`adapters/ui-inprocess/side-chat.ts:145`）复制主会话历史建一个新会话，之后的提问走主代理同一条提交路径。
- 后台任务：本身是 shell 进程，不跑模型；完成后经 `background-task-wakeup.ts` 唤醒主代理，那一轮走主代理路径。子代理结果唤醒同理。
- Goal turn：`goals/driver.ts:48` → `executeAdmittedGoalTurn` → `submitPromptInternal(..., owner: "goal")` → 主代理路径。
- 压缩摘要（`purpose: "context-summary"`）和会话标题生成（`"session-title"`）不经过步循环，不适用本规则。

04 I9 按入口逐个验证。

### Stage 3：下游

#### 3a 运行结果的传递

1. `runtime/run-manager/types.ts`、`runtime/run-manager/manager.ts`、`runtime/run-manager/worker.ts`：`RunCompletion` 加可选的 `partialResponse`，从 `LifecycleResult` 原样带出。`error` 仍取 `finalResponse`。
2. `runtime/run-manager/error-detail.ts`：确认 `OUTPUT_LENGTH` 的说明文字直接用 `finalResponse`，三种 `kind` 的文字都正确。

#### 3b 子代理

1. `core/agents/runner.ts`：失败时带上 `partialResponse`。`AgentRunResult` 加对应的可选字段。
2. `agents/subagent-host.ts`：失败时保留实际原因。结果有 `partialResponse` 时，沿现有通道把错误信息和该段正文一并交给主代理。现在有两条结算路径都只在完成时传 `output`：正常结算（`:1795-1815`，失败时只传 `error`）和迟到结算（`:1940-1955`，失败时把输出当 `error`）。两处都要把错误文字和交付正文分开传，正文不能丢，也不能混进错误字段。迟到结算只把结果存进 `lateResult`，不会再通知主代理（`agents/subagents/execution-store.ts:513`、`agents/subagent-host.ts:1015`），这一点不改，不要为了交回正文而补发第二次通知（04 A5）。续写后成功的子代理按普通成功处理，不加标注。
3. `agents/subagents/result-artifacts.ts`：
   - `output_length` 失败时的"实例还开着，可以发消息让它继续"提示，文案加"或写得更简短"。
   - 结果太大落文件时，"内容不完整"的说明放在"Complete result: 文件路径"之前（`:197`）。

#### 3c 界面

1. `packages/ohbaby-sdk/src/contract/snapshot.ts` 的 `UiMessage`：加可选字段 `outputLimit?: "text" | "tool_calls" | "no_text"`（D10）。
2. 两处投影都要填它：持久化投影 `adapters/ui-state/persistent-store.ts`（`:335-350`），以及实时投影 `adapters/ui-state/source-session-projection.ts`（`:270` 附近，现在也把有 error 的助手消息映射成 `error`）。
3. TUI（`packages/ohbaby-cli/src/tui/components/message/message-row.tsx:357-362` 的 `shouldRenderOutputTruncated`、`tui/store/transcript.ts`）：按 `outputLimit` 显示 00 §3.2 的附注，不用错误样式。现有判断条件"完成且 `finishReason: "length"`"在新数据里不会出现，改为看 `outputLimit`。
4. Web（`apps/ohbaby-web/src`）：在助手消息组件里加同样的附注，样式按 Web 现有的消息附注，不用 pill 或卡片。

#### 3d 文档

1. `docs/core/lifecycle/architecture.md:38`：改为"filter 算运行失败；length 发通知后续写，连续 3 次失败，见 agent-loop-hardening improve-2"。
2. 涉及子代理结果的说明文档（如有）同步一句。

## 4. 按目录的改动面

| 目录 | 新增 | 修改 | 删除 |
|---|---|---|---|
| `packages/ohbaby-llm/src/providers/` | — | `anthropic.ts`、`openai-compatible.ts` | — |
| `packages/ohbaby-llm/src/client/` | — | `errors.ts`（如需加匹配规则）；完整响应透传原始停止原因，输入拒绝附带已观察用量 | — |
| `core/message/` | — | `types.ts`、`events.ts` | — |
| `core/context/` | — | `serializer.ts` | — |
| `core/lifecycle/` | — | `lifecycle.ts`（截断统一分支、溢出分支的用量）、`types.ts` | — |
| `runtime/run-manager/` | — | `types.ts`、`manager.ts`、`worker.ts`，可能 `error-detail.ts` | — |
| `adapters/ui-state/` | — | `persistent-store.ts`、`source-session-projection.ts` | — |
| `core/agents/`、`agents/` | — | `runner.ts`、`subagent-host.ts`、`subagents/result-artifacts.ts` | — |
| `packages/ohbaby-sdk/` | — | `contract/snapshot.ts`（`UiMessage.outputLimit`） | — |
| `packages/ohbaby-cli/` | — | TUI 消息组件 | — |
| `apps/ohbaby-web/` | — | 助手消息组件 | — |
| `docs/` | — | `core/lifecycle/architecture.md` | — |
| `tests/` 及同目录测试 | 见 04 | 现有"截断即失败"的断言 | — |

`goals/`、`packages/ohbaby-cli/src/cli/commands/run.ts` 不改。

## 5. 协议、数据与兼容

- **数据库**：不加表、不加列。`MessageOutputLengthError` 多两个可选字段。
- **旧会话**：旧的截断消息没有 `kind`，照旧加"不完整"前缀回放，不派生通知。
- **SDK**：`UiMessage` 多一个可选字段 `outputLimit`，老客户端忽略即可。prompt 契约、`UiRun` 都不变。`ohbaby-server` 透传 SDK 类型，没有自己的 schema，跑现有测试即可。
- **运行中的 run**：不跨进程继续，升级后第一条消息开新 run，计数从零开始。
- **提示词缓存**：派生通知只在新出现的截断消息后面，不改变已有前缀。改通知文字会让含截断消息的旧会话前缀变一次。
- **协议回放**：被截断的消息没有待配对的 tool_use，原生 `modelState` 已在流式层丢弃，只按文本回放，Anthropic 和 Responses 都合法。相邻两条 user 消息（派生通知和插话）在 Anthropic 里合成一条消息的两个文本块，Chat 和 Responses 各保留两条。
- **CLI**：`ohbaby run` 边生成边输出，续写的每一段都写到 stdout。续写成功退出码 0；连续 3 次失败走现有的失败退出码。

## 6. 风险与回滚

| 风险 | 影响 | 应对 |
|---|---|---|
| 模型收到通知却不续写或不重发，或续写仍超长 | 3 次后 run 失败，和现在一样 | 用消息记录观察（00 §3.11）；B 必要时按 00 §5 改 pi 式 |
| 续写时模型重复了前文 | 拼接后的最终正文有重复段落 | 通知明确"不重复"；人工检查 2.6 观察 |
| 插话的回放位置和送达位置不一致 | 回放时通知和插话顺序与当时不同 | 前置议题[插话送达顺序](../../2026-12-04-steer-delivery-order/README.md)已合入 main，首次请求登记时确定新输入的历史位置；04 I3 首次发送和回放都必过。升级前的旧会话不改 |
| 截断分支改成"继续"后漏判最后一步 | 越出步循环，抛内部错误 | D6；04 有专门用例 |
| 某个调用方绕开 lifecycle 自己处理截断 | 不同 agent 实例行为不一致 | 规则只写在 lifecycle；04 I9 |
| 溢出时抛错漏记用量 | Goal 预算和统计少算一次 | Stage 1 第 1 至 3 点；04 L1、L3、L4、L6 |
| run 成功但历史里有 error 状态的消息 | 界面把它显示成错误 | D10 的 `outputLimit` 附注；04 I8、U1、U2 |

**回滚**：

- Stage 1 与依赖它的续写逻辑共同回退，恢复 main 原有的停止原因映射。
- Stage 2、3 一起回滚。回滚后带 `kind` 的截断消息按旧逻辑当普通失败消息回放，只是不再派生通知。

## 7. 与 00 的对齐

| 00 条目 | 02 落点 |
|---|---|
| §1.1 统一续写、不分模式 | D1、2b 第 3 点及其后一段、04 I9 |
| §3.1 统一规则、计数、失败文字 | D1、D2、D5、2b 第 2 至 5 点 |
| §3.2 三条通知、B 不执行、界面附注 | D3、D4、D10、2a 第 1、2 点、2b 第 3 点、3c |
| §3.3 先机制后用户 | D3、D4、2b 第 3 点 |
| §3.4 送达方式、存储不变 | D3、D7、2a |
| §3.5 最后一步 | D6、2b 第 3 点 |
| §3.6 最终正文拼接 | D8、D9、2b 第 1、3、5 点 |
| §3.7 Goal 不专门处理 | 第 4 节"`goals/` 不改"；04 G1、G2 |
| §3.8 子代理 | D9、3a、3b |
| §3.9 上下文溢出 | D11、Stage 1 |
| §3.10 不调高上限 | 本轮不做，见第 8 节 |
| §3.11 其他约定 | 观察方式见第 6 节；`content_filter` 不变见 2b 第 2 点；步数和预算无需改动 |
| §4 不写关键改动清单 | 本文只写到文件一级 |

## 8. 不在本轮

| 项 | 去向 |
|---|---|
| 运行中调高输出上限 | 不做（00 §3.10） |
| pi 式工具错误结果 | 00 §5，等观察结果 |
| `run_ledger` 加终止原因列 | 00 §5 |
| 正常结束但没有正文的回复 | 00 §5 |
| `content_filter` 的处理 | 不变 |
| Goal 模块的改动 | 不改（00 §3.7） |
