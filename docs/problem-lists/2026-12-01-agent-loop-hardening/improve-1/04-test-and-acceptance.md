# 测试与验收

> 本文是实施完成后的验收契约，对应 [02](02-optimization-plan-and-change-scope.md) 的两个 Stage。测试按仓库现有分类放置：单元测试用 `*.unit.test.ts`，集成测试用 `*.integration.test.ts`，分别由 `pnpm test:unit`、`pnpm test:integration` 运行；`pnpm test` 会跑全部不带 `.e2e` 后缀的测试，包括 contract 测试和 `config/agents/__tests__/` 这类不带类型后缀的测试，验收时以它为准。全仓搜索一律用 `git grep`，避开被忽略的 `dist/`。

## 1. 测试范围

| 类型 | 覆盖什么 |
|---|---|
| 类型检查、lint、全仓搜索 | Stage 1 改名和 Stage 2a 删除是否彻底 |
| 现有测试 | 改名和删除没有改变行为 |
| 单元测试 | `repeat-tool` provider 的计数、清零和分档规则；经 `createReminderCollector` 验证去重 |
| 集成测试 | provider 接进真实的 `ContextManager` 和 `Lifecycle` 之后，提醒是否在正确的位置持久化，界面是否看不到，主代理和子代理是否各自计数，插话和新 run 是否清零 |
| 人工检查 | 一次真实会话，核对提醒是否随模型请求送达，并记录模型之后的行为 |

不为改名单独写测试，改名是否正确由类型检查和现有测试保证。

## 2. 关键场景

### 2.1 Stage 1：改名

| ID | 场景 | 类型 | 验证点 |
|---|---|---|---|
| A1 | 旧名字清零 | 搜索 | 在 `packages/`、`apps/`、`tests/` 中搜索 `prepareTurn`、`PreparedTurn`、`PrepareTurnInput`、`TurnContext`、`createTurnContext`、`TurnPrepared`、`turn-prepared`，结果为零 |
| A2 | 提示词 | 命令 | `base.md` 和 `templates.generated.ts` 中没有 “two more turns”；`pnpm --filter ohbaby-agent prompt:check` 通过 |
| A3 | 行为不变 | 现有测试 | `pnpm typecheck`、`pnpm lint`、`pnpm test` 全部通过，且除了改名以外没有修改任何断言。`src/bus/event-catalog.contract.test.ts` 会对照 `docs/bus/event-catalog.md`，事件改名后它也要通过 |
| A4 | 事件改名 | 集成 | `src/adapters/goal-context.integration.test.ts` 订阅 `ContextEvent.StepPrepared` 后照常通过 |
| A5 | 现行文档 | 检查 | 02 Stage 1 列出的 `docs/` 文件中不再出现旧名字；术语说明里有 Goal turn 的解释 |

### 2.2 Stage 2a：清理

| ID | 场景 | 类型 | 验证点 |
|---|---|---|---|
| B1 | 删除彻底 | 搜索 | 在代码、测试和现行文档中搜索 `doomLoop`、`allowDoomLoop`、`LifecycleConfig`、`beforeToolCall`、`afterToolCall`、`shouldStopAfterTurn`，结果为零；`AgentRunResult` 上没有 `steps`、`toolCalls` |
| B2 | 校验测试同步 | 现有测试 | `config/agents/__tests__/validation.test.ts` 删掉 `doomLoop` 相关用例后，`pnpm test` 通过。`.strict()` 拒绝未知键是现有行为，不另写用例 |
| B3 | 生命周期测试换写法后仍然测到原来的东西 | 单元 | `lifecycle.unit.test.ts` 中原来用 `shouldStopAfterTurn` 的 4 处调用改写后，仍验证子代理 scope 传递、工具取消后的部分输出、工具调用 ID 的唯一性，以及原生状态提交与缓存用量统计 |
| B4 | reasoning-native harness | 集成 | `tests/integration/reasoning-native-harness.integration.test.ts` 通过；harness 仍然验证了“第一步以 `tool_calls` 结束、工具只执行一次”；`reasoning-native-e2e.md` 的请求预算和新写法一致。真实 provider 的 `*.real.e2e` 是付费测试，有条件时跑一次 |

### 2.3 Stage 2b：重复调用提醒（单元，`services/reminder/repeat-tool.unit.test.ts`）

用手工构造的 `ReminderContext` 测试 provider，不启动 lifecycle。下表中，A、B 表示两个不同的调用，“｜”分隔 step，“[ ]”表示同一批。

| ID | 历史 | 期望 |
|---|---|---|
| R1 | A｜A｜A | 第一档；正文含工具名和 `3`，不含参数 |
| R2 | A 的三次调用参数键顺序各不相同 | 同 R1，算同一个调用 |
| R3 | 参数里的嵌套对象键顺序不同 | 算同一个调用；数组元素顺序不同则算不同的调用 |
| R4 | A｜A｜B｜A | 不发，次数为 1 |
| R5 | [A A A] | 第一档 |
| R6 | [A A A B] | 不发，最后一个调用是 B |
| R7 | A A｜[A A A A] | 次数到 6，只发第二档 |
| R8 | 在 R7 之后再来一次 A（次数 7） | 不发，第二档已经发过 |
| R9 | 次数到 8 | 第三档；到 9、10 时都不再发 |
| R10 | 经 `createReminderCollector` 收集：（a）第一档提醒已锚定在一条正常的助手消息上，再收集一次；（b）第一档提醒锚定的助手消息不存在，或失败且没有任何可回放的内容（模拟溢出后重新准备、流中断重试），再收集一次；（c）锚定的助手消息失败了，但有可回放的正文或事实（例如 improve-2 的截断步），再收集一次 | （a）不发，key 已在历史里；（b）再发一次，因为模型从没看到过那条提醒；（c）不发，模型已经看到过（以 `core/context/reminder-history.ts:34` 的锚点判断为准） |
| R11 | A A A（已发第一档）｜B｜A A A | 第二段重复起点不同，再发一次第一档 |
| R12 | 上一个 run 以 A A A 结束，当前 run 刚开始，还没有工具调用；同一份历史上，再加当前 run 的 A A A | 前者不发；后者发第一档（正向对照，证明 `runId` 确实在起作用） |
| R13 | `runId` 为空 | 不发 |
| R14 | A｜A｜用户插话｜A | 不发，次数为 1 |
| R15 | A｜A｜A，准备下一步时 `protectedInputs` 里有一条还没进历史的用户插话 | 不发 |
| R16 | 子代理 scope：A｜A｜父代理消息（`subagent-message`）｜A | 不发，次数为 1 |
| R17 | A｜A｜后台任务结果（runtime input）｜A | 第一档，后台任务结果不清零 |
| R18 | A｜A｜其他 system reminder｜A | 第一档 |
| R19 | 三次 A 中有一次被权限拒绝、一次出错 | 第一档，状态不影响计数 |
| R20 | A｜没有工具部分的助手消息｜A｜A | 第一档，这条助手消息被跳过 |
| R20b | A｜`finish === "error"` 且带 B 工具部分的助手消息｜A｜A | 第一档，失败的助手消息整条跳过 |
| R21 | 前两次 A 已被压缩，只存在于 `fullHistory` | 第一档，压缩不清零 |
| R22 | 工具名里有需要转义的字符 | 正文按现有 provider 的方式转义 |
| R23 | A｜A｜一条插话写入历史，排在第 3 步助手消息之前，但第 3 步的请求没带上它｜第 3 步：[A A]｜第 4 步的请求带上了这条插话（`modelRequests[].inputIds` 含它的 inputId）：A | 不发。分界在第 4 步，次数为 1；如果按消息位置算会错成 3 |
| R24 | 第一段 A A A 和第二段 A A A 的工具部分 `callId` 相同（模拟供应商复用 `call_0`），中间被 B 断开 | 第二段照常发第一档，去重 key 用的是工具部分的 id |
| R25 | 同一工具连续三次，参数各是不同的坏 JSON（工具部分按真实落库形状构造：`ValidationError`，`details.rawArgumentsExcerpt` 有值） | 不发，解析失败的调用不计数 |
| R26 | A A｜同一工具的坏参数｜合法的 `{}` 调用 | 坏参数断开连续段，不把它和 `{}` 算成同一指纹 |
| R27 | A A A 中有一次是普通参数校验失败（`ValidationError`，没有 `rawArgumentsExcerpt`） | 第一档，普通校验失败照常计数 |
| R28 | 构造的历史：A A｜用户 steer｜一条 `finish: "error"` 的助手消息，没有工具部分，`modelRequests[].inputIds` 含这条 steer｜A | 不发。失败步的工具不计数，但它的 `inputIds` 证明插话已送达，计数从那里清零。真实 lifecycle 下"截断后继续 run"的同一场景放在 improve-2 验收（improve-2 / 04 I11） |

### 2.4 Stage 2b：集成

| ID | 场景 | 类型 | 验证点 |
|---|---|---|---|
| I1 | 主代理连续 3 次同样的调用 | 集成（假模型 + 真实 `ContextManager` 和 `Lifecycle`，参照 `tests/integration/core/context/runtime-inputs.integration.test.ts` 的搭法） | 第 4 次模型请求里，工具结果之后有一条 `<system-reminder>` user 消息，内容是第一档；消息已持久化，`metadata.reminderType` 为 `repeat-tool`，锚定在第 4 步的助手消息之前 |
| I2 | 缓存前缀稳定 | 集成 | 第 5 次请求的消息序列以前 4 次请求的序列为前缀，提醒在历史中的位置和它首次发送时一致 |
| I3 | 换一个新的 `ContextManager` 和 collector，读同一个存储 | 集成 | 第 4 步之后，用新实例对同一份历史准备下一步：不会再发第一档；继续重复到第 5 次时发第二档。证明计数只依赖历史，不依赖内存 |
| I4 | 界面不可见 | 集成 | 经 UI 状态投影（`adapters/ui-state/persistent-store.ts`）后，转录里看不到这条提醒 |
| I5 | 子代理 | 集成 | 子代理里连续 3 次同样的调用会收到提醒；父代理的历史里没有这条提醒，父代理自己的计数也不受影响 |
| I6 | 插话清零 | 集成 | 连续 2 次 A 后用户插话，模型再调 A，不发提醒；之后再调两次 A，到第 3 次时发第一档 |
| I7 | 新 run 清零 | 集成 | 一个 run 以 3 次 A 结束；新 run 第一步调用 A，不发提醒；新 run 继续调 A，到第 3 次时发第一档（正向对照，防止 `runId` 没传到时测试照样通过） |

### 2.5 人工检查

用真实模型连续读取同一段文件，记录会话 ID 和实际调用序列。触发第三次相同调用后，核对下一次出站请求中工具结果后有一条第一档提醒，并与数据库或导出中的 `repeat-tool` 记录对照。Web 和 TUI 的对话里应看不到这条提醒。同一档只送达一次的确定性检查见 I1 至 I3。记录模型是继续执行、说明理由还是换了做法，这些选择都允许。若真实会话未到阈值，记为未触发，不能据此证明送达。

## 3. 集成边界

| 边界 | 风险 | 覆盖 |
|---|---|---|
| `ContextManager` → reminder collector | `runId` 没传进去，provider 永远不发 | R13、I1 |
| reminder 持久化 → 下一步历史 | 提醒的位置变了，缓存失效 | I2 |
| runtime input（插话、父代理消息）→ 历史 | 插话在送达前后分别出现在 `protectedInputs` 和历史里，两处都要识别 | R14、R15、R16、I6 |
| 主代理和子代理共用 collector | 计数串到别的 scope | R16、I5 |
| reminder 消息 → UI 投影 | 新类型被当成普通消息显示 | I4 |

## 4. 回归清单

- 原有 6 类提醒的顺序、内容和去重不变，`services/reminder/*.unit.test.ts` 全部通过。
- 最后一步收尾（`maxSteps`）行为不变。
- 用户插话、子代理结果唤醒、后台任务结果的送达不变。
- todo provider 的 10/10 节奏不变。新提醒会增加助手消息之间的 reminder 消息，但 todo 数的是助手消息，不受影响。
- Goal 的 `turnsUsed` 计数和展示不变。

## 5. 验收标准

| 项 | 标准 | 怎么验证 |
|---|---|---|
| Stage 1 完成 | A1 至 A5 全部满足 | 搜索命令和测试命令 |
| Stage 2a 完成 | B1 至 B4 全部满足 | `git grep`、`pnpm test`、harness 集成测试 |
| Stage 2b 完成 | R1 至 R28（含 R20b）、I1 至 I7 全部通过，不依赖 improve-2 | `pnpm test` |
| 真实会话 | 2.5 的人工检查通过，会话 ID 记进 05 | 人工 |
| 文档同步 | 02 各 Stage 列出的现行文档都已更新；system reminder 议题的 README 有后续说明 | 检查 |
| 无越界 | SDK、CLI、server、Web、LLM 包没有改动；没有新的数据库迁移；没有新增配置项 | `git diff --stat` |

## 6. 对抗性审查要点

| 攻击面 | 可能出的错 | 防御 | 剩余风险 |
|---|---|---|---|
| run 边界 | provider 靠“最后一个助手消息”推断 run，新 run 第一步把上一个 run 的重复算进来 | 用 `ReminderContext.runId` 过滤（R12、I7） | 无 |
| 重复收集 | step 重试、溢出后重新准备时，同一档对模型重复出现 | `event` 去重只认模型能看到的提醒：锚点正常的不重发；锚点不存在或失败且没有可回放内容时重发一次，因为模型没看到过；锚点失败但有可回放的正文或事实时不重发（R10） | 无 |
| 坏参数 | 解析失败的调用都是 `{}`，被误算成同一个调用；或把普通校验失败也当成坏参数跳过 | 按 `rawArgumentsExcerpt` 判定（R25 至 R27） | 无 |
| 插话分界 | 插话写入历史的位置早于它送达的那一步，按位置算会多数 | 按 `modelRequests[].inputIds` 找分界（R23） | 无 |
| 去重 key 冲突 | 供应商在不同 step 复用 `callId`，后一段重复被当成已发过 | key 用工具部分的随机 id（R24） | 无 |
| 待送达的插话 | 插话还在 `protectedInputs`，没进历史，provider 没看到，误发提醒 | 第 2 步先检查 `protectedInputs`（R15） | 无 |
| 指纹 | 参数取错字段，或者把 `callId` 等随机值算进指纹，导致永远不相等 | R1 至 R3 用真实结构的工具部分构造 | 模型在参数里放了时间戳之类每次都不同的值时会漏报，可以接受 |
| 长 run 的开销 | 每步都把本 run 的全部消息过滤一遍 | 从后往前扫，遇到不同的调用就停；只过滤本 scope | 上千步的 run 每步仍要过滤一次历史，和 todo provider 同一量级，可以接受 |
