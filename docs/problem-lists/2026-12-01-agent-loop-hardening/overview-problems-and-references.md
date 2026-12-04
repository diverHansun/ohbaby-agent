# 问题总览与同类项目对比

本文是 [Agent Loop 加固](README.md) 开轮前的调研素材，写于 2026-12-01。它只记录事实和初步判断，不定方案。各轮的方案在对应 improve 的 00 至 04 中讨论确定。

- 代码锚点以 main 分支 `370e5160` 为准。除特别说明外，ohbaby 的路径都相对于 `packages/ohbaby-agent/src/`。
- 参考项目都在 `code-cli/` 目录下：deepseek-harness（下文简称 dsh，它的 CLI 和包名都叫 dsh）、kimi-code、ZCode、pi，以及 claude-code、codex、opencode。
- 标注"待核实"的内容没有在代码里确认过，使用前要先查。

## 0. 已确认的方向（2026-12-01）

以下是和用户讨论后定下的方向，各轮的 00 以此为起点，细节仍在各轮讨论。

| 编号 | 轮次 | 决定 |
|---|---|---|
| C1 | improve-1 | 命名只改和术语表对不上的名字，按实际含义改成对应的词（step 就叫 step，run 就叫 run），不借机做额外重构 |
| C2 | improve-1 | 重复调用的提醒单独发一条消息，不写进工具结果正文。它相当于系统自动发出的一次 steer：不是用户说的话，但和 steer 一样在步与步之间送达 |
| C3 | improve-1 | `doomLoop` / `allowDoomLoop` 从第一次提交起就没有消费者，作为问题记录在案。实现还是删除，之后再定 |
| C4 | improve-2 | 截断导致 Goal 被暂停，以及子代理截断后已写出的正文不交回主代理，这两个都是要解决的问题 |
| C5 | improve-2 | （2026-12-04 修订："不做自动续写"已推翻，改为统一续写，见 [improve-2 / 00 §1.1](improve-2/00-discussion.md)）不做自动续写，但要做请求重发：截断的消息里有工具调用时，不执行，改为告诉模型"参数可能被截断，请用完整参数重发"，循环继续（pi、opencode 的做法） |
| C6 | improve-2 | Anthropic 的 `model_context_window_exceeded` 不再映射成 `length`，要和"输出太长"分开处理 |

## 1. ohbaby 的循环结构

### 1.1 术语

术语沿用 [轮次投影议题](../2026-11-06-turn-projection/improve-1/00-discussion.md) §3 的定义：

| 词 | 意思 |
|---|---|
| run | 一次执行，对应 `run_ledger` 里的一条记录。用户发一条消息、Goal 续跑一次、子代理唤醒主代理，各算一个 run |
| turn | `Lifecycle.run` 从 `turn:start` 到 `turn:end` 的过程。一个 run 只有一个 turn |
| step | turn 里的一次模型请求，对应一条助手消息 |
| call | step 里的一次工具调用，用 `callId` 标识 |

### 1.2 四层循环

```
prompt-scheduler drain        排队的用户消息，逐个开 run          runtime/prompt-scheduler/scheduler.ts:1123
  goals/driver.ts for(;;)     Goal 模式：一个 run 结束后自动开下一个  goals/driver.ts:23
    Lifecycle.run for(;;)     转发事件，同时盯住工具结果写库失败     core/lifecycle/lifecycle.ts:495
      runTurn for(step)       模型与工具的 step 循环                core/lifecycle/lifecycle.ts:605
```

`lifecycle.ts` 里的两层循环分工如下：

- **外层**（`run()` 里的 `for (;;)`）不管轮次。它把内层生成器吐出的事件逐个转发出去，同时用 `Promise.race` 和"工具结果写库失败"赛跑，一旦失败马上 abort。拆出这一层，是因为内层生成器停在 `yield` 上时没法响应外部的致命错误。
- **内层**（`runTurn()` 里的 `for (step…)`）每转一圈做四件事：准备上下文（包括压缩）、调用模型、执行工具、`step + 1`。模型的回复里没有工具调用时，turn 结束。

### 1.3 已经做好的部分

下面这些和同类项目一致，或者比它们做得更好，本议题不动：

| 能力 | ohbaby 的做法 | 锚点 |
|---|---|---|
| 步数上限 | 默认 1000 步。最后一步关掉工具，让模型总结已完成和未完成的工作 | `lifecycle.ts:64`、`:670-676`、`:232-243` |
| 运行中插话 | 每步开始前通过 `beforeStep` 注入；模型准备结束时 `beforeFinish` 再检查一次，有新输入就继续 | `lifecycle.ts:633`、`:1252-1259` |
| 上下文压缩 | 每步准备上下文时按阈值压缩；溢出时强制压缩并重试一次 | `lifecycle.ts:801-946` |
| 请求重试 | provider 流中断按退避重试，同一 step 重来 | `lifecycle.ts:162-175`、`:792-796` |
| Goal 续跑 | 有预算（轮数、时间、token）、安全上限、连续 3 轮同一原因才判 blocked | `goals/driver.ts`、`goals/constants.ts` |
| system reminder | 六类提醒，按锚点持久化，压缩后补发 | `services/reminder/index.ts` |

### 1.4 参考项目的循环一览

| 项目 | 循环分层 | run 内步数上限 | 运行中插话 | Goal 续跑 |
|---|---|---|---|---|
| ohbaby | 调度 → Goal → turn → step | 1000，到顶后收尾总结 | 步间注入 | 有 |
| dsh | driver → turn → step → 请求尝试 → 流，外加可选的 Goal 轮 | 无 | 持久化收件箱，分"下一步"和"下一个 turn"两个队列 | 有，默认最多 256 轮 |
| kimi-code | 事件溯源 actor：收件箱 → turn → step → 请求尝试 → 流 | 可配，默认无限，到顶直接失败 | 插话会结束当前 turn，另开新 turn | 有 |
| ZCode | 命令队列 → Goal 续跑 → turn → step → 流 | 主循环里没找到 | 步间注入，可顺带切换模型或权限 | 有，续跑前用独立模型调用校验是否完成 |
| pi | 外层处理后续消息 → 内层处理工具与插话 | 无 | 每个 step 结束后检查 | 核心没有，靠扩展 |

## 2. 问题一（improve-1）：命名纠正与重复调用检测

### 2.1 命名和术语表对不上

术语表规定一个 run 只有一个 turn，但代码里有一批带 Turn 的名字实际是按 step 算的。新人读代码时，很容易把 turn 当成 step。

**内部名字，改起来便宜**（都只在 `ohbaby-agent` 包内使用）：

| 名字 | 实际含义 | 位置 | 引用数 |
|---|---|---|---|
| `prepareTurnWithProgress` | 每个 step 准备一次上下文 | `core/lifecycle/lifecycle.ts:1923` | 4 |
| `PreparedTurn` | 一个 step 准备好的请求 | `core/context/types.ts:241` | 16 |
| `PrepareTurnInput` | 同上，注释里写的是"这个 step 的助手消息" | `core/context/types.ts:205` | 14 |
| `ContextManager.prepareTurn` / `prepareTurnUnlocked` | 每个 step 调用一次 | `core/context/context-manager.ts:1881`、`:1708` | 10 / 2 |
| `TurnContext` / `createTurnContext` | 带 `step`、本 step 的 `finishReason` 和工具结果 | `core/lifecycle/types.ts:108`、`lifecycle.ts:1869` | 11 / 3 |
| `LifecycleConfig.shouldStopAfterTurn` | 每个 step 结束后都会调用 | `core/lifecycle/types.ts:136` | 2 |
| `ContextEvent.TurnPrepared`（总线事件 `context.turn-prepared`） | 每个 step 发一次；界面看不到，不持久化 | `core/context/events.ts:93-94` | 4 |

另外两处不算错，但值得顺手处理：

- `createTurnEndEvent`（`lifecycle.ts:1889`）本身是对的，因为它只发一次 `turn:end`。但它接收的是 step 级的 `TurnContext`，所以事件里的 `step`、`finishReason` 和工具结果取自最后一个 step。
- `AgentRunResult.steps`（`core/agents/types.ts:74`）永远是 0（`core/agents/runner.ts:307`），从来没被真正赋值。

**有风险的名字**（跨包、持久化或出现在协议里）：

- **Goal 里的 turn 实际指 run**，准确地说是"经 Goal 准入的 run"。普通用户发起的 run 不计数（根据调用点推断）。
  - 持久化字段：`goal_record.data` 里的 `turnsUsed`、`budgetLimits.turnBudget`（迁移 `007_goal_record`）。
  - 跨到 SDK：`UiGoal.turnsUsed`、`turnBudget`（`packages/ohbaby-sdk/src/contract/snapshot.ts:82,84`），Web 和 TUI 都在读。
  - 内部还有二十多个相关名字，例如 `GoalTurnTicket`、`runGoalTurn`、`GOAL_SAFETY_CAP_TURNS`、`renderGoalTurnPrompt`。
- 快照的 `turn_id`、事件 `turn:start` / `turn:end`、SDK 的 `UiTurn` / `listEndedTurns` / `lastTurnEndedAt`：在 run 和 turn 一对一的前提下都是对的，不用改。

**给模型和用户看的文字：**

- `core/system-prompt/prompts/primary/base.md:64` 写的是"need two more turns recovering from a missed result"，这里说的其实是 step（多来回几次模型请求）。这是唯一一处明确用错的提示词。
- 提示词和界面文案里的"continuation turns""turns remaining""Goal auto-continue (turn N)"等，指的都是 Goal 续跑的 run。在一对一的前提下说得通。

**参考项目怎么命名：**

| 项目 | 命名 |
|---|---|
| dsh | turn 是一次处理收件箱的过程，step 是一次模型请求加工具，Goal 的外层迭代叫 round，单独计数（`deepseek-harness/docs/glossary.md:37-39`）。和 ohbaby 的术语表最接近 |
| kimi-code | turn 包含多个编号的 step，事件是 `turn.step.started/completed` |
| pi | turn 是"一次助手回复加上它的工具调用"，相当于 ohbaby 的 step（`pi/packages/agent/src/types.ts:532`） |
| ZCode | turn 是一轮输入，step 层的命名没有核实 |

**方向（C1）：** 只改对不上的名字，按实际含义改成对应的词，比如 `prepareTurn` 改成 `prepareStep`、`TurnContext` 改成 `StepContext`。Goal 的 turn 牵涉持久化数据和 SDK，改名时只改代码名还是连持久化字段一起改，留到 improve-1 的 00 再定。dsh 把 Goal 迭代单独叫 round，这个思路可以参考。

### 2.2 重复调用与死循环检测

**ohbaby 现状：完全没有。**

- `doomLoop` / `allowDoomLoop` 只在配置 schema 里有（`config/agents/types.ts:107,123`，`agents/types.ts:22,35`），除了一个校验测试，没有任何地方读取。
- `git log` 显示它们从第一次提交起就只有"新增"，从来没有消费者，也不是后来被删掉的。设计文档 `docs/config/agents/data-model.md:128-133` 写着"检测到 doom loop 时会警告并中止"，这个行为从未实现。
- `normalizeToolCalls`（`lifecycle.ts:251-266`）生成 `rawArguments` 时直接 `JSON.stringify`，不排序键。如果用它来比较参数，键顺序不同的同一个调用会被当成两个。

**参考项目的做法：**

| 项目 | 怎么算重复 | 阈值与动作 | 什么时候清零 | 提醒放在哪 |
|---|---|---|---|---|
| dsh | 工具名相同，参数排序键后序列化相同，只看连续的调用 | 3、5、8 次提醒：第一次温和（"再调之前先仔细分析上次结果"），之后带上工具名、次数和参数，明确"别再用同样的参数调用"。从不拦截、不停止 | 出现新的用户消息时（压缩不清零）。可以配置某些工具"透明"，既不计数也不打断计数 | 单独一条持久化的 user 消息，不改工具结果 |
| kimi-code | 同上，跨 step 连续计数 | 3 次：问模型下一次调用想得到什么新信息；5 次：让它三选一（做证伪检查、问用户、下结论）；8 次："现在写最终回复，不要再调工具"；超过 12 次：强制结束 turn | 新的 turn | 用 `<system-reminder>` 包好，**追加进工具结果正文**；第 12 次时单独发一条 user 消息 |
| ZCode | 同上，批内也算 | 恰好 3 次时提醒一次，每个 turn 最多 3 条异常提醒。可选再加一个"本 turn 工具调用总数"预算提醒。不拦截 | 有插话或排队命令被处理时 | 工具执行前，作为 system reminder 附件写入 |
| opencode | 当前助手消息的最后 3 个工具部分完全相同（不排序键） | 走权限系统弹窗问用户，默认 ask，用户拒绝等于拦截 | 待核实 | 权限请求。注意：这段代码已经随旧包一起删除，当前只剩配置和文档 |
| claude-code | 没有 | 只有一句提示词：被拒绝后不要原样重试 | — | — |
| codex、pi | 没有 | dsh 的说明里提到，它这个检测是从 pi 的一个扩展移植来的 | — | — |

**可以接入的位置：**

- **计数状态**：`runTurn` 里已经有 run 级的局部状态（`lifecycle.ts:576-603`，比如 `allToolCalls`、`failedStepAttempts`）。子代理也走同一个 `Lifecycle`（`subagent-host.ts` → `core/agents/runner.ts` → `runtime/run-manager/worker.ts:257`），所以计数器放在这里，天然就是每个 run、每个代理各自独立。
- **提醒怎么送达**，现成的有两条路：
  - `tailDirectives`：只追加到这次请求，不持久化（`context-manager.ts:502-504`）。最后一步的收尾提示就是这么送的。
  - reminder provider：持久化为带锚点的 user 消息，`event` 类型按 key 在整段历史里去重（`services/reminder/index.ts:60-146`）。provider 能读到历史，可以自己扫最近的工具调用。
- **拦截或询问用户**：权限检查在 `core/tool-scheduler/scheduler.ts:1044-1150`。但 `full-access` 模式会直接放行（`permission/evaluator.ts:133`），而且 `PermissionType` 里没有 doom loop 这一类。

**已有的约束：** [system reminder 议题](../2026-10-18-system-reminder/00-discussion.md) 第 44 行决定提醒和工具结果分开放：Anthropic 协议下在整批 tool_result 后面追加并列的 text block，不写进 tool_result 正文。kimi-code 把提醒塞进工具结果的做法和这条决定冲突，dsh 单独发一条消息的做法和它一致。

**improve-1 要讨论的问题：**

1. 只提醒（dsh、ZCode），还是到一定次数后强制结束（kimi-code），或者走权限问用户（opencode）？
2. 阈值和每档提醒怎么写。kimi-code 的"三选一"和"要求给出最终回复"对引导模型跳出循环最具体，可以重点参考。
3. 计数要不要看工具结果，比如同一个调用每次都返回同样的错误。目前所有参考项目都只看调用本身，不看结果。
4. 什么时候清零：新的用户消息、插话，还是新的 run？
5. 提醒已定为单独一条消息（C2）。还要定它走哪条现成通道：像 steer 那样作为 runtime input 持久化、做成 reminder provider，还是用不持久化的 `tailDirectives`。这会影响缓存命中和恢复会话时的行为。
6. `doomLoop` / `allowDoomLoop` 配置是接上还是删掉（C3，暂不定），`data-model.md` 的描述也要同步。

## 3. 问题二（improve-2）：输出被截断时 run 直接失败

### 3.1 现状

模型输出撞上 max output tokens 时，整条链路是这样的：

1. **provider 映射**：Anthropic 的 `max_tokens` **和** `model_context_window_exceeded` 都映射成 `"length"`（`packages/ohbaby-llm/src/providers/anthropic.ts:45-47`）。Chat Completions 原样传 `length`，Responses 把 `max_output_tokens` 映射成 `"length"`。
2. **工具调用在进 lifecycle 之前就被丢掉了**：`finishReason` 为 `length` 时，`packages/ohbaby-llm/src/client/streaming.ts:677-681` 不解析工具调用，原生 `modelState` 也一起丢掉。
3. **lifecycle 判失败**（`lifecycle.ts:1087-1139`）：`terminalReason` 是 `output_length`，`success: false`，消息标记为 `MessageOutputLengthError`。工具不执行，也不存工具部分。已经流出来的正文保留。
4. **下一次请求怎么带上这段历史**：正文前面加上"[Response incomplete: output limit reached.]"，作为普通历史发出去（`core/context/failed-history.ts:36-44`）。
5. **run 状态**：`failed`，错误码 `OUTPUT_LENGTH`，`retryable: false`（`runtime/run-manager/error-detail.ts:111-125`）。
6. **Goal 模式会被暂停**：除了成功和取消，其余状态一律算失败（`adapters/ui-inprocess.ts:5642-5663`），`goals/driver.ts:75-77` 随后调用 `pause("runtime error: …")`。结果是 Goal 停在"runtime error: Model output reached the configured token limit before completion."，要用户手动 `/goal resume`。
7. **子代理**：执行记为 `failed`，输出和错误都是这句错误信息，**已经写出的正文不会交回给主代理**（`agents/subagent-host.ts:219-241`、`:1988-2001`）。

max output tokens 默认是 32,768（`packages/ohbaby-sdk/src/contract/connect-model.ts:9`），可以按模型配置，运行中从不调高。

**这是一个有意做过的决定。** 现在的行为写进了权威文档，不是疏漏：

- `docs/core/lifecycle/architecture.md:38`：length/filter 算运行失败，不执行该输出中的工具，不自动续写。
- [模型等待与错误反馈](../2026-11-11-model-waiting-and-error-feedback/improve-1/00-discussion.md) D6：部分输出后中断，保留内容并说明；"本轮"不新增自动重发或续写。
- [执行可靠性 improve-3](../2026-09-19-execution-reliability/improve-3/04-test-and-acceptance.md) T22：length/filter 不能被续跑变成无限续写。

所以 improve-2 是在重新打开 D6，00 里要写清楚为什么现在改；同时必须满足 T22，续写要有上限。

### 3.2 参考项目的做法

| 项目 | 截断的消息里有工具调用 | 纯文本被截断 | 调高上限 | 最终会失败吗 |
|---|---|---|---|---|
| ZCode | 不走续写，正常执行解析出来的工具（参数不完整时怎么处理，待核实） | 保存部分回复，追加一条不进历史的提示"直接接着写，不道歉、不回顾，把剩下的拆小"，最多 3 次 | 不调 | 第 4 次截断时报可恢复错误，turn 失败 |
| claude-code | 正常执行（截断 JSON 怎么处理，待核实） | 最多 3 次 meta 消息"直接接着写"，保留部分回复 | 先从 8k 调到 64k，静默重试一次 | 3 次用完后放出错误 |
| opencode | 参数不完整的调用作为错误结果返回："撞上输出上限，请用完整参数重发"；完整的调用照常执行（这是现行 `packages/core` 的做法；较早的 `packages/ai` 实现两个都不执行，见 §3.3 E1） | 合成一条消息让模型接着写，并把剩余工作拆小 | 不调 | 连续 3 次截断后失败 |
| pi | **全部不执行**，每个调用返回错误结果："参数可能被截断，请用完整参数重发"，然后继续循环 | turn 正常结束，正文保留，界面提示被截断 | 不调；如果实际输出比上限小（说明是上下文压力），压缩后重试一次 | 不失败 |
| kimi-code | 照常执行 | turn 以"完成"结束，标记 `truncated: true` | 不调 | 主代理不失败；子代理报错，父代理收到"可以继续"的提示 |
| dsh | 丢掉所有工具调用 | turn 结束 | 不调 | SDK 默认报错 |
| codex | 只有完整流完的项会进工具分发 | 终止，不重试 | 不调 | 失败 |

归纳起来有两种主流做法，可以组合使用：

- **有工具调用时**：把这批工具调用都变成错误结果，告诉模型"参数可能被截断，请重发"，循环继续（pi、opencode）。这比"照常执行"更安全，因为截断的 JSON 可能刚好能解析，但内容是残缺的。
- **纯文本时**：发一条"直接接着写"的提示，最多 3 次（ZCode、claude-code、opencode）。

没有一家是无限续写的。

**已定的方向：** 不做自动续写，做请求重发（C5）；Goal 被暂停、子代理正文不交回都要解决（C4）；`model_context_window_exceeded` 要和 `length` 分开（C6）。

**improve-2 要讨论的问题：**

1. 请求重发需要 `streaming.ts` 不再在 `length` 时丢掉工具调用，或者至少把"有过哪些工具调用"传给 lifecycle，这样才能为每个调用生成错误结果。改哪一层？
2. 重发要有上限，以满足 T22。连续截断几次后停止？停止时 run 判失败，还是像 pi、kimi-code 那样以"完成但被截断"结束？
3. 纯文本被截断（没有工具调用）时怎么办：run 以"完成但被截断"结束，还是仍判失败？这决定 Goal 会不会被暂停。
4. Goal 不再因截断暂停之后，用什么防止它反复截断、空转？Goal 的预算和安全上限够不够？
5. 子代理被截断时，已写出的正文怎么交回主代理，主代理怎么知道这是不完整的结果？
6. `model_context_window_exceeded` 拆出来后走哪条路：并入现有的上下文溢出处理（强制压缩后重试一次），还是单独处理？其他 provider 有没有类似的混用？
7. 要不要像 claude-code 那样先调高上限重试一次。ohbaby 默认已经是 32k，收益可能不大。

以上 7 题已在 §3.3 的 E1 至 E6 全部定下。

### 3.3 improve-2 预先确认的决定

> 2026-12-04 修订：本节是 2026-12-03 的讨论记录。之后用户把有正文的截断（A）也改为续写，`output_truncated`、Goal 截断计数、子代理不完整标注随之取消。现行结论以 [improve-2 / 00](improve-2/00-discussion.md) 为准。

这里记下逐项确认的结论和两轮审查的来龙去脉。正式规划已写成 [improve-2 的 00 至 04](improve-2/00-discussion.md)（2026-12-03），以那边为准。本节的代码锚点以 main 分支 `1f869ed9` 为准。

E1 至 E6 确认后做过两次审查，表格里按来源标注：

- **审查补充**：内部子代理审查补上的实现约束，不改变已确认的方向。
- **Astra 审查补充**：通过 Pi 调用 GPT-6.2 Astra（`magpie/codex/gpt-6.2-astra`，thinking high）做的外部审查，关键事实已在 ohbaby 代码里核实，经用户同意补入。它因沙箱限制没有读本机的参考项目，对照的是 GitHub 上的公开源码。其中 E5 的 Chat 协议一条改动了原决定，已在该处注明。同时请求的 Gemini 4 Neon 两次都因额度不足没有返回结果，用户决定不再补审。
- **第二轮修订（2026-12-03）**：用户对 Astra 第一轮的一条意见提出不同看法，并确认按三种截断分清原因和处理。我调研了参考项目，Astra 做了第二轮审核，用户确认后改写了 E1 的送达方式、E2 的三种截断和粘滞规则、E3 的计数口径、E4 的说明文字，并在文末补了"其他约定"。标"第二轮修订"的行即这次改动。

#### 三种截断的分法（第二轮修订）

回复撞上输出上限（三种协议都映射成 `length`：Anthropic 的 `max_tokens`、Chat 的 `length`、Responses 的 `max_output_tokens`）时，按回复内容分成三种，E1 到 E4 都按这张表引用：

| 情况 | 怎么判定 | 怎么处理 | run 结果 |
|---|---|---|---|
| A 有正文的纯文本截断 | 没有工具调用，正文去掉空白后不为空 | 不续写，不重试（E2） | 成功，终止原因 `output_truncated` |
| B 带工具调用的截断 | 有工具调用（不论有没有正文） | 不执行，通知模型重发（E1） | 和 C 合计连续 3 次时失败，`output_length` |
| C 没有正文的截断 | 没有工具调用，正文为空或只有空白（可能有思考） | 通知模型缩短思考、直接给结果（E1 的通道） | 和 B 合计连续 3 次时失败，`output_length` |

- B、C 用完次数后的处理完全一样（run 失败、Goal 暂停、子代理失败），所以共用终止原因 `output_length` 和错误码 `OUTPUT_LENGTH`，不新增终止原因。区别记在 `MessageOutputLengthError` 新增的 `kind`（`tool_calls` 或 `no_text`）上。旧记录没有 `kind`，按旧方式回放，不派生通知。
- 失败文字只写能证明的事。连续 3 次里最后一次是 C 时写"模型连续 3 步输出超限，最后一步没有产出正文"；是 B 时写"模型连续 3 步输出超限，工具调用没能完成"。不写成"三步都没有正文"。
- 参考：kimi-code 把空正文单列成可重试的 `empty_response`；ZCode 把只有思考的截断和普通截断合用 3 次续写。我们取 ZCode 的合并计数，理由是两者处理相同。
- 不在本轮：没撞上限、正常结束但只有思考的回复（kimi-code 也当成 `empty_response` 重试）。ohbaby 现在不处理，留作观察。

#### E1：截断的消息里有工具调用时（2026-12-03）

**做法：** 不执行这些工具调用，也不把它们存成工具部分；run 不结束。被截断的消息后面紧跟一条系统通知，点名哪些工具没有执行，措辞固定、不带条件（第二轮修订）：

> 上次回复撞上了输出上限，`write`、`edit` 没有执行，参数可能不完整。要完成这些操作，必须用完整参数重发；内容过大时拆成几次提交。

C（没有正文）的通知改为说明"上次回复用完了输出额度却没有产出正文，请缩短思考，直接给出结果"。

**先机制、后用户（第二轮修订，用户确定的原则）：** 系统通知讲的是运行机制（发生了什么、要完成操作必须守什么规则），用户消息决定任务方向。模型先遵循运行机制，再在机制允许的范围内按用户的要求做。落到实现上就是两点：

1. **顺序**：通知紧跟被截断的消息，用户插话排在通知后面。pi、opencode 的截断通知（tool_result 错误）和 ZCode 的工具异常提醒都是这个顺序（pi `agent-loop.ts:276-304`，opencode `runner/llm.ts:192-198`，ZCode `turn-tools.ts:308-318`）。
2. **措辞不因插话而降级**：通知始终要求重发，不因为用户插话就改写或撤掉。用户随后说"别写了"，事实和方向并不矛盾，模型不再重发；用户说"继续写"，模型必须按规则用完整参数重发、大内容拆小。pi、opencode 的通知也都是无条件的"重发"，没有一家因为插话改写截断通知。

这条推翻了第一轮"有插话时不要求重发"的补充。ohbaby 现有的提示词已写明提醒"只报告运行状态，不算用户授权"（`core/system-prompt/prompts/primary/base.md:20`、`subagents/base.md:14`），不再加全局优先级规则。

| 项 | 结论 |
|---|---|
| 工具名从哪来 | lifecycle 在 `finalEvent.messageSnapshot.toolCalls` 里已经拿到被截断调用的名字和 id，参数 JSON 不完整也不影响。不用改 `streaming.ts` 丢弃工具调用的逻辑 |
| 工具名存在哪 | 存进那条助手消息已有的错误标记 `MessageOutputLengthError`。它现在只有 `name` 字段（`core/message/types.ts:120`、`core/message/events.ts:17`），加可选的工具名列表和 `kind`（`tool_calls` / `no_text`） |
| 消息怎么送达（第二轮修订） | 不走 reminder provider。reminder 总是锚定在本步即将生成的助手消息、排在本 run 待处理的插话后面（`core/context/context-manager.ts:1836-1849`、`core/context/reminder-history.ts:7-44`），放不到被截断消息的后面。改为在历史回放时派生：serializer 遇到带 `kind` 的 `MessageOutputLengthError`，就在这条助手消息后面加一条 user 角色的 `<system-reminder>` 通知。serializer 本来就允许一条消息投影成多条模型消息（`core/context/serializer.ts:37`）。通知不单独存库，界面不显示；同样的历史每次投影出同样的前缀，但不保证命中缓存 |
| 正文怎么回放 | 不变。被截断的正文照旧带"[Response incomplete: output limit reached.]"前缀作为历史发出去（`core/context/failed-history.ts`） |
| 上限 | 同一个 run 里，B 和 C 合计连续发生 3 次就停，第 3 次时 run 判失败，错误码仍是 `OUTPUT_LENGTH`。A 不计数，见 E2 |
| 什么时候清零 | 中间只要有一步正常完成（没有撞上上限），连续计数就归零。插话、压缩都不影响 |
| 计数放在哪（审查补充） | lifecycle 的局部变量，和 `forceRecoveryStep` 一样。通知由回放派生，判 run 失败由 lifecycle 做 |
| run 怎么接着跑（审查补充） | 截断这一步不发 `turn:end`，把 `parentMessageId` 设为这条助手消息，然后进入下一步，和现有"`beforeFinish` 返回继续"的分支（`core/lifecycle/lifecycle.ts:1246` 附近）一样 |
| 碰上最后一步（第二轮修订） | 最后一步本来就拿掉了全部工具定义（`core/lifecycle/lifecycle.ts:651-657`），收尾指示也写明"工具已关，说明还剩哪些工作"（`lifecycle.ts:225-236`）。它是最后出现、最具体的机制指示，以它为准，通知措辞不变。**最后一步本身出现 B 或 C 时，不管累计几次，当步就判失败**（`output_length`，文字"收尾时达到输出上限"）。否则按"继续下一步"走会越出循环，抛出"Lifecycle loop exited without reaching a terminal state"（`lifecycle.ts:1447`） |
| 和压缩的关系（第二轮修订） | 通知随被截断的消息一起保留或一起被压缩掉。C 的消息没有正文，已有的 `ensureInterruptionFact`（`core/message/interruption.ts:39`）会补一个合成的事实 part，这条消息照样能回放，通知也就有了依附的位置。要验收两种情况：截断后立刻压缩，下一步仍收到一次通知；旧消息已被压缩，通知不再出现 |
| 插话的实际位置（第二轮修订） | 有一个现存的窄窗口：插话在本步取完输入之后、助手消息入库之前到达时，回放按入库时间排序（`core/message/database-store.ts:168`），会排到被截断消息前面，可模型实际是下一步才收到它。验收时用请求里的 `inputIds` 核对当次请求、下一步、重启后回放三处顺序一致；不一致时以送达顺序为准修正 |
| 没有名字的调用（审查补充） | `ToolCallSnapshot` 的 `callId`、`name` 是可选的，没有名字时默认是空字符串（`packages/ohbaby-llm/src/client/streaming.ts:181`）。提醒要有兜底说法，例如"一个工具调用没有执行" |
| 原生状态（审查补充） | `length` 时原生 `modelState` 被丢弃（`streaming.ts:745-748`），接着跑时这条消息只按纯文本回放，不带原生的思考块。因为没有待配对的 tool_use，Anthropic 和 Responses 协议都合法，这条消息之前的缓存前缀也不变 |
| 界面（审查补充，已在 improve-2 02 定下） | 这条消息仍存成 error（这一步确实没完成），但界面对 `MessageOutputLengthError` 显示"回复达到输出上限，工具调用未执行"或"……没有产出正文"，不显示成一般错误，见 [improve-2 02](improve-2/02-optimization-plan-and-change-scope.md) D12 |

**为什么不照搬 pi、opencode 的存法：** 它们把截断的调用存成工具部分，参数存 `{}`，再给每个调用配一条错误结果。要照搬，就得改三种协议的回放（Anthropic 要求 tool_use 和 tool_result 成对），还要改"失败消息只回放正文"的现行规则。第二轮修订后，我们的通知**位置**已经和它们一致（紧跟被截断的消息、在插话前面），只是用 user 角色的 `<system-reminder>` 代替 tool_result 错误，改动小得多。dsh 直接丢弃截断的工具调用，不给通知。

**上限取 3 次的依据：** opencode、ZCode、claude-code 都是 3 次左右；同时满足 T22，不会无限重发。

**整批都不执行的依据（Astra 审查补充）：** opencode 不同版本做法不同。现行 `packages/core` 会执行截断消息里已经完整的调用；它较早的 `packages/ai` 实现有一条测试明确要求：同一批里一个完整、一个残缺时，两个都不执行（GitHub 上 `packages/ai/test/loop-steps.test.ts`）。E1 和 pi、旧版 opencode 一致。

**与参考项目不同处的风险：** pi、opencode 用"每个调用一条错误结果"，模型训练中最常见的就是"工具报错后重试"，信号最强；我们用一条紧跟的系统通知，信号弱一些。ZCode 的工具异常提醒、dsh 的重复调用提醒用的也是单独消息，说明模型能理解这种提醒，风险可以接受。另一处差异：opencode 会执行截断消息里已经完整的调用，我们一个都不执行（和 pi 一样），代价只是模型要重发几个调用，不会产生副作用。实施后如果发现模型经常不重发，再考虑改用 pi 的做法。

#### E2：纯文本被截断时（2026-12-03）

**做法：** 不自动续写（C5）。run 按"完成但被截断"结束，不判失败。

| 项 | 结论 |
|---|---|
| run 结果 | 记为成功，终止原因新增 `output_truncated`，和 E1"连续 3 次截断后失败"的 `output_length` 区分开 |
| 消息存法（审查补充） | 存为完成、`finish: "length"`，不再挂 `MessageOutputLengthError`。原因：run 记为成功、消息却是 error，违反[模型等待与错误反馈议题](../2026-11-11-model-waiting-and-error-feedback/improve-1/00-discussion.md) D10"同一个错误在 prompt、run、message 里原因和状态必须一致"；界面也会把带 error 的消息显示成错误（`adapters/ui-state/persistent-store.ts:340-347`） |
| 消息回放（审查补充） | 被截断的正文照旧带"不完整"前缀回放，模型下次知道上回话没说完。现在只有 `finish` 为 error 的消息才加前缀（`core/context/failed-history.ts:27`、`core/context/serializer.ts:67`）。`selectFailedHistoryText` 按错误名分支，A 没有 error，只放宽条件会让正文整段消失，要单独写分支，见 [improve-2 02](improve-2/02-optimization-plan-and-change-scope.md) Stage 2a |
| 没有正文的截断（第二轮修订） | 即三种截断里的 C，按 E1 处理：和 B 合计连续 3 次，通知模型缩短思考、直接给结果，用完时失败文字只陈述能证明的事（见"三种截断的分法"）。kimi-code 同样单独检查空白正文 |
| 插话续跑后的结果（第二轮修订） | `output_truncated` 的定义是"本 run 里出现过 A"，不是"最后一条回复不完整"。例子：长报告被截断后，排队的插话让 run 接着跑，最后一步只回一句"好的"；按最后一步结算会记成普通成功、退出码 0，可报告仍缺半截。`ohbaby run` 会把每一步的正文都写到 stdout（`packages/ohbaby-cli/src/cli/stdout-renderer.ts:100-176`），已写出的半截内容收不回来，所以少报比多报危险。dsh 粘滞保留 `max-tokens`，codex 的 `error_seen` 也不清除。边界：只有 A 会留下这个标记，B 重发成功后不会变成 A；取消、中断和真正的失败仍用各自的终止原因，压过 `output_truncated`。代价：插话后模型把剩下的写完了，也会多报一次"可能不完整"，文字因此写成"本次运行中有回复达到输出上限，可能不完整"，界面按消息逐条标注，用户能看到是哪一条 |
| run 怎么结束（审查补充） | 走正常的完成路径，包括 `beforeFinish`，这样排队中的插话仍能让 run 接着跑。现在的 `length` 分支跳过了 `beforeFinish` |
| 最后一步被截断（审查补充、第二轮修订） | 最后一步（关工具收尾）出现 A 时，终止原因用 `output_truncated`，不用 `max_steps_finalized`，因为内容确实不完整。出现 B 或 C 时当步判失败，见 E1 |
| 界面 | Web 和 TUI 在这条回复下面显示"回复达到输出上限，可能不完整"，不显示成错误。TUI 现有的截断标记要求消息状态为完成、结束原因为 `length`，现在这类消息被存成 error，标记从未显示过，一并修好 |
| 非交互模式 | `ohbaby run` 现在按 run 结果设退出码，成功就是 0（`packages/ohbaby-cli/src/cli/commands/run.ts:38-56`）。截断时改为退出码 1，并在 stderr 提示 `output limit reached in this run; the response may be incomplete`，避免脚本把半截输出当成完整结果。终止原因的取法见 [improve-2 02](improve-2/02-optimization-plan-and-change-scope.md) D13：按 prompt 记录的 `runId` 读 SDK 已有的 `UiRun.terminalReason`，不改 prompt 契约 |
| 权威文档（审查补充） | `docs/core/lifecycle/architecture.md:38`（length/filter 一律算运行失败）要改。improve-2 的 00 要写清为什么重开 D6：当时只决定"本轮不做"，现在发现判失败会连带暂停 Goal、子代理丢正文 |
| 用户想继续 | 自己发"继续"，模型能从回放的历史里看到断在哪 |
| 和 E1 的关系 | 先出现几次 B、接着来一次 A 时，按本项处理，run 正常结束；A 让 B/C 的连续计数归零 |

Goal 遇到这种 run 之后怎么办，见 E3。

**为什么不判失败：** 文字已经交给了用户，判失败只带来副作用（Goal 暂停、子代理丢正文），而这两个副作用正是 C4 要解决的问题。kimi-code 记为完成并加 `truncated` 标记，pi 正常结束并在界面提示。ohbaby 也有先例：最大步数收尾记为成功，终止原因是 `max_steps_finalized`。

**与参考项目不同处的风险：** opencode、ZCode、claude-code 会先自动续写最多 3 次，用完才失败；dsh、codex 直接判失败。我们选的是 kimi-code、pi 这一派。主要风险是无人值守的调用方把半截输出当成完整结果。pi 在非交互的 text 输出模式下退出码为 1（JSON 模式不走这个分支，Astra 审查补充），dsh 的 SDK 默认报错，所以上表加了非交互模式那一行。

#### E3：Goal 遇到截断时（2026-12-03）

**做法：** 单次截断不暂停 Goal，照常续跑；连续截断才暂停，并写清楚原因。

| 情况 | 结论 |
|---|---|
| 单个 run 纯文本截断（E2，run 记为成功） | Goal 照常续跑下一轮。下一轮能看到上回带"不完整"标记的正文 |
| 连续 3 个 Goal run 的最后一步都是 A（第二轮修订） | 暂停 Goal，原因写"连续 3 轮回复都超出输出上限"。看最后一步，不看粘滞的 `output_truncated`：否则连续三轮都"中途截断过、最后正常收尾"也会被暂停。最后一步是否为 A 用已有的最后一步 `finishReason` 判断（`core/lifecycle/lifecycle.ts:1250` 附近） |
| 同一个 run 里带工具调用的截断连续 3 次（E1，run 判失败） | 暂停 Goal，原因沿用 run 的失败文字（"连续 3 步输出超限，工具调用没能完成"或"……最后一步没有产出正文"，见"三种截断的分法"），不再是"runtime error: …" |

| 项 | 结论 |
|---|---|
| 为什么是 3 次 | 和 E1 一致，也和 Goal 现有的"同一原因连续 3 轮判 blocked"一致 |
| 怎么数连续 3 个 Goal run（审查补充） | 已核实：`run_ledger` 没有终止原因这一列（`services/database/schema.ts:103-119`），成功的 `output_truncated` run 更是不留痕迹，所以"从 run 记录往回看"行不通。改为照搬 Goal 现有"同一原因连续 3 轮判 blocked"的做法：进程内计数（`goals/blocked-audit.ts`），给 `GoalTurnOutcome` 加上终止原因和"最后一步是否为 A"，重启后计数归零。重启归零可以接受，最坏情况是多跑几轮 |
| 怎么写出清楚的暂停原因 | 现在 `goalOutcomeFromRunCompletion`（`adapters/ui-inprocess.ts`）和 `goals/driver.ts` 都不看终止原因，失败一律写成"runtime error: …"。要让它们区分 `output_length`，具体落点见下一行 |
| 计数和暂停放在哪（Astra 审查补充） | Goal run 不只由 `goals/driver.ts` 发起。子代理结果唤醒、后台任务结果唤醒主代理时，也会直接执行并结算 Goal run（`adapters/ui-inprocess/subagent-wakeup.ts:244`、`adapters/ui-inprocess/background-task-wakeup.ts:285`），不经过 driver。只改 driver，"两次普通续跑截断加一次唤醒截断"这种组合就会漏数。所以计数和暂停原因都放在所有入口共用的结算处（`goals/service.ts` 的 `settleTurn`），每张 Goal 准入票只计一次，恢复结算也走这条路径。两个唤醒入口各自拼的"runtime error"文字同样改为按终止原因区分 |

**参考项目的分歧与取舍：** 没有一家会因为截断暂停 Goal。kimi-code 把截断的一轮算作完成，照常续跑；dsh 保持 active 但停止自动续跑；ZCode 退出续跑循环，目标保持 active。dsh 和 ZCode 停下来的理由成立：截断说明有异常，一直续跑可能每轮都撞上限、白白消耗 token，只靠 Goal 预算和 1000 轮安全上限兜底太松。所以本项在 kimi-code 的基础上加了连续 3 次的刹车。没有照搬 dsh，是因为 Goal 模式下用户通常不在场，单次截断多半是模型一次写太多，下一轮拆小就能过去；而 ohbaby 也没有现成的"active 但不续跑"状态，暂停加清楚的原因，用户一看就懂，`/goal resume` 即可继续。

#### E4：子代理被截断时（2026-12-03）

**做法：** 已写出的正文交回主代理，并在正文第一行说明内容不完整。

| 情况 | 子代理状态 | 主代理收到什么 |
|---|---|---|
| 纯文本截断（E2，run 记为成功） | 完成，`reason: output_truncated` | 最后一步的正文（子代理只交回最后一步正文，`core/agents/runner.ts:313`）。正文最前面加一行说明，并提示可以给它发消息，让它继续写或写得更简短。说明分两种（第二轮修订）：最后一步就是 A 时写"子代理的最终回复超出输出上限，内容不完整"；最后一步正常、但此前有回复被截断时写"子代理此前有回复超出输出上限，部分内容可能缺失" |
| 带工具调用的截断连续 3 次（E1，run 判失败） | 失败，`reason: output_length` | 错误信息，加上最后一段非空正文，再附上现有的"实例还开着，可以发消息让它继续"的提示 |
| 正文很长 | — | 沿用现有子代理结果的处理方式，不另设长度截断 |

要改的地方：

1. lifecycle 截断时保留真实正文。纯文本截断（E2）走正常完成路径，`finalResponse` 本来就是正文。连续 3 次失败（E1）时，`finalResponse` **仍保留** `OUTPUT_LENGTH_MESSAGE`，最后一段非空正文放进 `LifecycleResult` 的一个新字段，由子代理宿主读取。审查补充的理由：失败 run 的 `error` 就是 `finalResponse`（`runtime/run-manager/worker.ts:160-163`），它会出现在 CLI 的 stderr、Goal 的暂停原因和 `run_ledger.error` 里，换成半截正文会让这些地方都变成一段乱入的模型输出。
2. 正文和终止原因要一层层传到子代理宿主（Astra 审查补充）。路径是 lifecycle → `RunCompletion`（`runtime/run-manager/manager.ts`）→ `AgentRunner`（`core/agents/runner.ts`）→ 子代理宿主（`agents/subagent-host.ts` 的 `successfulOutput`、`persist`）。现在失败的 `RunCompletion` 不带正文，只在 `LifecycleResult` 上加字段，宿主照样拿不到。（第二轮修订核实：`AgentRunner` 已经把 `terminalReason` 传下去了，只是成功时 `finishReason` 写死成 `stop`，所以要补的是失败时的正文，终止原因不用另传。）
3. 结果块在截断时加说明，并把"可以让它继续"的提示从"失败且实例开着"扩展到截断场景（`agents/subagents/result-artifacts.ts`）。结果太大时，主代理先看到的是"Complete result: 文件路径"（`result-artifacts.ts:197`），所以"内容不完整"的说明要写在文件路径**之前**，不能只写在文件里（Astra 审查补充）。

**与参考项目不同处的风险：** kimi-code 把子代理截断记为失败（它的主代理截断却记为完成），附上末尾最多 32KB 的正文和续写提示，用意是让主代理不会忽略半截报告。dsh 附一句"没写完就用完了篇幅"，输出取最后一段非空正文。claude-code、opencode 大概率丢掉正文（待核实）。本项没有照搬 kimi-code，一是和 E2 保持一致，同一种截断在主、子代理里不出现两套结果；二是主代理能否注意到"不完整"，主要看它读到的文字，所以把说明放在正文第一行，而不是只靠 `reason` 字段。剩下的风险是主代理仍可能把半截报告当成完整的；实施后如果出现这种情况，改为按 kimi-code 记为失败。

#### E5：Anthropic 的 `model_context_window_exceeded`（2026-12-03 历史方案，已取代）

> 本节保留当时的讨论。2026-12-04 开发前确认已改为区分输入拒绝和生成中填满窗口，现行决定见 [improve-2 / 00 §3.9](improve-2/00-discussion.md)。

**做法：** 不再映射成 `length`，统一按上下文溢出处理（pi 的做法）。

| 项 | 结论 |
|---|---|
| 在哪改 | Anthropic 适配层（`packages/ohbaby-llm/src/providers/anthropic.ts:61-63`）遇到这个停止原因时，抛出上下文溢出错误，让 `isContextOverflowError` 能识别。审查补充：`isContextOverflowError`（`packages/ohbaby-llm/src/client/errors.ts:58-78`）匹配的是带空格的 "context window"，原样的 `model_context_window_exceeded` 带下划线，匹配不上。错误文字要包含 "context window"，或者给它加一条匹配规则。已写出部分内容后抛出的溢出错误也会被重新抛出（`streaming.ts:863`），能走到 `forceRecoveryStep` |
| 用量不能丢（Astra 审查补充） | Anthropic 适配层在同一帧里先解析停止原因（`native.update()`），后合并这一帧的用量（`packages/ohbaby-llm/src/providers/anthropic.ts:909` 附近）。如果在解析停止原因时就抛错，这次请求的用量会漏记；强制压缩重试成功后，Goal 预算和用量统计只算到第二次请求。所以要先把这一帧的用量记完、上报，再抛出溢出错误 |
| 之后怎么走 | lifecycle 现成的溢出处理接手：强制压缩，重试这一步，只重试一次（`core/lifecycle/lifecycle.ts` 的 `forceRecoveryStep`）。压缩后仍装不下，run 以 `context_overflow` 结束。不新写分支 |
| 已写出的半截内容 | 按现有溢出处理的方式标为出错，重试时不回放给模型 |
| 其他 provider（Astra 审查补充，改动了原决定） | 原决定是"其他 provider 不动"。Astra 指出，有的兼容 Chat 接口（例如 Z.AI）会在 `finish_reason` 里明确返回 `model_context_window_exceeded`，而 ohbaby 的 Chat 映射遇到不认识的原因直接忽略（`packages/ohbaby-llm/src/providers/openai-compatible.ts:34-52`，已核实）。改为：Chat 协议收到这个**明确的**停止原因时，同样按上下文溢出处理。只认明确信号；`length` 本身仍区分不出两种情况，pi 那条"输出没到上限却报 length 就当溢出"的猜测规则照旧不做 |

**为什么少见：** 每一步开始前，如果"当前上下文 + 本步最大输出"装不下，就会先压缩（`core/context/context-manager.ts` 的 `capacityPressure`），正常情况下已经给输出留了空间。这个停止原因出现，基本说明 token 估算偏小。

**与参考项目不同处的取舍：** ZCode 分情况处理：回复为空时按溢出处理，已有内容时按输出上限续写，好处是不浪费已生成的内容；claude-code 按输出上限处理。本项没有跟随，原因有三：按输出上限处理会走 E1、E2，提示"输出太长、请拆小"，和"上下文满了"的真实原因对不上；上下文已满，下一步准备上下文时同样会触发压缩，结果殊途同归；这种情况少见，浪费一次生成可以接受。

#### E6：不调高输出上限再重试（2026-12-03）

**做法：** 截断时不在运行中调高 max output tokens 重试，也不自动续写（C5）。

**理由：**

- 输出上限是用户可以配置的值（默认 32,768，也可能被配得更低）。运行中偷偷调高，等于绕过了用户的显式配置和预算，这一条本身就足以支持不调高（Astra 审查补充）。
- claude-code 默认上限只有 8k，调到 64k 空间扩大 8 倍，收益明显。ohbaby 默认已经是 32k，再往上调空间有限。
- E1 让模型拆小了重发，治的是"一次写太多"；调高上限是让它一次写更多，方向相反，下一次很可能更长、再次撞上。
- 调高后重试要把整段输出重新生成一遍，token 和等待时间翻倍，且没有保证。

确实需要超长单次输出、又不便拆分时（例如一个很长的单文件），模型可以先写骨架再用 `edit` 分段补；用户也可以把该模型的输出上限配大。这比运行时偷偷调高更透明。

#### 其他约定（第二轮修订）

| 项 | 结论 |
|---|---|
| 怎么观察效果 | E1、E4 都写了"实施后发现问题再改"，要有办法看。先用消息记录：按 `runId` 比对被截断的消息和之后的工具调用，就能看出重发是否成功。`run_ledger` 没有终止原因列，`inputs_close_reason` 可能提前写成 `completed`（`runtime/prompt-scheduler/current-run-inputs.ts:714`），不能代替终止原因。只有需要在重启后查询准确的终止原因时，才给 `run_ledger` 加列，本轮不加 |
| 内容过滤不变 | `filter` 现在和 `length` 走同一条失败分支（`core/lifecycle/lifecycle.ts:1068-1118`）。本轮只改 `length`，`filter` 仍判失败，测试里留一条回归，防止实施时顺手一起改了 |
| 步数和预算 | 每次截断占一步，并按实际 token 计入用量和 Goal 预算；同一 run 里的重发不另占 Goal 轮数 |

## 4. 问题三（improve-3）：run 内保持专注，清理没接线的钩子

### 4.1 现有的 system reminder

先更正一个说法：ohbaby **已经有** todo 提醒。之前对比时只搜了 `core/`，漏看了 `services/reminder/`。现有提醒一共六类，外加最后一步的收尾提示：

| 提醒 | 谁能看到 | 什么时候发 | 是否持久化 |
|---|---|---|---|
| instructions | 主、子代理 | 指令文件变化时；文件消失时发一次"已清除" | 是 |
| environment | 主、子代理 | 工作目录、平台、日期、git 等变化，或有效历史里找不到时 | 是 |
| mode | 主代理 | plan/auto 模式切换时 | 是 |
| mcp-catalog | 主、子代理 | MCP 工具名集合变化时 | 是 |
| todo | 主、子代理 | 有未完成项，且距上次写 todo、距上次提醒都已有 10 条助手消息；压缩后列表看不到了就立即补发 | 是 |
| skill-usage | 主、子代理 | 压缩后，已用技能的正文丢了 | 是 |
| 最后一步收尾 | 主、子代理 | 只在最后一步 | 否，只放进这次请求 |

这些规则来自 [system reminder 议题](../2026-10-18-system-reminder/00-discussion.md)，其中跟本议题有关的几条决定：

- Goal 不做成第七个 provider，仍走 goals 自己的续跑正文。
- todo 的 10/10 直接数模型能看到的助手消息，不另建 step 记录。
- 当前不做通用 hooks。

### 4.2 还缺什么

> 讨论前的记录，保留作背景。现行结论以 §4.4 和各轮文档为准。

- **run 中途没有任何东西重新提起原始目标。** Goal 的目标原文只在每个续跑 run 开头注入一次（`goals/injection.ts:57-76`，由 `goals/service.ts:235` 调用），一个 run 最多 1000 步，中间不会再提。普通 run 里，用户最初的请求也不会被重新提起。
- **没有"很久没跟用户说话"的提醒。** 代码里找不到统计"多少步没有输出可见正文"的计数器。
- `initiatingUserMessageId` 只传给了系统提示词的构建（`context-manager.ts:657`），有没有真正用上，待核实。

**参考项目：**

| 项目 | 机制 | 触发条件 | 是否持久化 |
|---|---|---|---|
| ZCode | todo 提醒 | 10/10，和 ohbaby 一样 | 是 |
| ZCode | 沉默提醒 | 主代理连续 5 次回复没有可见正文（提问、退出 plan 模式算沟通过）；一段沉默期最多提醒 3 次；用户发新消息清零 | 是 |
| ZCode | token 余量 | 固定 1500 万预算，每批工具后注入剩余量 | 是 |
| kimi-code | todo 提醒 | 10/10，只对主代理，并说明完成了几项、哪项还在进行中 | 是 |
| kimi-code | 通知用户提醒 | 连续 8 轮工具调用没有发进度通知；功能开关控制 | 是 |
| claude-code | todo 提醒 | 10/10 | 是 |
| claude-code | 其他 | token 用量、美元预算、输出 token 用量、计划核对提醒 | 是 |
| codex | token 预算 | 剩余量跨过配置的阈值时 | 待核实 |
| dsh、pi | 没有 | pi 只在 plan 模式的示例扩展里，每次用户发消息前注入"剩余步骤" | — |

ohbaby 的 todo 提醒已经和 claude-code、ZCode、kimi-code 对齐，所以 improve-3 的缺口比最初估计的窄。真正的候选只有两个：沉默提醒，以及长 run 中途重新提起目标。

**improve-3 要讨论的问题：**

1. 有没有真实会话能证明模型在长 run 里跑偏了？没有证据就加机制，有过度设计的风险。
2. 新机制做成第七个 reminder provider，还是修订 system reminder 议题"Goal 不做 provider"的决定？
3. 沉默提醒对主代理有用，对子代理是否需要？
4. 中途重新提起目标会增加 token 开销，也会影响缓存。频率怎么定？

### 4.3 没接线的钩子

| 钩子或字段 | 现状 | 来历 |
|---|---|---|
| `LifecycleConfig.beforeToolCall` / `afterToolCall` / `shouldStopAfterTurn`（`core/lifecycle/types.ts:135-143`） | 生产代码唯一的调用方 `runtime/run-manager/worker.ts:257` 没传 config，只有测试在用。钩子返回的 `note` 也被忽略 | 2026-05-25 的 lifecycle improve-1（PA-L5），提交 `db22ebd1`、`195d6359` |
| `doomLoop` / `allowDoomLoop` | 只有 schema，见 §2.2。实现还是删除暂不定（C3） | 第一次提交起就存在 |
| `AgentRunResult.steps` | 永远是 0 | 待查 |
| `LifecycleDeps.generateToolCallId` | 生产代码不设置，用默认值 | 测试注入用，可以保留 |

`onStepUsage`、`resolveTools`、`displayReasoning` 都接上了，不在清理范围内。

**初步判断：** 三个钩子是早期为"可扩展"预留的，system reminder 议题后来又明确了"当前不做通用 hooks"。按 YAGNI 应该删掉。但如果 improve-1 的重复检测选择挂在 `beforeToolCall` / `afterToolCall` 上，这两个钩子就有了真正的用户。所以 improve-1 先定接入点，improve-3 再决定删哪些。`doomLoop` 配置在 improve-1 里一起处理。

**后续结论：** improve-1 已决定把重复调用提醒做成 reminder provider，不挂钩子，并在 improve-1 里一并删除三个钩子、`doomLoop` / `allowDoomLoop` 和 `AgentRunResult` 的死字段（见 [improve-1 讨论记录](improve-1/00-discussion.md)）。本节只留作来历记录，improve-3 不再包含钩子清理。

### 4.4 improve-3 讨论结论（2026-12-03 起，逐项更新）

下面是 improve-3 正式讨论后确认的结论，取代 improve-2 讨论期间写下的"只补回起始消息"初步建议。参考依据见 Neon、Astra 两轮审查和 code-cli 下各项目的对照。

#### 第 1 项：定位、落点和文档归属（已确认）

| 细节 | 结论 |
|---|---|
| 问题 | run 内部没有让模型记住用户要求的机制。压缩时，本 run 的起始用户消息可能落在最近 20K 之外被切掉；切点落在一个 run 中间时，也会丢掉部分信息 |
| 做法 | 采用"用户消息轨迹"（用户原先的方案二）：压缩时，在摘要和最近原文之外，再保留一份已压缩部分的用户原话，从新到旧取，按时间顺序展示，带日期，上限 20K |
| agent loop | 不加新步骤，不加定时回顾，不加记忆工具 |
| 本 run 起始要求 | 轨迹和最近原文里都没有它时补上一条；已经有了就不重复 |
| 用户纠正 | 不单独留保底额度。程序无法判断哪条消息算纠正，纠正和其他用户原话一样按从新到旧取 |
| steer | 用户的插话算用户原话，进入轨迹；但它不参与 turn 的划分 |
| 续接说明 | 不走 system reminder 机制，和轨迹放在一起，并与压缩摘要配合（具体写法在第 4 项讨论） |
| 文档归属 | 问题、结论和验收记在本议题 improve-3；文档注明这一轮是为 agent loop 的专注问题而做，实际改动落在 context 模块。context 模块另建模块级 improve 文档，与本议题双向链接 |
| 设计原则 | 不做过度设计 |

#### 后续（2026-12-03 至 12-04）

- improve-3 的完整方案已写成 [improve-3 的 00 至 04](improve-3/00-discussion.md)，并按 Neon、Astra 审查修订，以那边为准。修订后不设单条上限，只看 20K 总量。
- Goal 目标不进轨迹，原先登记的 improve-4 已取消。压缩后由 Goal 模块重新放回目标、Goal 完成前独立核查，按这个顺序放在 [Goal 模式优化](../2026-12-03-goal-mode-optimization/README.md) 议题，不在本批次。
- improve-3 做的是 context 模块的事，和 agent loop 本身关系不大。
- edit 前必须先读，已另开议题登记（[edit-read-before-edit](../2026-12-03-edit-read-before-edit/README.md)）。

## 5. 轮次顺序与依赖

```
improve-1  命名纠正 + 重复调用检测
   │        决定：检测挂在哪、doomLoop 配置去留
   ▼
improve-2  输出截断
   │        和 improve-1 都改 lifecycle 的 step 收尾分支，先后做可以避免冲突
   ▼
improve-3  压缩时保留用户消息轨迹（context 模块）
```

improve-1 先做命名，后面两轮写文档和代码时就能直接用新名字，不用再解释"这里的 turn 其实是 step"。

## 6. 待核实

> 讨论前的记录，保留作背景。现行结论以 §4.4 和各轮文档为准。

- Goal 的 `turnsUsed` 是否只统计经 Goal 准入的 run（目前根据调用点推断）。
- ZCode、claude-code 遇到截断的工具调用 JSON 时具体怎么处理。
- opencode 的 doom loop 检测窗口能否跨 step。
- `initiatingUserMessageId` 在系统提示词里是否真的被使用。
- ZCode 主循环之外是否有地方读取 `maxTurns`。

## 7. 前三轮验收后发现的四个问题（improve-4，2026-12-04）

| 编号 | 用户会遇到什么 | 何时出现 | 第四轮建议 |
|---|---|---|---|
| P1 | 长文件分四段读完，压缩几次后，模型又从头读了一遍 | 旧问题。10 月已有成功读取被摘要说成“没读过”的实测。第三轮保住了用户要求，已读进度仍可能丢 | 后续另行调研：何时值得重读、工作记录要多细、是否以后增加本会话按需回查。四段读取只是一个用例 |
| P2 | 同一长任务既报 99.44% 缓存命中，又报 82.04%，很难看出哪里值得优化 | 两个数分别对应稳定续步和全程。压缩后首步命中下降早已有记录，全程缺少同负载的旧版对照 | 已确认只观察。全程 86.73% 也可接受，无需设 95% 门槛。样本实测值和估算分列 |
| P3 | 用户只要一个标记，模型答对了，却把内部的“我选第三项”也写了出来 | 第一轮新增提醒明确要求模型报出选择；实测出现对应措辞 | 已确认学习 DSH。保留计数和三个阈值，第 3、5 次只让模型检查结果、选择下一步 |
| P4 | 普通输出截断已用真实端点验证，仍缺供应商拒收超长输入、生成中明确报满窗的两条产品实测 | 输入拒收恢复原来就有；生成中满窗保留半篇是第二轮新增。这两种情况都有受控测试 | 已确认暂缓专项实测；保留已有兜底及受控测试，本轮无额外验收要求 |

[现象与历史证据](improve-4/01-problem-analysis-and-current-state.md) · [逐项源码对照](improve-4/03-reference-projects.md) · [方案建议](improve-4/02-optimization-plan-and-change-scope.md) · [验收办法](improve-4/04-test-and-acceptance.md)
