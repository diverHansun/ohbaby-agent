# 现状与问题分析

> 基线：main 分支 `370e5160`，分析日期 2026-12-01。除特别说明外，路径都相对于 `packages/ohbaby-agent/src/`，测试路径相对于仓库根目录。行号是分析时的快照，定位以符号为准。
>
> 本文只描述现状和问题，方案见 [02](02-optimization-plan-and-change-scope.md)。已确认的决定见 [00](00-discussion.md)。

## 1. 问题陈述

| # | 用户视角 | 技术视角 |
|---|---|---|
| P1 | 读代码时，“turn”有时指整个回合，有时指一次模型请求，容易看错 | 术语表规定一个 run 只有一个 turn，但 context 和 lifecycle 里有一批按 step 计数的符号带着 Turn，系统提示词里也有一处把 step 叫作 turn |
| P2 | 模型卡在同一个调用上反复重试时，没有任何东西提醒它，只能等它自己醒悟，或者一直跑到 1000 步上限 | 循环里没有重复调用检测，也没有任何读取 `doomLoop` 配置的代码 |
| P3 | 配置文档写着“检测到死循环会警告并中止”，实际上什么都不会发生 | `doomLoop` / `allowDoomLoop` 只有 schema，`data-model.md` 描述的行为从未实现 |
| P4 | 维护者看到 `LifecycleConfig` 和 `AgentRunResult.steps`，会以为它们有用 | 三个生命周期钩子在生产代码里没有调用方；`steps`、`toolCalls` 写死成 `0` 和 `[]`，没有读取方 |

## 2. 循环结构（与本轮相关的部分）

```
Lifecycle.run()                      core/lifecycle/lifecycle.ts:461
  └─ runTurn() for (step …)          一个 turn，里面一步一步跑
       ├─ beforeStep()                取出待送达的插话等 runtime input（protectedInputs）
       ├─ prepareTurnWithProgress()   准备本步请求，其中 collectReminders 收集提醒
       ├─ 调用模型
       ├─ commitModelStep()           写入助手消息和工具部分
       ├─ executeToolCalls()          执行整批工具，结果写回工具部分
       └─ step + 1
```

一步结束后，下一步的 `prepareTurn` 会重新读取历史。此时上一步的工具调用和结果已经落库，reminder provider 能读到它们（`lifecycle.ts:1173`、`:1285`、`:2032-2061`）。

## 3. 命名（P1）

### 3.1 和术语表对不上的名字

术语见 [00 §2](00-discussion.md#2-术语)。下面这些名字按 step 计数或每个 step 调用一次，名字里却是 Turn：

| 名字 | 实际含义 | 定义位置 | 引用范围 |
|---|---|---|---|
| `prepareTurn` / `prepareTurnUnlocked` | 每个 step 准备一次请求 | `core/context/context-manager.ts:1881`、`:1708`；接口 `core/context/types.ts:277` | 源码 3 个文件；测试中大量使用，如 `tests/unit/core/lifecycle/lifecycle.unit.test.ts`、`tests/unit/core/context/manager.unit.test.ts`，以及 `tests/integration/core/`、`tests/smoke/` 下十余个文件 |
| `prepareTurnWithProgress` | 同上，带进度事件 | `core/lifecycle/lifecycle.ts:1923` | 只在 `lifecycle.ts` |
| `PreparedTurn` | 一个 step 准备好的请求 | `core/context/types.ts:241`，经 `core/context/index.ts:49` 导出 | context、lifecycle 源码和约 10 个测试文件 |
| `PrepareTurnInput` | 一个 step 的准备输入 | `core/context/types.ts:205`，经 `core/context/index.ts:50` 导出 | context、lifecycle 源码和 4 个测试文件 |
| `TurnContext` / `createTurnContext` | 带 `step`、本步 `finishReason` 和工具结果 | `core/lifecycle/types.ts:108`，经 `core/lifecycle/index.ts:12` 导出；`lifecycle.ts:1869` | 只在 lifecycle |
| `ContextEvent.TurnPrepared`（`context.turn-prepared`） | 每个 step 发一次 | `core/context/events.ts:93-94`；发布于 `context-manager.ts:1835`；目录 `bus/event-catalog.ts:279` | 界面不可见，不持久化；订阅者只有测试：`src/adapters/goal-context.integration.test.ts:80` 和 `tests/unit/core/context/manager.unit.test.ts` |

这些符号都没有从包根 `index.ts` 导出，SDK、CLI、server、Web 都没有引用。改名只影响 `ohbaby-agent` 包内部和测试。

提示词 `core/system-prompt/prompts/primary/base.md:64` 写的是 "need two more turns recovering from a missed result"，这里的 turns 指多来回几次模型请求，也就是 step。编译后的副本在 `core/system-prompt/prompts/templates.generated.ts`。

### 3.2 看起来不对、其实没错的名字

| 名字 | 为什么不算错 |
|---|---|
| Goal 的 `turnsUsed`、`turnBudget` 及 `GoalTurnTicket`、`runGoalTurn` 等 8 个标识符 | `turnsUsed` 唯一的自增点是 `goals/store.ts:282-292` 的 `incrementTurn`，只由 Goal 准入调用（`goals/service.ts:194-227`，入口在 `adapters/ui-inprocess.ts:1986`）。一个 Goal turn 就是一个经 Goal 准入的 run，这个 run 里正好有一个 turn。这些名字还写进了 `goal_record` 的 JSON、SDK 的 `UiGoal`（`packages/ohbaby-sdk/src/contract/snapshot.ts:80-87`），并显示在 Web 和 TUI 上 |
| `createTurnEndEvent`（`lifecycle.ts:1889`） | 它只发一次 `turn:end`，名字正确。只是参数用的是 step 级的 `TurnContext` |
| 快照的 `turn_id`、事件 `turn:start` / `turn:end`、SDK 的 `UiTurn` | 在 run 和 turn 一对一的前提下都正确 |

### 3.3 文档对照

| 文档 | 写法 | 差距 |
|---|---|---|
| `docs/core/context/architecture.md`、`data-model.md`、`dfd-interface.md`、`goals-duty.md` | 用 `prepareTurn`、`PreparedTurn` 描述每步准备 | 和代码一致，但同样沿用了错误的词 |
| `docs/core/lifecycle/architecture.md:19,42`、`dfd-interface.md:33` | `Context prepareTurn`、`PreparedTurn`；输入写着“可选 LifecycleConfig” | 同上；`LifecycleConfig` 删除后要同步 |
| `docs/core/system-prompt/dfd-interface.md` | 提到 `prepareTurn` | 同上 |
| `docs/bus/event-catalog.md` | 列出 `context.turn-prepared` | 事件改名后要同步 |
| 约 100 份历史议题文档 | 描述的是当时的代码 | 不同步（00 §3.1） |

## 4. 重复调用（P2）

### 4.1 现状：完全没有检测

- 循环里没有任何代码比较相邻的工具调用。`runTurn` 的 run 级局部状态（`lifecycle.ts:574-603`）里有 `allToolCalls`、`failedStepAttempts` 等，没有和重复相关的计数。
- `normalizeToolCalls`（`lifecycle.ts:251-266`）生成 `rawArguments` 时直接 `JSON.stringify(arguments)`，不排序键。如果直接拿它比较，`{a:1,b:2}` 和 `{b:2,a:1}` 会被当成两个不同的调用。参数解析失败的调用不会让客户端抛错，而是以 `input: {}` 加 `parseError` 继续，scheduler 返回 `ValidationError` 工具结果，照样落库成工具部分（`packages/ohbaby-llm/src/providers/tool-arguments.ts:12-25`、`core/tool-scheduler/scheduler.ts:2090-2094`）。所以工具部分里的 `state.input` 不一定是模型真正写的参数，坏参数的调用都会是 `{}`（2026-12-04 按 Astra 审查更正）。
- 被拒绝和出错的调用走的都是正常的工具结果路径：权限拒绝返回 `PermissionDeniedError` / `PermissionRejectedError`（`core/tool-scheduler/scheduler.ts:1145-1150`、`:1194-1226`），执行出错返回 `status: "error"`，循环照常继续（`lifecycle.ts:1341-1440`）。因此模型被拒后原样重试，也不会有任何反馈。
- 唯一的兜底是 `maxSteps`，默认 1000（`lifecycle.ts:64`）。到最后一步时关掉工具，用 `tailDirectives` 要求模型总结（`lifecycle.ts:628`、`:670-676`、`:232-243`）。

### 4.2 一个真实的风险场景

模型读一个文件，没找到想要的内容，换个说法又读同一个文件的同一段，如此反复。每次请求都会带上完整历史，token 成本随步数线性上涨，用户只能看着它转圈，直到手动中断或者跑满 1000 步。Goal 模式下没人盯着，这种情况更难发现。

### 4.3 可以用的现成通道

ohbaby 已经有三条把额外内容送给模型的通道：

| 通道 | 机制 | 持久化 | 界面 | 位置 |
|---|---|---|---|---|
| runtime input（插话走的路） | `CurrentRunInputStore.acceptSync` / `acceptRuntimeInput` 写入一条 user 消息，`beforeStep` 取出后放进请求尾部 | 是 | 插话显示为用户消息，其他类型显示为 system | `runtime/prompt-scheduler/current-run-inputs.ts:312-401`；类型 `core/message/types.ts:39-52` |
| reminder provider | 每个 step 的 `prepareTurn` 调用 `collectReminders`，产出带 `<system-reminder>` 的 user 消息，锚定在本步助手消息之前 | 是 | 不显示（`core/message/origin.ts:22-32`） | `services/reminder/index.ts`；收集与持久化 `core/context/context-manager.ts:1647-1750` |
| `tailDirectives` | 只追加到当次请求末尾 | 否 | 不显示 | `core/context/context-manager.ts:501-504`；唯一用户是最后一步的收尾提示 |

reminder provider 的几个关键事实：

- **六个 provider**：instructions、environment、mode、mcp-catalog、todo、skill-usage，顺序由 `REMINDER_ORDER` 决定（`services/reminder/index.ts:8-15`），在 `adapters/ui-runtime/composition.ts:1136-1150` 装配。主代理和子代理共用同一个 `ContextManager`，子代理按 `audience` 过滤。
- **能读到什么**：`ReminderContext`（`services/reminder/index.ts:18-34`）提供 `history`（本 scope 的有效历史）、`fullHistory`（保留被压缩部分）和 `protectedInputs`（本步待送达的插话等）。todo provider 已经在扫描历史里的工具部分（`services/reminder/todo.ts:99-113`）。
- **缺什么**：`ReminderContext` 里没有当前 `runId`。`context-manager` 构造 reminder 消息时其实有 `runId`（`context-manager.ts:1659`），只是没传给 provider。没有它，provider 分不清历史里最后几条工具调用属于本 run 还是上一个 run。
- **去重**：`snapshot` 类型和该类型最近一次的 key 相同就不发；`event` 类型只要 key 在完整历史里出现过就不发（`services/reminder/index.ts:77-145`）。目前只有 skill-usage 是 `event` 类型。

### 4.4 插话和父代理消息在历史里的样子

清零规则（00 §3.4）要求能在历史里认出“有人说了话”：

- 用户插话：`role: "user"`，`info.runtimeInput.kind === "user-steer"`（`core/message/types.ts:39-52`）。
- 父代理发给子代理的消息：`runtimeInput.kind === "subagent-message"`，经 `agents/subagents/execution-message-channel.ts:150-176` 写入。
- 后台任务结果、子代理状态等也是 runtime input，但 kind 不同，按 00 §3.4 不清零。
- 插话在被模型处理之前只出现在 `protectedInputs` 里，处理后才进入历史（`current-run-inputs.ts:568-586`）。
- 历史按 `created_at` 排序（`core/message/database-store.ts:167`），插话的 `created_at` 是它被接受的时间。如果插话在第 N 步开始之后、第 N 步的助手消息创建之前被接受，它在历史里会排在第 N 步助手消息前面，但模型要到第 N+1 步才看到它。所以“插话在哪一步送达”不能看消息位置，要看助手消息的 `info.modelRequests[].inputIds`：请求发出时会记下这次请求带了哪些输入（`current-run-inputs.ts:632-640`）。
- 运行中的 run 不会跨进程继续：进程重启时，没结束的 run 被标记为 interrupted（`runtime/run-ledger/database.ts:278-294`），之后的消息会开新 run。

## 5. 没人用的配置和接口（P3、P4）

### 5.1 `doomLoop` / `allowDoomLoop`

| 文档说 | 代码做 | 差距 |
|---|---|---|
| `docs/config/agents/data-model.md:128-133`：检测到 doom loop 时会警告并中止；`permission.doomLoop` 控制权限 | 只在 schema（`config/agents/types.ts:107`、`:123`）和类型（`agents/types.ts:22`、`:35`）里出现，另有一个校验测试（`config/agents/__tests__/validation.test.ts:23`、`:40`）。没有任何读取方，`doomLoop` 也不是 `PermissionType`（`permission/types.ts:2-7`） | 从第一次提交起就只有声明，没有实现 |

配置来源是 `agents/settings.json`，全局位置是 `~/.ohbaby/agents/settings.json`，项目级位置是 `.ohbaby/agents/settings.json`（`config/agents/loaders.ts:16-45`）。`AgentRegistry` 在生产环境中会读取它（`agents/registry.ts:23`、`adapters/ui-runtime/composition.ts:381-392`），但没有任何界面写这个文件。schema 使用 `.strict()`（`config/agents/types.ts:109`、`:128`），文件里出现未知键时，整个文件会校验失败（`config/agents/loaders.ts:47-55`）。`src/index.ts:48,50,78,92` 还从包根导出 `AgentConfigSchema`、`AgentsConfigSchema`、`ConfigAgentConfig` 和 `ConfigPermissionConfig`，包外调用方可直接使用这些键。

### 5.2 `LifecycleConfig` 的三个钩子

| 钩子 | 定义 | 调用点 | 生产调用方 | 测试使用 |
|---|---|---|---|---|
| `beforeToolCall` | `core/lifecycle/types.ts:137-139` | `lifecycle.ts:1317-1339`，返回的 `note` 被忽略 | 无 | `tests/integration/core/lifecycle/openai-responses.integration.test.ts`：测试桩，三处“没被调用”断言及混合有效、无效调用的正向断言（`:314,352,381,474`） |
| `afterToolCall` | `core/lifecycle/types.ts:140-142` | `lifecycle.ts:1374-1388`，返回的 `note` 被忽略 | 无 | 同一 Responses 测试文件的混合调用用例（`:475`） |
| `shouldStopAfterTurn` | `core/lifecycle/types.ts:136` | `lifecycle.ts:1442`，只在执行过工具的 step 后检查 | 无 | `tests/unit/core/lifecycle/lifecycle.unit.test.ts:2190,2601,3475,3588`；`tests/smoke/reasoning-native-harness.ts:1012`。harness 随后断言第一次运行成功且 `finishReason === "tool_calls"`（`:1030-1034`），被 `tests/integration/reasoning-native-harness.integration.test.ts` 和多个 `*.real.e2e` 文件使用；`tests/smoke/reasoning-native-e2e.md` 固定了每个 profile 4 次付费请求 |

生产代码里唯一调用 `Lifecycle.run` 的地方是 `runtime/run-manager/worker.ts:257`，它不传第二个参数，`config` 取默认值 `{}`（`lifecycle.ts:463`）。附属类型 `ToolCallContext`、`BeforeToolCallResult`、`AfterToolCallResult`（`core/lifecycle/types.ts:117-133`）只服务于这些钩子。

这些钩子来自 2026-05-25 的 lifecycle improve-1（提交 `db22ebd1`、`195d6359`）。后来 [system reminder 议题](../../2026-10-18-system-reminder/00-discussion.md)明确“当前不做通用 hooks”，它们就一直空着。

### 5.3 `AgentRunResult.steps` / `toolCalls`

`core/agents/types.ts:74-75` 声明了这两个可选字段，`core/agents/runner.ts:307-308` 写死成 `0` 和 `[]`。`subagent-host.ts` 使用 `AgentRunResult`，但不读这两个字段；agent、sdk、cli、server、web 里也找不到读取方。`AgentToolCallSummary`（`core/agents/types.ts:25`）只被 `toolCalls` 使用，经 `core/agents/index.ts:23` 导出，不在包根导出。

## 6. 测试现状

| 风险点 | 现有覆盖 | 缺口 |
|---|---|---|
| 重复调用检测 | 无 | 全部缺失 |
| reminder 收集、持久化、去重 | `services/reminder/reminder.unit.test.ts`、`todo.unit.test.ts`、`skill-usage.unit.test.ts` 等，以及 context-manager 的相关测试 | `event` 去重只有 skill-usage 一个用例来源；没有 provider 依赖 `runId` 的场景 |
| 改名 | 改名是机械替换，由类型检查保证 | 无需新增测试，现有测试同步改名即可。注意 `src/bus/event-catalog.contract.test.ts` 会拿 `docs/bus/event-catalog.md` 和代码对照，事件改名时两边要一起改 |
| 钩子 | 生命周期单元测试有 4 处用钩子提前结束，reasoning-native harness 另有 1 处；Responses 集成测试会观察工具钩子 | 删钩子后要换一种方式结束 run，见 00 §3.6 |

## 7. SWE 原则审视

| 发现 | 严重性 | 依据 | 回应 |
|---|---|---|---|
| Turn 和 step 混用 | 代码级，低垂果实 | 命名要准确反映含义；一个词只表示一个意思 | 02 Stage 1 |
| 没有重复调用检测 | 设计级 | 本质复杂度：模型会陷入循环，这是问题本身带来的，需要一个机制应对 | 02 Stage 2，复用现有 reminder 机制，不新建通道 |
| `doomLoop` 配置、三个钩子、两个死字段 | 代码级，低垂果实 | YAGNI：为想象中的需求预留的接口，没有用户，还误导读者 | 02 Stage 2 删除 |
| `ReminderContext` 缺 `runId` | 设计级 | 信息隐藏的边界划得过紧：调用方手里有、provider 需要，却没传 | 02 Stage 2 补上 |

需要注意的反面风险：不要为了重复检测引入新的状态存储、新的消息来源类型或新的配置项。现有 reminder 机制已经能满足持久化、去重、对界面隐藏和子代理隔离的需要，新增这些只会带来偶然复杂度。

## 8. 与既有文档的关系

| 文档 | 关系 |
|---|---|
| [轮次投影议题](../../2026-11-06-turn-projection/improve-1/00-discussion.md) §3 | 术语表的权威来源，本轮按它改名 |
| [system reminder 议题](../../2026-10-18-system-reminder/00-discussion.md) | 定下了“提醒不写进 tool_result”“当前不做通用 hooks”，本轮遵守。它记录的“六类提醒”会变成七类，处理方式见 00 §3.5 |
| [loop-time 议题](../../loop-time/02-计划与实施方案.md) | 定下了 `maxSteps` 和最后一步收尾，本轮不动 |
| `docs/core/context/`、`docs/core/lifecycle/`、`docs/bus/event-catalog.md`、`docs/core/system-prompt/dfd-interface.md` | 现行权威文档，随改名同步 |
| `docs/config/agents/data-model.md`、`docs/agents/data-model.md` | 描述了 `doomLoop`，随删除同步 |
