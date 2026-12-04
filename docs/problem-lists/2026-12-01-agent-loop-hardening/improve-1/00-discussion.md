# 讨论记录与已确认要点

> 2026-12-01 与用户逐项讨论确定，第 3 节各项均已确认。调研素材见 [问题总览与同类项目对比](../overview-problems-and-references.md)，正式方案见 01 至 04。

## 1. 背景

对照 deepseek-harness（dsh）、kimi-code、ZCode、pi 的 agent loop 后，用户确认 ohbaby 的循环主干和同类项目一致，但有几处短板。本轮（improve-1）处理其中两件，并顺带清理几处没人用的配置和接口：

1. 代码里有一批名字带 Turn，实际却是按 step 算的，和[轮次投影议题](../../2026-11-06-turn-projection/improve-1/00-discussion.md)定下的术语表对不上。
2. 模型反复用同样的参数调用同一个工具时，没有任何机制提醒它。`doomLoop` / `allowDoomLoop` 配置从第一次提交起就没有消费者。

开轮前已经定下的方向（总览 §0 的 C1 至 C3）是本轮的起点：

- C1：命名只改和术语表对不上的名字，不借机做额外重构。
- C2：重复调用的提醒单独发一条消息，不写进工具结果正文。
- C3：`doomLoop` / `allowDoomLoop` 是接上还是删掉，在本轮讨论中决定（结论见 §3.6）。

实施分两个 Stage，都在本轮内：Stage 1 只改名，单独提交；Stage 2 做重复调用检测和 §3.6 的清理。

## 2. 术语

沿用轮次投影议题的定义：

| 词 | 意思 |
|---|---|
| run | 一次执行，`run_ledger` 里的一条记录 |
| turn | `Lifecycle.run` 从 `turn:start` 到 `turn:end` 的过程。一个 run 只有一个 turn |
| step | turn 里的一次模型请求，对应一条助手消息 |
| call | step 里的一次工具调用，用 `callId` 标识 |
| Goal turn | 经 Goal 准入的 run。`turnsUsed` 只在 Goal 准入一个 run 时加 1，用户插话不计数 |

## 3. 已确认

### 3.1 命名纠正的范围（2026-12-01）

**要改的**名字都只在 `ohbaby-agent` 包内使用，SDK、CLI、Web 都没有引用：

| 现在的名字 | 改成 | 位置 |
|---|---|---|
| `prepareTurn` | `prepareStep` | `core/context/context-manager.ts`、`core/context/types.ts` |
| `prepareTurnUnlocked` | `prepareStepUnlocked` | `core/context/context-manager.ts` |
| `prepareTurnWithProgress` | `prepareStepWithProgress` | `core/lifecycle/lifecycle.ts` |
| `PreparedTurn` | `PreparedStep` | `core/context/types.ts` |
| `PrepareTurnInput` | `PrepareStepInput` | `core/context/types.ts` |
| `TurnContext` | `StepContext` | `core/lifecycle/types.ts`，并从 `core/lifecycle/index.ts` 导出 |
| `createTurnContext` | `createStepContext` | `core/lifecycle/lifecycle.ts` |
| `ContextEvent.TurnPrepared`（总线事件 `context.turn-prepared`） | `ContextEvent.StepPrepared`（`context.step-prepared`） | `core/context/events.ts`、`bus/event-catalog.ts`。界面不可见、不持久化，只有测试订阅 |

提示词 `core/system-prompt/prompts/primary/base.md:64` 中的 "need two more turns recovering from a missed result" 改为 "two more round-trips"，并重新生成 `templates.generated.ts`。改动后升级的第一次请求会有一次缓存未命中，可以接受。

**不改的：**

| 项 | 结论与理由 |
|---|---|
| Goal 里的 turn（`turnsUsed`、`turnBudget`、`GoalTurnTicket`、`runGoalTurn` 等） | 不改名。一个 run 只有一个 turn，“Goal 的第 N 个 turn”就是“Goal 准入的第 N 个 run 里的那个 turn”，说法本身没错。改名要动持久化的 `goal_record` JSON、SDK 的 `UiGoal`、Web 和 TUI，以及 8 个内部标识符，收益只是换一个词。只在术语表补充 Goal turn 的含义（见第 2 节） |
| `createTurnEndEvent` | 名字正确，因为它只发一次 `turn:end`。参数类型随之改为 `StepContext` |
| `LifecycleConfig.shouldStopAfterTurn` | 不改名，直接删除，见 §3.6 |
| `AgentRunResult.steps`、`toolCalls` | 不属于命名问题。前者永远是 0，后者永远是空数组，没有读取方，作为死字段删除，见 §3.6 |
| 历史议题文档 | `docs/` 下约 100 份文档提到 `prepareTurn`，多是以前议题的记录，描述的是当时的代码，保持原样。只同步现行权威文档：`docs/core/lifecycle/`、`docs/core/context/`、`docs/bus/event-catalog.md` |

### 3.2 重复调用的计数规则（2026-12-01）

规则保持简单，和 dsh、kimi-code、ZCode 的口径一致。

**调用指纹**：工具名加上规范化后的参数。规范化就是把参数对象的键深层排序后再序列化。参数解析失败的调用不会让客户端抛错：LLM 客户端把无法解析的参数转成 `input: {}`，同时带上 `parseError` 和 `rawArgumentsExcerpt`（`packages/ohbaby-llm/src/providers/tool-arguments.ts:12-25`、`packages/ohbaby-llm/src/client/streaming.ts:261-271`），scheduler 把它变成 `ValidationError` 工具结果（`core/tool-scheduler/scheduler.ts:2090-2094`），照样落库成工具部分。这种调用的指纹不可靠，不参与计数并断开连续段（02 给出判定依据；2026-12-04 按 Astra 审查更正）。指纹相同就算同一个调用，不做模糊匹配。现有 `normalizeToolCalls`（`core/lifecycle/lifecycle.ts:256`）生成 `rawArguments` 时不排序键，不能直接拿来比较，要新写一个规范化函数。

**计数**：只记两个值，上一个调用的指纹和它连续出现的次数。新调用的指纹相同，次数加 1；不同，就换成新指纹，次数从 1 算起。

| 规则 | 结论 |
|---|---|
| 连续还是窗口 | 只数紧挨着的重复，可以跨 step 累加。中间插进一个不同的调用就断开。A、B、A、B 交替不算重复 |
| 同一批的多个调用 | 按模型给出的顺序逐个数。同一批里出现不同的调用，同样会断开 |
| 什么时候判断 | 每个 step 的工具执行完、下一次模型请求之前，看这个 step 最后一个调用的连续次数 |
| 是否看结果 | 不看。工具返回什么、调用成功还是失败、step 里有没有正文，都不影响计数 |
| 被拒绝或出错的调用 | 照样计数。在 ohbaby 里，权限拒绝和执行出错走的是正常的工具结果路径 |
| 豁免工具 | 不设豁免，也不留 `exclude` 配置。`task` 的 `output` 加 `block=true` 是最像“合法重复”的情况，但它的工具描述已经写明“完成后自动通知，不要轮询”，重复提醒只是在强化这条要求 |

### 3.3 提醒的三档与文案（2026-12-01）

重复到第 3、5、8 次时各提醒一次，逐档加码。文案的意图沿用 kimi-code。

| 档位 | 次数 | 要模型做什么 |
|---|---|---|
| 第一档 | 3 | 再调用之前，先用一句话说清楚下一次调用能带来什么新信息；说不出来，就用已有的结果换一种做法 |
| 第二档 | 5 | 三选一，并先说明选了哪条：做一个最便宜、能证伪当前思路的检查；向用户要具体的信息或决定；根据已有证据给出最好的答案，并列出还不确定的地方 |
| 第三档 | 8 | 不再调用工具，直接写最终回复，说明卡在哪里、试过哪些做法和各自的结论，以及需要用户提供什么 |

文案草稿（英文，实施时可以微调措辞，但不改各档的意图）：

- 第一档：You have called `{tool}` with the same arguments {n} times in a row. Before calling it again, state in one sentence what new information you expect the next call to give you. If it would not tell you anything the previous result did not, use the result you already have and take a different next step.
- 第二档：You have called `{tool}` with the same arguments {n} times in a row, and it is not making progress. Pick exactly one of the following and say which before acting: (1) Run the cheapest check that could prove your current approach wrong. (2) Ask the user for the specific information or decision you need. (3) Finish with your best answer from the evidence you already have, and list what is still uncertain.
- 第三档：You have called `{tool}` with the same arguments {n} times in a row. Stop calling tools and write your final response now. Cover what is blocking you, each approach you tried and what it showed, and what you need from the user to continue.

其他规则：

- 提醒里只写工具名和次数，不附参数，因为参数在历史里模型看得到（ZCode 的做法）。
- 一个 step 里同时越过几档时，只发最高的那一档。在一段连续重复里，每一档最多发一次；重复断开之后再出现，就重新开始计。
- 第 8 次之后不再提醒，也不强制停止。只提醒、不拦截，因为拦截会误伤正常的重复（dsh 和 ZCode 的理由）。
- 子代理同样适用。子代理在第二档里选择“问用户”时，问题写进它的最终回复，交给主代理处理。

### 3.4 计数什么时候清零（2026-12-01）

只在本 run 内计数，有人插话就清零。也就是说，只有两种情况会清零：开了新 run，或者有人说了话。

| 情况 | 清零 | 理由 |
|---|---|---|
| 新的 run（用户发新消息、Goal 续跑、子代理结果唤醒主代理） | 是 | 每个 run 从头算。一个 run 只有一个 turn，相当于 kimi-code 的按 turn 清零 |
| run 中途用户插话（steer） | 是 | 用户可能就是要它再试一次，这时再提醒属于误伤。dsh、ZCode 的做法 |
| 子代理收到父代理的消息（`agent send`） | 是 | 对子代理来说，父代理相当于用户 |
| run 中途送达的后台任务结果、子代理状态 | 否 | 这些是系统送来的信息，不是新的指示 |
| system reminder，包括重复提醒本身 | 否 | 否则提醒一发，计数就归零了 |
| 上下文压缩 | 否 | 三家参考项目都不因压缩清零 |

Goal 每次续跑都是新 run，计数会清零。跨 run 的反复由 Goal 自己的预算和“连续 3 轮同一原因判 blocked”兜底，重复提醒不管这一层。

### 3.5 提醒的送达通道（2026-12-01）

做成第七个 reminder provider，类型名暂定 `repeat-tool`，主代理和子代理都适用（`audience: "both"`），去重方式用 `event`。

| 要求 | 为什么 reminder provider 能满足 |
|---|---|
| 单独一条消息（C2） | provider 产出的是一条独立的 user 消息，用 `<system-reminder>` 包裹，排在整批工具结果之后，不写进 tool_result 正文 |
| 送达时机像插话（C2） | 每个 step 准备请求时收集一次，在工具结果之后、下一次模型请求之前送到 |
| 能算连续次数 | provider 能读到 `fullHistory`，包括本 run 前几个 step 的工具调用和被压缩掉的部分。todo provider 已经这样扫描历史 |
| 历史和缓存 | 持久化并且带锚点。之后的 step 和之后的 run 里，它在历史中的位置不变，缓存前缀稳定，模型后来看到的历史和当时收到的一致 |
| 界面 | 不显示，和其他 reminder 一样 |

没有选的两条路：

- runtime input：要新增一种来源类型，牵涉数据库 CHECK 约束迁移、SDK 的 `runtimeInputKind`、Web 和 TUI 的过滤、搜索和导出，约十几处，而且默认会在界面上显示。
- `tailDirectives`：不持久化，提醒只出现在当次请求里。模型看到的内容和存下来的历史对不上，之后的 step 和 run 里都找不回来。

provider 每个 step 的逻辑：

1. 从最新的历史往回翻本 run 的工具调用，数出最后一个调用的指纹连续出现了几次。翻到本 run 开头，或者翻到模型第一次收到用户插话、父代理消息的那一步时停下。分界以插话送达模型的那一步为准，不以插话写入的时间为准（细节见 02）。
2. 本 step 的 `protectedInputs` 里有待送达的插话或父代理消息时，说明有人刚说了话，不发提醒。
3. 次数达到 3、5、8 中的某一档时，按达到的最高档生成提醒。
4. 去重 key 由 run、这段重复的起点、档位组成。`event` 类型发过一次就不再发，实现“每段重复每档最多一次”。

顺带要改的两处：

- `ReminderContext`（`services/reminder/index.ts`）加 `runId` 字段。现在 provider 不知道当前是哪个 run，如果靠历史推断，新 run 第一步会把上一个 run 末尾的重复算进来。`context-manager` 构造 reminder 消息时已经有 `runId`，传进来即可。
- [system reminder 议题](../../2026-10-18-system-reminder/README.md)记录的是“六类提醒”。那是已验收的历史议题，正文不改，只在它的 README 里加一条指向本议题的后续说明；现行文档 `docs/core/context/` 里描述 reminder 收集的地方同步补上新类型。该议题的其他决定都不冲突：提醒不写进 tool_result 照常遵守；“Goal 不做 provider”说的是 Goal；“不做通用 hooks”不受影响。

### 3.6 清理没人用的配置和接口（2026-12-01）

| 项 | 结论 | 理由与影响 |
|---|---|---|
| `doomLoop`（`permission.doomLoop`）、`allowDoomLoop` | 直接删除：schema、类型、校验测试、`docs/config/agents/` 和 `docs/agents/` 里的描述，都不保留兼容 | 原设计是“检测到死循环就警告并中止”，或走权限询问，和本轮“只提醒、不拦截”的方案对不上，接上没有意义。删除后，手写的 `agents/settings.json` 如含这两个键会被严格校验拒绝。公开包 `ohbaby-agent` 也导出了配置 schema 和 TypeScript 类型，直接使用这两个键的调用方需同步删除。 |
| `LifecycleConfig` 的 `beforeToolCall`、`afterToolCall`、`shouldStopAfterTurn` | 删除。`LifecycleConfig` 删空后一并删掉，`Lifecycle.run()` 不再接收第二个参数。原计划放在 improve-3，现在提前到本轮 | 生产代码里唯一的调用方 `runtime/run-manager/worker.ts:257` 不传这些钩子，重复检测也选了 reminder provider，没用到它们。提前删除，`shouldStopAfterTurn` 就不用先改名再删 |
| `AgentRunResult.steps`、`toolCalls` | 删除。删完后 `AgentToolCallSummary` 如果没人用，一并删除 | 两个都是可选字段，`core/agents/runner.ts:307-308` 把它们写死成 `0` 和 `[]`，没有任何读取方 |

删钩子要改的测试：

| 测试 | 现在的用法 | 改法 |
|---|---|---|
| `tests/unit/core/lifecycle/lifecycle.unit.test.ts`（4 处） | 用 `shouldStopAfterTurn` 在某一步后停下 | 让假模型在工具调用之后返回纯文本，run 自然结束 |
| `tests/integration/core/lifecycle/openai-responses.integration.test.ts` | 测试桩记录 `beforeToolCall` 和 `afterToolCall` | 删除两种钩子桩及其断言。用已有的工具执行和协议回放断言验证实际行为，包括同一批里只有合法调用被执行，两个结果都按原调用 ID 回放 |
| `tests/smoke/reasoning-native-harness.ts` 及其说明 `reasoning-native-e2e.md` | 工具结果回来后马上停 | harness 断言第一次运行成功且 `finishReason` 为 `tool_calls`，说明文档还固定了每个 profile 4 次付费请求。换写法后要保住这两点的用意，具体见 02 Stage 2a |

## 4. 本轮范围与文档约定

| 项 | 结论 |
|---|---|
| 本轮范围 | §3.1 命名纠正（Stage 1）；§3.2 至 §3.5 重复调用提醒和 §3.6 清理（Stage 2） |
| 不在本轮 | 输出截断（improve-2）；run 内的专注机制（improve-3 候选，钩子清理已挪到本轮） |
| 关键改动清单 | 不写，02 只写到文件一级 |
| 03 参考项目 | 写，记录 dsh、kimi-code、ZCode、opencode 的做法与本轮取舍 |

## 5. 以后再做

| 项 | 触发条件 | 做法备忘 |
|---|---|---|
| 重复到一定次数后强制收尾 | 出现真实会话，证明模型收到第三档提醒后仍在重复同一个调用 | 复用最大步数的收尾逻辑：在 `isFinalStep`（`core/lifecycle/lifecycle.ts:628`）上加一个条件，下一步关掉工具，让模型总结后结束 run，并加一种终止原因。需要一并考虑 Goal 续跑时怎么处理 |
