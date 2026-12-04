# 方案与改动面

> 本文是交给实施会话的执行契约，现状证据见 [01](01-problem-analysis-and-current-state.md)，已确认的决定见 [00](00-discussion.md)，验收标准见 [04](04-test-and-acceptance.md)。路径约定同 01：除特别说明外，都相对于 `packages/ohbaby-agent/src/`。
>
> 按 00 §4 的约定，本文只写到文件一级，不列关键改动清单。行号是规划时的快照，定位以符号为准。

## 1. 方案总览

本轮做三件事，都不改协议、不改数据库、不改界面：

1. **改名**：把按 step 计数却叫 Turn 的内部符号改成 Step，再修正提示词里的一处用词。
2. **清理**：删除 `doomLoop` 配置、`LifecycleConfig` 的三个钩子，以及 `AgentRunResult` 的两个死字段。
3. **重复调用提醒**：新增第七个 reminder provider `repeat-tool`。它每个 step 扫一遍本 run 的工具调用，同一个调用连续出现 3、5、8 次时，各发一条提醒。

```
step N 结束：工具结果已写入历史
        │
step N+1 准备请求：prepareStep()
        │
        └─ collectReminders(ReminderContext + runId)        ← 新增 runId
              ├─ instructions / environment / mode / …      （原有 6 个）
              └─ repeat-tool                                 ← 新增
                    1. protectedInputs 里有插话或父代理消息 → 不发
                    2. 从本 run 最新的工具调用往回数连续同指纹次数
                       （遇到插话、父代理消息或本 run 开头就停）
                    3. 次数达到 3 / 5 / 8 → 取最高一档
                    4. key = run + 这段重复的起点 + 档位，event 去重
        │
        └─ 提醒作为 <system-reminder> user 消息持久化，排在工具结果之后
```

## 2. 设计决策

| # | 决策 | 选择 | 理由 | 放弃的选项 | 代价 |
|---|---|---|---|---|---|
| D1 | 改名范围 | 只改 context 和 lifecycle 内部按 step 计数的符号，以及 `base.md:64` | 00 §3.1；这些符号不出包，改名只影响内部 | 连 Goal 的 turn 一起改 | 改动多、对外不可见，主要靠类型检查兜底 |
| D2 | Goal 的 turn | 不改 | 一个 Goal turn 就是一个经 Goal 准入的 run，说法没错；改它要动持久化 JSON 和 SDK | 改成 round（dsh 的叫法） | 术语表要额外解释一句 |
| D3 | 检测放在哪 | reminder provider | 00 §3.5：本来就是独立消息，会持久化，界面不显示，每步都收集，能读历史 | runtime input（要动约十几处，含数据库迁移）；`tailDirectives`（不持久化）；`LifecycleConfig` 钩子（生产没接线） | `ReminderContext` 要加 `runId` |
| D4 | 计数状态放在哪 | 不存状态，每次从历史现算 | 只有历史这一份状态，不会出现内存计数和历史对不上；step 重试、溢出后重新准备都不会重复计数；不用在 lifecycle 里新增局部变量 | 在 `runTurn` 里放 run 级计数器 | 每步扫一遍本 run 的历史，开销与本 run 的消息数成正比，和 todo provider 同一量级 |
| D5 | 同一个调用的判定 | 工具名加上键深层排序后的参数 | 00 §3.2 | 直接用 `rawArguments`（不排序键）；模糊匹配 | 新写一个十几行的规范化函数 |
| D6 | 动作 | 只提醒，3、5、8 三档，第 8 次之后不再提醒 | 00 §3.3 | 强制收尾（记入 00 §5，以后再做）；走权限问用户 | 模型无视第三档时，只能靠 `maxSteps` 兜底 |
| D7 | 清零 | 只在本 run 内计数；遇到用户插话或父代理消息就清零 | 00 §3.4 | 跨 run 计数；压缩时清零 | 无 |
| D8 | 去重 | `event` 类型，key 为 `<runId>:<起点工具部分的 id>:<档位>` | 每段重复每一档最多发一次；断开后重新开始的一段有新的起点，会重新发。用工具部分的 id（随机 UUID）而不是 `callId`，因为 `callId` 来自模型供应商，只保证在一步之内不重复 | `snapshot` 类型：它从有效历史里读最近一次的 key，提醒被压缩掉之后会重发；`event` 从保留压缩部分的完整历史里读 | 无 |
| D9 | `doomLoop` 配置 | 直接删除，不做兼容 | 00 §3.6：这两个键从未控制运行行为 | 保留键并忽略 | 配置文件与使用公开 schema、类型的调用方均需删除这两个键 |
| D10 | 三个钩子 | 删除，`Lifecycle.run()` 去掉第二个参数 | 00 §3.6：生产没有调用方，重复检测也没用它们 | 留到 improve-3 再删 | 生命周期单测、Responses 集成测试和 reasoning-native harness 要换写法 |

## 3. 分阶段实施

两个 Stage 都属于 improve-1，按顺序做。Stage 1 单独提交，Stage 2 建议拆成“清理”和“重复提醒”两个提交，方便回滚。

### Stage 1：改名

**目标**：代码和现行文档里，按 step 计数的符号不再叫 Turn。

| 现在 | 改成 |
|---|---|
| `prepareTurn` / `prepareTurnUnlocked` / `prepareTurnWithProgress` | `prepareStep` / `prepareStepUnlocked` / `prepareStepWithProgress` |
| `PreparedTurn` / `PrepareTurnInput` | `PreparedStep` / `PrepareStepInput` |
| `TurnContext` / `createTurnContext` | `StepContext` / `createStepContext` |
| `ContextEvent.TurnPrepared`，事件名 `context.turn-prepared` | `ContextEvent.StepPrepared`，事件名 `context.step-prepared` |
| `base.md:64` 的 “two more turns” | “two more round-trips” |

和这些符号同源的局部变量、参数名、注释（例如 `prepared: PreparedTurn` 旁边的说明），按同样的含义一并改。

**改动文件**：

- 源码：`core/context/context-manager.ts`、`core/context/types.ts`、`core/context/index.ts`、`core/context/events.ts`、`core/lifecycle/lifecycle.ts`、`core/lifecycle/types.ts`、`core/lifecycle/index.ts`、`bus/event-catalog.ts`、`core/system-prompt/prompts/primary/base.md`，以及重新生成的 `core/system-prompt/prompts/templates.generated.ts`（运行 `pnpm --filter ohbaby-agent prompt:generate` 生成，不要手改；`build` 会用 `prompt:check` 校验两者一致）。
- 测试：用到上述符号的测试一并改名，主要是 contract 测试 `src/bus/event-catalog.contract.test.ts`（它拿 `docs/bus/event-catalog.md` 和代码对照）、`src/adapters/ui-inprocess.contract.test.ts`、`tests/contract/core/context/prepared-request.contract.test.ts`，以及 `tests/unit/core/lifecycle/lifecycle.unit.test.ts`、`tests/unit/core/context/manager.unit.test.ts`、`tests/unit/core/context/context-state-machine.unit.test.ts`、`tests/unit/adapters/ui-runtime/composition.unit.test.ts`、`tests/integration/core/` 下的相关文件、`tests/smoke/agent-loop-assembly.ts`、`tests/smoke/responses-migration.real.e2e.test.ts`、`src/adapters/goal-context.integration.test.ts`。以全仓搜索结果为准。
- 文档：`docs/core/context/architecture.md`、`data-model.md`、`dfd-interface.md`、`goals-duty.md`；`docs/core/lifecycle/architecture.md`、`dfd-interface.md`；`docs/core/system-prompt/dfd-interface.md`；`docs/bus/event-catalog.md`。历史议题文档不改。
- 术语：在 `docs/core/lifecycle/` 的术语说明处补一句“Goal turn 指经 Goal 准入的 run”。如果那里没有术语说明，就写在 `architecture.md` 开头。

**不改**：Goal 相关的所有名字和字段；`createTurnEndEvent`（只把参数类型换成 `StepContext`）；`shouldStopAfterTurn`（Stage 2 删除）。

**完成定义**：

- `pnpm typecheck`、`pnpm lint`、`pnpm test`、`pnpm --filter ohbaby-agent prompt:check` 全部通过。`pnpm test` 会跑全部不带 `.e2e` 后缀的测试，包括 unit、contract、integration，以及 `config/agents/__tests__/` 这类不带类型后缀的测试。
- 用 `git grep`（避开被忽略的 `dist/`）在 `packages/`、`apps/`、`tests/` 中搜索 `prepareTurn`、`PreparedTurn`、`PrepareTurnInput`、`TurnContext`、`createTurnContext`、`TurnPrepared`、`turn-prepared`，结果为零。
- `base.md` 和 `templates.generated.ts` 里不再出现 “two more turns”。
- 行为不变：这一阶段不改任何逻辑。

### Stage 2：清理与重复调用提醒

#### 2a 清理

| 删除项 | 改动文件 |
|---|---|
| `doomLoop`、`allowDoomLoop` | `config/agents/types.ts`（schema）、`agents/types.ts`（类型）、`config/agents/__tests__/validation.test.ts`（删掉相关用例）；文档 `docs/config/agents/data-model.md`、`docs/agents/data-model.md` 中的字段、schema 片段和字段表 |
| `LifecycleConfig` 及 `beforeToolCall`、`afterToolCall`、`shouldStopAfterTurn` | `core/lifecycle/types.ts`（连同 `ToolCallContext`、`BeforeToolCallResult`、`AfterToolCallResult`，删前确认没有别的使用方）、`core/lifecycle/index.ts`（同时去掉 `StepContext` 的导出：它导出只是为了 `shouldStopAfterTurn`，钩子删掉后只在 `lifecycle.ts` 内部使用）、`core/lifecycle/lifecycle.ts`（`run()` 的第二个参数和三处调用点）；文档 `docs/core/lifecycle/dfd-interface.md:33` |
| `AgentRunResult.steps`、`toolCalls` | `core/agents/types.ts`、`core/agents/runner.ts`；删完如果 `AgentToolCallSummary` 没有其他使用方，连同 `core/agents/index.ts` 的导出一并删除 |

删钩子后，测试按 00 §3.6 的表格修改：

- `tests/unit/core/lifecycle/lifecycle.unit.test.ts` 的 4 处：让假模型在工具调用之后返回纯文本，让 run 自然结束。断言里的请求次数要按新脚本核对。
- `tests/integration/core/lifecycle/openai-responses.integration.test.ts`：删除 `beforeToolCall`、`afterToolCall` 桩及其断言。保留失败、取消时不执行工具的断言。混合有效和无效调用时，仍要验证只执行合法调用，并在下一次请求里按各自的调用 ID 回放成功结果和校验错误。
- `tests/smoke/reasoning-native-harness.ts` 和 `tests/smoke/reasoning-native-e2e.md`：harness 现在断言第一次运行 `success` 为真、`finishReason` 为 `tool_calls`、工具只执行一次（`:1030-1034`）；说明文档固定了每个 profile 4 次付费请求。两种换法各有代价：让模型自然结束会多一次付费请求，最终的 `finishReason` 也会变；收到 `tool:result` 事件后 abort，请求数不变，但运行结果变成 `success: false`、`terminalReason: "cancelled"`。建议用 abort：保住 4 次请求的预算，把断言改成“第一步的 `step:complete` 事件里 `finishReason` 为 `tool_calls`、工具只执行一次、运行因 harness 主动取消而结束”。如果后续步骤依赖第一次运行成功结束的历史状态，就改用自然结束，并同步修改说明文档里的请求预算。

**完成定义**：用 `git grep` 搜索 `doomLoop`、`allowDoomLoop`、`LifecycleConfig`、`beforeToolCall`、`afterToolCall`、`shouldStopAfterTurn`，在 `packages/`、`apps/`、`tests/` 中结果为零，现行文档里也没有；`pnpm typecheck`、`pnpm lint`、`pnpm test` 通过；`tests/integration/reasoning-native-harness.integration.test.ts` 通过。真实 provider 的 `*.real.e2e` 是付费测试，有条件时跑一次，不作为必过项。

#### 2b 重复调用提醒

**新增文件**：

- `services/reminder/repeat-tool.ts`：provider 本体，导出 `createRepeatToolReminderProvider()`。
- `services/reminder/repeat-tool.unit.test.ts`：单元测试，见 04。

**修改文件**：

| 文件 | 改什么 |
|---|---|
| `services/reminder/index.ts` | `REMINDER_ORDER` 末尾加 `"repeat-tool"`；`ReminderContext` 加可选字段 `runId` |
| `core/context/context-manager.ts` | `collectReminders`（约 `:1610`）构造 `ReminderContext` 时传入 `input.runId` |
| `adapters/ui-runtime/composition.ts` | 在 provider 列表（约 `:1136-1150`）末尾加入 `createRepeatToolReminderProvider()` |
| `services/reminder/` 的导出入口（如有） | 导出新 provider |

**provider 规格**：

- `type: "repeat-tool"`，`kind: "event"`，`audience: "both"`。
- `collect(context)` 的步骤：
  1. `context.runId` 为空时，返回 `undefined`。
  2. `context.protectedInputs` 里有 `runtimeInput.kind` 为 `user-steer` 或 `subagent-message` 的消息时，返回 `undefined`。这说明有人刚说了话，下一步模型就会看到，计数从这里清零。
  3. 找“有人说话”的分界。在 `context.fullHistory` 中取出 `info.runId === context.runId` 的 user 消息，收集其中 `runtimeInput.kind` 为 `user-steer` 或 `subagent-message` 的 `runtimeInput.inputId`，得到一个集合。分界看的是送达，不看消息位置：历史按写入时间排序，插话可能排在它实际送达的那一步之前（01 §4.4）。前置议题[插话送达顺序](../../2026-12-04-steer-delivery-order/README.md)实施后，新会话里位置和送达一致，但旧会话不改，所以仍按 `inputIds` 判断，规则不变。
  4. 从本 run 的助手消息里从后往前扫：
     - `finish === "error"` 的助手消息：它的工具部分不计数，因为失败的 step 不会把工具调用发给模型（`core/context/serializer.ts:57`），todo provider 也是这样跳过的。**但仍要检查它的 `info.modelRequests[].inputIds`**：和第 3 步的集合有交集，说明插话在这一步已经送达，扫描到此停止。improve-2 实施后，撞上输出上限的步（有正文、带工具调用、没有正文三类）都会以 `finish: "error"` 落库并继续 run，插话可能正好在这样的一步送达，整条跳过会把插话之后的调用和之前的连起来算。
     - 其他助手消息，从后往前看它的工具部分。第一个工具部分的指纹作为目标，之后每遇到同一指纹，次数加 1；遇到不同的指纹，停止。
     - 这条助手消息的 `info.modelRequests[].inputIds` 和第 3 步的集合有交集时，说明它就是模型第一次看到插话的那一步。它自己的工具部分照常计入，计完就停止，不再往前看。
     - 没有工具部分的助手消息直接跳过。
  5. 按次数取达到的最高档（3、5、8）。一档都没达到，返回 `undefined`。
  6. 返回 `{ key: "<runId>:<这段重复最早那个工具部分的 id>:<档位>", text }`。
- **指纹**：`工具名 + "\u0000" + canonical(state.input)`。`canonical` 对普通对象按键名排序后递归序列化，数组保持原顺序，`null` 和其他值直接 `JSON.stringify`。
- **参数解析失败的调用**：LLM 客户端会把无法解析的参数转成 `input: {}`，同时带上 `parseError`（`packages/ohbaby-llm/src/providers/tool-arguments.ts:12-25`），scheduler 把它变成 `ValidationError` 工具结果返回给模型（`core/tool-scheduler/scheduler.ts:2090`）。这种调用的指纹不可靠：不同的坏参数、坏参数和合法的 `{}` 都会得到相同指纹。所以遇到参数解析失败的工具部分，**不计数并断开连续段**。判定依据：工具部分 `state.status === "error"`，`state.error` 是 `toolResultBaseContent` 写入的 JSON（`core/tool-scheduler/result-content.ts:10`、`core/lifecycle/lifecycle.ts:318-324`），解析后 `error.type === "ValidationError"` 且 `error.details.rawArgumentsExcerpt` 是字符串。`rawArgumentsExcerpt` 只在解析失败的路径写入（`scheduler.ts:2093`；客户端在有 `parseError` 时总会带上它，`packages/ohbaby-llm/src/client/streaming.ts:266-271`），普通的参数校验失败没有它，因此不会误伤。`state.error` 不是 JSON 或缺字段时按普通调用处理。权限拒绝、执行出错、普通参数校验失败的调用照常计数。
- **工具部分的状态**：完成、出错、被拒绝、被中止（`aborted`）的都计入；不看输出内容。
- **文案**：用 00 §3.3 的三档英文文案，`{tool}` 填工具名，`{n}` 填实际次数，而不是档位数。工具名按现有 provider 的转义方式处理（`ReminderBody.text` 要求外部值已转义）。外层的 `<system-reminder>` 包装由现有流程负责，provider 只返回正文。
- **最后一步**：`isFinalStep` 时工具已关闭，如果这一步恰好也触发了提醒，照常发出，不需要特别处理。

**文档**：

- `docs/core/context/dfd-interface.md` 描述 reminder 收集的地方（约 `:38`、`:42`）补充 `repeat-tool`：触发条件、去重方式、对主代理和子代理都生效。
- 在 [system reminder 议题](../../2026-10-18-system-reminder/README.md)的 README 里加一条后续说明，指向本议题，注明提醒从六类增加到七类。该议题的正文不改。

**完成定义**：04 中 Stage 2b 的验收项全部通过，包括 04 §2.5 的人工检查。

## 4. 按目录的改动面

| 目录 | 新增 | 修改 | 删除 |
|---|---|---|---|
| `core/context/` | — | 改名；`collectReminders` 传 `runId` | — |
| `core/lifecycle/` | — | 改名；`run()` 去掉第二个参数 | `LifecycleConfig` 及三个钩子、三个附属类型 |
| `core/agents/` | — | `runner.ts` | `steps`、`toolCalls`，以及可能的 `AgentToolCallSummary` |
| `core/system-prompt/prompts/` | — | `base.md`、`templates.generated.ts` | — |
| `bus/` | — | 事件改名 | — |
| `services/reminder/` | `repeat-tool.ts` 及测试 | `index.ts` | — |
| `adapters/ui-runtime/` | — | `composition.ts` | — |
| `config/agents/`、`agents/` | — | — | `doomLoop`、`allowDoomLoop` |
| `tests/` | — | 改名；钩子相关的 3 个测试文件 | — |
| `docs/` | — | 见各 Stage 的文档项 | — |

`ohbaby-sdk`、`ohbaby-cli`、`ohbaby-server`、`ohbaby-web`、`ohbaby-llm` 都不改。

## 5. 协议、数据与兼容

- **协议和 SDK**：运行协议与 `ohbaby-sdk` 不变。`ohbaby-agent` 包根导出的配置 schema 和类型会随字段删除而变化。
- **总线事件**：`context.turn-prepared` 改名为 `context.step-prepared`。它的 audience 是 `domain` 和 `tests`，界面不可见，不持久化，没有外部订阅者。
- **数据库**：不变。新提醒复用现有 reminder 消息格式，`metadata.reminderType` 是普通字符串，没有枚举校验。
- **已有会话**：运行中的 run 不会跨进程继续，进程重启时会被标记为 interrupted（`runtime/run-ledger/database.ts:278-294`），升级后的第一条消息一定开新 run，计数从零开始。旧会话的历史里没有 `repeat-tool` 提醒，也不需要补。
- **配置**：`agents/settings.json` 里写了 `doomLoop` 或 `allowDoomLoop` 的，升级后加载会报校验错误，报错会指出是哪个键，删掉即可。发布说明应同时提醒通过公开 schema 校验对象或直接引用配置类型的调用方删除这两个键。
- **提示词缓存**：`base.md` 改动会让升级后的第一次请求缓存未命中一次。提醒消息是追加在末尾并持久化的，不会改变已有的前缀。

## 6. 风险与回滚

| 风险 | 影响 | 应对 |
|---|---|---|
| 改名波及面大，和并行开发的分支冲突 | 合并时冲突多 | Stage 1 单独提交，尽快合入；选一个 context 和 lifecycle 没有大改动在进行的时间点做 |
| 正常的重复被提醒（比如等待后台任务） | 模型多看一段提醒；第三档会让它停下来写回复 | 00 已经接受这个代价；工具描述本来就要求不要轮询 |
| 指纹计算不稳定（参数字段取错、顺序不稳定） | 漏报或误报 | 04 覆盖键顺序、嵌套对象、数组顺序等用例 |
| 插话的分界找错（按消息位置而不是按送达） | 多数一步，误发提醒 | 按 `modelRequests[].inputIds` 找分界，04 有专门的用例 |
| 找错 run 边界，把上一个 run 的重复算进来 | 新 run 第一步误发提醒 | 用 `ReminderContext.runId` 过滤，不靠推断；04 有专门的用例 |
| 删钩子后 smoke 的行为变了 | smoke 失败或多一次真实请求 | 按 Stage 2a 的说明先确认断言，再选择让模型自然结束或用 abort 停下 |

**回滚**：

- Stage 1 是纯改名，直接 `git revert`。
- 2a 删除的都是没人用的东西，`git revert` 即可。
- 2b 只需把 provider 从 `composition.ts` 的列表里拿掉，提醒就不再产生。已经写进历史的 `repeat-tool` 提醒仍是普通的 system reminder 文本，不影响加载和发送。

## 7. 与 00 的对齐

| 00 条目 | 02 落点 |
|---|---|
| §3.1 命名范围 | Stage 1、D1、D2 |
| §3.2 计数规则（含不设豁免） | D5、2b 的 provider 规格 |
| §3.3 三档与文案 | D6、2b 的文案 |
| §3.4 清零 | D7、2b 的第 2、3 步 |
| §3.5 送达通道 | D3、D4、D8、2b |
| §3.6 清理 | D9、D10、2a |
| §4 不写关键改动清单 | 本文只写到文件一级 |
| §5 以后再做：强制收尾 | 本轮不做，见第 8 节 |

## 8. 不在本轮

| 项 | 去向 |
|---|---|
| 重复到一定次数后强制收尾 | 00 §5，等有真实会话证明需要时再做 |
| 交替循环（A、B、A、B）检测、模糊匹配、按工具豁免 | 不做；有真实需求再议 |
| 输出被截断时 run 直接失败 | improve-2（统一续写），见议题 README |
| run 内的专注机制（沉默提醒、中途重提目标） | improve-3 候选 |
| 工具输出本身的优化（结果过长的截断等） | 不属于本议题，用户另行处理 |
