# 现状与问题分析

> 已确认的决定见 [00](00-discussion.md)，方案见 [02](02-optimization-plan-and-change-scope.md)。代码锚点以 main 分支 `1f869ed9` 为准；除特别说明外，路径都相对于 `packages/ohbaby-agent/src/`。行号是快照，定位以符号为准。

## 1. 问题陈述

| # | 问题 | 后果 |
|---|---|---|
| P1 | 回复撞上输出上限，不论内容是什么，run 一律判失败 | 用户看到一条错误，可已写出的正文其实有用 |
| P2 | 截断消息里的工具调用被悄悄丢掉，模型不知道哪些没执行 | 模型下一次请求（如果有）可能以为写入已经完成 |
| P3 | Goal 遇到这种失败就暂停，原因写成"runtime error: …" | 一次截断就停掉整段无人值守的 Goal |
| P4 | 子代理截断时，主代理只拿到一句错误信息 | 最终回复已经生成的部分没有随失败结果交付 |
| P5 | `model_context_window_exceeded` 被当成输出太长 | 原因错，处理也错：上下文满了却不压缩 |
| P6 | 界面和 CLI 没有区分"截断"和"失败" | TUI 的截断标记从未显示；Web 没有；`ohbaby run` 只能报失败 |

## 2. 现在的链路

```
provider 停止原因
  Anthropic max_tokens / model_context_window_exceeded ─┐
  Chat length ──────────────────────────────────────────┼─► finishReason "length"
  Responses incomplete(max_output_tokens) ──────────────┘
        │
streaming.ts：length 时不解析工具调用，丢掉原生 modelState
        │
lifecycle.ts length/filter 分支：标记 MessageOutputLengthError，run 失败
        │
        ├─► run：failed，OUTPUT_LENGTH，retryable false
        ├─► 历史回放：正文前加 "[Response incomplete: output limit reached.]"
        ├─► Goal：status failed → pause("runtime error: …")
        └─► 子代理：失败，输出 = 错误信息，正文丢失
```

| 环节 | 现状 | 锚点 |
|---|---|---|
| Anthropic 映射 | `max_tokens` 和 `model_context_window_exceeded` 都映射成 `length` | `packages/ohbaby-llm/src/providers/anthropic.ts:61-62` |
| Chat 映射 | `length` 映射成 `length`；不认识的停止原因（包括 `model_context_window_exceeded`）直接忽略 | `packages/ohbaby-llm/src/providers/openai-compatible.ts:34-52` |
| Responses 映射 | `incomplete` 且原因为 `max_output_tokens` 时映射成 `length` | `packages/ohbaby-llm/src/providers/openai-responses-stream.ts:843-863` |
| 流式层 | `length` 时不解析工具调用，原生状态不可回放 | `packages/ohbaby-llm/src/client/streaming.ts:736-749` |
| lifecycle | `length` 和 `content_filter` 走同一分支：标记错误，`terminalReason` 为 `output_length`，`finalResponse` 换成 `OUTPUT_LENGTH_MESSAGE`，不进 `beforeFinish` | `core/lifecycle/lifecycle.ts:1068-1118`、`:68` |
| 错误码 | `OUTPUT_LENGTH`，不可重试 | `runtime/run-manager/error-detail.ts:119` |
| 历史回放 | 只有 `finish === "error"` 的助手消息才加"不完整"前缀，而且 `selectFailedHistoryText` 按 `error.name` 分支，没有 error 的消息会落到 `default` 返回 `undefined`；压缩摘要的输入走同一个函数 | `core/context/failed-history.ts:27`、`core/context/serializer.ts:67`、`core/context/serialization.ts:81` |
| 无正文时 | `ensureInterruptionFact` 补一个合成的事实 part，消息照样能回放 | `core/message/interruption.ts:39` |
| 错误标记 | `MessageOutputLengthError` 只有 `name` | `core/message/types.ts:120`、`core/message/events.ts:17` |

## 3. 截断里的工具调用（P2）

- 流式层在 `length` 时不把工具调用交给 lifecycle 执行，但 lifecycle 收到的 `finalEvent.messageSnapshot.toolCalls` 里有名字和 id，参数 JSON 不完整也不影响读名字。
- `ToolCallSnapshot` 的 `name` 可选，没有时是空字符串（`packages/ohbaby-llm/src/client/streaming.ts:181`）。
- 现在模型看到的只有正文加"不完整"前缀，看不出哪些工具没执行。

## 4. 通知能放在哪（P2 的前提）

一次请求末尾的顺序（`core/context/context-manager.ts:1836-1849`）：

| 顺序 | 内容 |
|---|---|
| ① | 历史消息，含上一条助手消息和已持久化的 reminder |
| ② | 本 run 还没处理的输入：用户插话、父代理消息 |
| ③ | 本步新收集的 reminder |
| ④ | `tailDirectives`，例如最后一步的收尾指示 |

- reminder 锚定在**本步即将生成的**助手消息上，回放时放在它紧前面（`lifecycle.ts:610`、`:663`；`core/context/reminder-history.ts:7-44`）。所以 reminder 永远排在插话后面，放不到被截断消息的后面。
- reminder 用 user 角色发送，每条包一层 `<system-reminder>`（`core/message/origin.ts:49-51`）。
- serializer 允许一条持久化消息投影成多条模型消息（`core/context/serializer.ts:37`）。Anthropic 会把相邻的 user 消息合成一条里的有序文本块，Chat 和 Responses 各保留两条。
- 插话是普通 user 消息，处理后按入库时间回到历史（`core/message/database-store.ts:168`）。有一个现存的窄窗口：插话在本步取完输入之后、助手消息入库之前到达时，回放顺序和实际送达顺序不一致。
- 提示词里关于提醒的现有说法：提醒"report runtime state"、"do not count as user authorization"（`core/system-prompt/prompts/primary/base.md:20`、`subagents/base.md:14`）。没有通用的优先级规则。

## 5. 最后一步

- `isFinalStep` 时工具定义整个拿掉，`tailDirectives` 放收尾指示（`core/lifecycle/lifecycle.ts:651-657`）。
- 收尾指示原文："Maximum lifecycle steps reached. Tools are disabled for this final response. Summarize completed work, state remaining work…"（`lifecycle.ts:225-236`）。
- 每个最后一步的分支都必须返回。步循环之后是一个不应到达的断言："Lifecycle loop exited without reaching a terminal state"（`lifecycle.ts:1447`）。如果截断分支改成"继续下一步"而不特判最后一步，就会撞上它。

## 6. 下游怎么消费结果（P3、P4、P6）

### 6.1 Goal

- `goalOutcomeFromRunCompletion` 只看 `status`，不看终止原因，失败一律带上 `completion.error`（`adapters/ui-inprocess.ts:5619`）。
- driver 收到失败就 `pause("runtime error: …")`（`goals/driver.ts:75-77`）。
- Goal run 还有两个入口不经过 driver：子代理结果唤醒（`adapters/ui-inprocess/subagent-wakeup.ts:244`）和后台任务结果唤醒（`adapters/ui-inprocess/background-task-wakeup.ts:285`），各自拼了"runtime error"文字。
- 三个入口最后都走 `goals/service.ts` 的 `settleTurn`（`:252`）。它现在只记用量，不负责暂停；暂停由三个入口各自在 cancelled 或 failed 时调用，succeeded 的 run 不会触发暂停。
- `run_ledger` 没有终止原因列（`services/database/schema.ts:103-119`），成功的 run 也不记截断。已有先例：`goals/blocked-audit.ts` 用进程内计数实现"同一原因连续 3 轮"。
- 结论（2026-12-04）：截断改在 loop 层续写以后，一次截断不再让 run 失败，P3 随之解决；Goal 只看 run 成败，上面这些入口都不用改（00 §3.7）。

### 6.2 子代理

- 交回给主代理的是 `completion.finalResponse`，即**最后一步**的正文（`core/agents/runner.ts:313`、`core/lifecycle/lifecycle.ts:932`）。
- `AgentRunner` 会把 `completion.terminalReason` 带到结果里（`core/agents/runner.ts:305` 附近），但成功时把 `finishReason` 写死成 `stop`（`:314`）。所以子代理宿主能拿到终止原因，拿不到失败时的正文。
- 失败的 `RunCompletion`（`runtime/run-manager/types.ts:82`）只有 `error`，没有正文。失败 run 的 `error` 就是 `finalResponse`（`runtime/run-manager/worker.ts:160-163`），会出现在 CLI stderr、Goal 暂停原因和 `run_ledger.error` 里。
- 子代理宿主失败时用错误文本当输出（`agents/subagent-host.ts:220-240`）。
- 结果太大时落文件，主代理先看到"Complete result: 文件路径"（`agents/subagents/result-artifacts.ts:197`）。
- 父代理可以给运行中的子代理发消息，在下一个 `beforeStep` 送达（`agents/subagent-host.ts:764-770`）。

### 6.3 CLI 和 SDK

- `ohbaby run` 把每一步的正文都流式写到 stdout（`packages/ohbaby-cli/src/cli/stdout-renderer.ts:100-176`），失败信息写 stderr。
- 退出码只看 prompt 状态：`succeeded` 就是 0（`packages/ohbaby-cli/src/cli/commands/run.ts:38-57`）。
- 成功的 `UiPromptCompletion` 只有 `prompt`，没有终止原因；终止原因只在 `UiPromptError` 里（`packages/ohbaby-sdk/src/contract/prompt.ts:42`、`:114`）。成功的完成记录来自 `prompt_submission` 表，这张表没有终止原因列。
- 但 prompt 记录带 `runId`（`prompt.ts:57`），SDK 的 `UiRun` 已有 `terminalReason`（`packages/ohbaby-sdk/src/contract/snapshot.ts:132`），Web 在用。
- `ohbaby run` 没有插话入口，但子代理结果、后台任务结果仍可能让 `beforeFinish` 续跑（`runtime/prompt-scheduler/current-run-inputs.ts:714-726`）。

### 6.4 界面

- 有 `error` 的助手消息在 UI 状态里映射成 `status: "error"`：持久化投影（`adapters/ui-state/persistent-store.ts:335-350`）和实时投影（`adapters/ui-state/source-session-projection.ts:270` 附近）都是这样。`UiMessage` 只有 `status` 和 `finishReason`，没有错误名，界面分不出"截断"和别的错误。
- TUI 的截断标记要求状态为完成、`finishReason` 为 `length`（`packages/ohbaby-cli/src/tui/components/message/message-row.tsx:361`、`packages/ohbaby-cli/src/tui/store/transcript.ts:315`）。现在这类消息被存成 error，标记从未显示过。
- Web（`apps/ohbaby-web/src`）的非测试代码没有使用 `finishReason`，没有截断提示。

## 7. 上下文溢出（P5）

- 现成的溢出处理：`isContextOverflowError`（`packages/ohbaby-llm/src/client/errors.ts:58-78`）识别后，lifecycle 的 `forceRecoveryStep` 强制压缩、重试一次。只有抛出的错误会触发，`finishReason` 不会。
- `isContextOverflowError` 匹配带空格的 "context window"，原样的 `model_context_window_exceeded` 带下划线，匹配不上。
- Anthropic 适配层在同一帧里先解析停止原因（`native.update()`），再合并这一帧的用量（`packages/ohbaby-llm/src/providers/anthropic.ts:909` 附近）。在解析停止原因时直接抛错，会漏记这次请求的用量。
- 已写出部分内容后抛出的溢出错误也会被重新抛出（`packages/ohbaby-llm/src/client/streaming.ts:863`），能走到 `forceRecoveryStep`。
- lifecycle 的溢出 catch 分支（`core/lifecycle/lifecycle.ts:781-826` 附近）不累计失败那次请求的用量，用量只从 `finalEvent` 累计，`onStepUsage` 也只在成功路径上报。
- 每步开始前，`capacityPressure` 已经给本步最大输出留了空间（`core/context/context-manager.ts`），准备阶段依赖本地估算。供应商也可能接受输入后在生成中填满窗口；本次未统计出现频率。协议语义和恢复规则见 00 §3.9。

## 8. 测试现状

| 位置 | 覆盖 |
|---|---|
| `tests/unit/core/lifecycle/lifecycle.unit.test.ts`（约 `:1648`、`:3336`） | `length` 时 run 失败、`terminalReason` 为 `output_length` |
| `tests/integration/core/lifecycle/failed-history.integration.test.ts`（约 `:174`） | 截断消息带 `MessageOutputLengthError` 回放 |
| `packages/ohbaby-agent/src/core/context/failed-history.unit.test.ts` | "不完整"前缀 |
| `tests/integration/core/context/serializer.integration.test.ts` | 失败消息的序列化 |
| `tests/integration/adapters/ui-runtime/protocol-terminal.integration.test.ts`（约 `:376`） | `length`、`filter` 到 `OUTPUT_LENGTH`、`CONTENT_FILTER` 的映射 |
| `packages/ohbaby-agent/src/runtime/run-manager/error-detail.unit.test.ts` | 错误码 |
| `packages/ohbaby-cli/src/tui/components/message/message-row.unit.test.tsx`（约 `:157`） | TUI 截断标记（用的是完成状态的消息，生产里不会出现） |
| `tests/smoke/agent-loop.real.e2e.test.ts` 及说明 `tests/smoke/agent-loop-README.md` | 真实模型下 length 结束的用例，断言 failed 加 `output_length` |
| `tests/integration/core/lifecycle/dynamic-tools.integration.test.ts`、`packages/ohbaby-agent/src/core/context/native-context.unit.test.ts`、`packages/ohbaby-agent/src/services/reminder/todo.unit.test.ts`、`skill-usage.unit.test.ts` | 构造了带 `MessageOutputLengthError` 的消息，字段变化后要确认仍成立 |

这些用例大多断言"截断即失败"，本轮要改写，见 04。

## 9. SWE 原则审视

| 角度 | 观察 |
|---|---|
| 状态一致 | 现在一步撞上限，整个 run 就是 failed，可这一步的正文用户已经看到、后面也能接着写。改为续写后，被截断的那条消息仍标 error（这一步确实没完成），run 按最终结果记成功或失败。这和现有的断网重试一致：被重试的消息带 `MessageStreamInterruptedError`，run 照样能成功。错误反馈议题 D10 的"原因和状态一致"指同一个错误在各处说法一致，不要求一步的状态等于整个 run 的状态 |
| 复杂度放在哪 | 通知放进 serializer 派生，而不是新加 reminder 类型：数据只有一份（消息上的标记），位置由回放决定，不需要额外的去重和锚点 |
| 信息隐藏 | 失败文字（`finalResponse`）和半截正文分开传，避免半截模型输出混进错误通道 |
| 不过度设计 | 截断规则只写在 lifecycle 一处，Goal、CLI、各入口都不另做处理；不新增终止原因；不加 `run_ledger` 列；不调高上限（2026-12-04 修订，见 00 §1.1）。拼接续写正文只是 lifecycle 里一个局部变量（00 §3.6） |
| 可逆性 | 全部可逆。数据上只给 `MessageOutputLengthError` 加可选字段，旧数据照常加载 |

## 10. 与既有文档的关系

| 文档 | 关系 |
|---|---|
| `docs/core/lifecycle/architecture.md:38` | 写着 length/filter 一律算运行失败，本轮要改 length 部分 |
| [错误反馈议题](../../2026-11-11-model-waiting-and-error-feedback/improve-1/00-discussion.md) D6 | 本轮重新打开；D10（三处状态一致）继续遵守 |
| [执行可靠性 improve-3](../../2026-09-19-execution-reliability/improve-3/04-test-and-acceptance.md) T22 | 继续遵守：A、B、C 合计连续 3 次就失败，不会无限续写 |
| [System reminder 议题](../../2026-10-18-system-reminder/README.md) | "提醒不写进 tool_result 正文"继续遵守；本轮的通知不走 reminder provider，是回放派生，不改六类提醒的规则 |
| [improve-1](../improve-1/00-discussion.md) | 改名和 lifecycle 改动在前，本轮在其之后实施 |
