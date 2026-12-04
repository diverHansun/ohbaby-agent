# 现状与问题分析

> 已确认的决定见 [00](00-discussion.md)，方案见 [02](02-optimization-plan-and-change-scope.md)。代码锚点以 main 分支 `1f869ed9` 为准；除特别说明外，路径都相对于 `packages/ohbaby-agent/src/`。行号是快照，定位以符号为准。

## 1. 问题陈述

| # | 问题 | 后果 |
|---|---|---|
| P1 | 中途输入在**接受时**写进历史，写入时间是接受时刻；历史按写入时间排序 | 准备上下文期间到达的插话，在后续请求里排到它实际送达那一步的回复前面 |
| P2 | 同一条插话，第一次发送时在请求末尾、回复之后，处理过后回到历史、排到回复之前 | 前后两次请求的消息序列对不上，提示词缓存从这里断开；模型看到的历史和当时不一样 |
| P3 | 后台任务结果的写入时间是"结果就绪时间"，可能早于它被接受的时刻 | 它可能排到更早的位置，问题比插话更明显 |
| P4 | 界面按同一个时间排序，插话一被接受就插进对话 | 准备期间到达的插话显示在下一步回复上面；模型到下一步才读到，审批卡片议题记录过用户觉得"发出去了没反应" |

## 2. 从提交到送达的链路

1. **提交**：运行中发的消息一律先成为排队消息，写进 `prompt_submission`，状态 `queued`，并预留一个用户消息 ID；这时消息表里没有它（`runtime/prompt-scheduler/scheduler.ts:336-357`）。
2. **转成插话**：
   - 手动：Web 每个排队行的 Steer 按钮（`apps/ohbaby-web/src/ui/composer/SteerButton.tsx:31-76`、`PromptQueue.tsx:59`），TUI 选中排队项按 Ctrl+S（`packages/ohbaby-cli/src/tui/components/prompt/index.tsx:541-600`）。调用链：`steerQueuedPrompt` → `adapters/ui-inprocess.ts:6382-6408` → `scheduler.ts:540-583` → `CurrentRunInputStore.steerQueued`（`runtime/prompt-scheduler/current-run-inputs.ts:402-532`）。
   - 自动：接受后立刻尝试（`scheduler.ts:362`、`:393-484`），只有 Goal run 有目标（`adapters/ui-inprocess.ts:1485-1513`）；更早的排队项还在时跳过，保证先进先出。
   - 一次事务里：排队项改为 `steered` 并带回执（`current-run-inputs.ts:509-519`）；建输入记录 `steer:<promptId>`，来源 `user-steer`（`:460`、`:489-500`）；**写入用户消息**，带 `runtimeInput` 来源信息（`:288-302`）。
3. **接受的公共入口**：所有中途输入都走 `acceptSync`，在同一处先写消息、再写输入记录（`current-run-inputs.ts:370-383`，`this.putMessage(message)` 在 `:382`）。
4. **送达**：每一步开始时 lifecycle 调 `beforeStep`（`core/lifecycle/lifecycle.ts:614`），它先对账，最后一步时封口，然后取本 run 待处理的输入（`runtime/prompt-scheduler/run-input-coordinator.ts:28-35`，按 `accepted_at`、`input_id` 排序，`current-run-inputs.ts:950-954`）。这些输入作为请求末尾的部分（`protectedTail`），排在历史之后、本步提醒之前（`core/context/context-manager.ts:1837-1853`、`:1989-2048`）。
5. **登记和确认**：请求发出前 `admitRequestAttempt` 把输入 ID 冻结到助手消息的 `modelRequests[].inputIds`，并记下首次尝试（`current-run-inputs.ts:587-649`；同一请求的成员不可变，`:632`）；请求成功并落库后 `confirmRequestSuccess` 记下已处理（`:660-694`）。
6. **回到历史**：`filterModelHistory` 只放行已处理的输入；例外是已关闭、已尝试过的用户插话和子代理状态。后台任务结果、子代理结果和主代理发给子代理的指令，需要请求处理成功后才能回放（`current-run-inputs.ts:568-586`，由 `core/context/context-manager.ts:676-687` 调用）。历史本身按 `created_at, rowid` 读出（`core/message/database-store.ts:168`）。

## 3. 各种中途输入的写入时机

| 来源 | 什么时候写消息 | 写入时间 |
|---|---|---|
| 用户插话 | 转成插话时，和输入记录同一事务 | 接受时刻：`max(now, 本 run 上一条输入的接受时刻 + 1)`（`current-run-inputs.ts:304-311`） |
| 排队消息（不转插话） | 新 run 开始时（`adapters/ui-inprocess.ts:5068-5082` 复用预留 ID，`core/agents/runner.ts:81` 建消息） | run 开始时刻 |
| 主代理插话子代理 | 接受时（`agents/subagents/execution-message-channel.ts:149-177`） | 接受时刻（`:160`） |
| 子代理结果 | `agents/subagents/continuation-coordinator.ts:106-133` | 准备好结果之后的时刻 |
| 后台任务结果 | `adapters/ui-runtime/background-task-inputs.ts:108-128` | 结果就绪时间（`:120`），可能早于接受时刻 |

`putMessage` 遇到同 ID 时只更新内容和更新时间，从不改写入时间（`current-run-inputs.ts:1018`）。消息表的 `rowid` 是插入顺序，同一时间戳时用它定先后。

还有两个约束：输入记录的 `message_id` 是指向消息表的非空外键（`services/database/migrations.ts:723`），输入记录不能先于消息存在；新建消息的写入时间直接取当前时间（`core/message/factory.ts:22`），两条消息可能同一毫秒。

排队消息本来就是"run 开始、要发给模型时才写"，没有这个问题。问题只出在中途输入。

## 4. 时间窗口有多宽

lifecycle 在 `:614` 取输入，到 `runModelStep` 里 `:1484` 才建这一步的回复。中间依次是：解析本步工具、收集提醒、准备上下文（可能包括一次压缩，要调一次摘要模型）。这段时间里被接受的中途输入，写入时间都早于这一步的回复，却要到下一步才送达。平时几百毫秒，触发压缩时几秒到几十秒，正是用户等得不耐烦、最可能插话的时候。

回复在 `:1484` 建好以后到达的输入，写入时间晚于回复，顺序本来就对。

## 5. 送达和关闭的边界

| 情况 | 现在的行为 |
|---|---|
| 工具执行中到达 | 接受、待处理，下一步送达；`task` 工具的等待会被新插话唤醒（`runtime/prompt-scheduler/steer-subscription.ts:4-48`、`core/tool-scheduler/scheduler.ts:911-930`） |
| 最后一步 | `sealSteer` 封口后，转插话返回 `target-sealed`，留在排队区等下一个 run；最后一步不走 `beforeFinish`（`lifecycle.ts:1241`） |
| run 正要结束 | `beforeFinish` 发现还有待处理的输入就让 run 继续（`current-run-inputs.ts:714-727`、`lifecycle.ts:1240-1247`）；结束和接受在同一事务里互斥，晚到的返回 `target-unavailable`，留在排队区 |
| Stop / 取消 | `close` 给本 run 所有输入记上关闭时间（`current-run-inputs.ts:695-707`） |
| 进程崩溃 | 重启后孤儿 run 被标记 `interrupted`，`inputs_closed_at` 记为 `process-interrupted`（`runtime/run-ledger/database.ts:286-296`） |
| 关闭后 | `projectUnconsumedSteers`（`adapters/ui-inprocess/steer-recovery.ts:22-150`）把已关闭、未处理的插话标为"从未尝试"或"尝试过未确认"，按消息 ID 读消息（`:87`、`:121`）；界面显示"Not processed"或"Processing unconfirmed"，由用户点 Resend 重发（`adapters/ui-inprocess.ts:6410-6449`）。不自动重新排队 |
| 主代理插话子代理后子代理被停止 | 已关闭未处理的消息作为 `unprocessedMessages` 返回（`execution-message-channel.ts:117-138`、`:207-214`） |

## 6. 主代理插话子代理

- agent 工具的 `send` 动作带 `agent_id` 和 `message`（`tools/subagent.ts:28-34`、`:325-333`）。
- 子代理在排队或运行中时，经 `acceptExecutionMessage` 作为 `subagent-message` 接受（`agents/subagent-host.ts:343-389`、`:736-783`），输入 ID 和消息 ID 都由请求方 run、消息和调用 ID 哈希而来；子代理已结束时改为用这条消息开一次新执行。
- 接受时写进子代理作用域的历史，写入时间是接受时刻；之后的送达、登记、确认和用户插话完全相同。
- 界面：Web 标"From parent"（`apps/ohbaby-web/src/ui/conversation/MessageRow.tsx:79-84`）；子代理对话读取按委派、再按 `createdAt` 排序（`packages/ohbaby-sdk/src/sync/subagent-conversation-reader.ts:130-145`）。

## 7. 界面

- 排队消息显示在输入框上方：Web 的 `PromptQueue` 有 Steer、Edit、Delete（`apps/ohbaby-web/src/ui/composer/Composer.tsx:429-439`）；TUI 是"Queued N"列表（`packages/ohbaby-cli/src/tui/components/prompt/index.tsx:1060-1092`）。由 SDK 的 `UiPromptSubmission`（`status`、`steerReceipt`，`packages/ohbaby-sdk/src/contract/prompt.ts:30-48`）驱动。
- 插话被接受后，排队行消失，消息写库时经 `setMessageCommitObserver` 推进对话（`adapters/ui-inprocess.ts:1428-1437`、`adapters/ui-state/source-session-projection.ts:298`），显示成普通用户消息，运行期间没有任何"待送达"标记。
- TUI 把排在当前回复之后的插话放在回复下方单独显示（`packages/ohbaby-cli/src/tui/store/transcript.ts:368-382`、`components/transcript/live-tail.tsx:87-105`）。
- run 结束后，未处理的插话按 `UiSession.unconsumedSteers`（`packages/ohbaby-sdk/src/contract/snapshot.ts:95-108`）显示"Not processed"等标记（`MessageRow.tsx:72-78`、`apps/ohbaby-web/src/ui/composer/UnconsumedSteers.tsx`）。
- 对话顺序到处都按 `createdAt`：后端投影（`adapters/ui-state/source-session-projection.ts:226`、`:799-801`）、SDK（`packages/ohbaby-sdk/src/contract/session-view.ts:209-213`）、TUI（`packages/ohbaby-cli/src/tui/store/events.ts:481-484`）、Web（`apps/ohbaby-web/src/ui/conversation/ConversationStream.tsx:283-289`），分页游标是 `(created_at, id)`（`core/message/database-store.ts:337-343`）。

## 8. 依赖消息顺序的其他功能

| 功能 | 怎么用顺序 | 新规则下 |
|---|---|---|
| 撤销 | `(created_at, rowid) >=` 切点（`core/message/database-store.ts:180-198`） | 按送达位置切，和模型看到的一致 |
| 复制、fork、侧边对话 | 按 `(created_at, rowid)` 切，同时复制 `current_run_input`（`services/session/copy-history.ts:157-164`、`:181`、`:265-271`、`:380`） | 按操作当时的位置切；运行中会话里还没登记的输入停在接受位置，和今天一样 |
| 导出 | 按 `time.created` 排序，插话单独标注（`services/session-export/collect.ts:137-140`、`:221`） | 按送达位置 |
| 界面 | 见 §7 | 待送达的插话需要单独显示（02 Stage 2） |
| run 账本、输入顺序 | `accepted_at, input_id`，不看消息顺序 | 不变 |

## 9. 测试现状

- `runtime/prompt-scheduler/current-run-inputs.integration.test.ts:385`："orders a converted Steer at acceptance time after newer persisted history"，断言的正是现在的行为，要按新规则改写。
- 同文件 `:428`（最后一步封口）、`:463`（请求成员冻结、晚到输入、Stop）、`:112`、`:149`（等待被打断）。
- `runtime/prompt-scheduler/automatic-steer.integration.test.ts:208`、`:237`、`:284`（接受顺序）、`:461`（未确认）。
- `tests/integration/core/context/runtime-inputs.integration.test.ts:113`、`:283`。
- 相关：`adapters/ui-inprocess/steer-recovery.integration.test.ts`、`adapters/ui-runtime/background-task-inputs.integration.test.ts`、`agents/subagents/execution-message-channel.integration.test.ts`、`services/session/copy-history.integration.test.ts`、`core/context/prompt-cache-wire.contract.test.ts`；TUI 的 `transcript.unit.test.ts`；Web 的 `SteerButton.unit.test.tsx`、`ConversationStream.unit.test.tsx`、`Composer.unit.test.tsx`。

## 10. 与既有文档的关系

| 文档 | 关系 |
|---|---|
| [执行可靠性 improve-3 / 02](../../2026-09-19-execution-reliability/improve-3/02-optimization-plan-and-change-scope.md) §2.6 | 定下"转成插话时复用预留 ID，在接受转换时首次创建持久消息"，以及"界面收到确认才移除排队行，并在当前任务显示该条真实用户追加消息"。本议题保留接受时存储，在首次登记请求时确定消息的历史位置，后一句改为"立刻显示在对话末尾、送达后成为历史里的消息"。原子转换、请求成员证据、Stop 隔离不变 |
| [执行可靠性 improve-4](../../2026-09-19-execution-reliability/improve-4/00-discussion.md) D1、D12 | 插话属于当前 run；Stop 后给提示、由用户重发。不变 |
| [Goal 升级 improve-5](../../2026-10-13-goals-upgrade/improve-5/00-discussion.md) | 自动转插话、先进先出、未消费提示和重发。不变 |
| `docs/runtime/prompt-scheduler/subagent-inputs.md` | 中途输入的种类和成员规则，要补上写入时机 |
| [审批卡片放回输入框](../../2026-11-23-approval-steer/README.md) | 记录了"显示在对话里但模型没反应"的体验问题 |
| [agent loop 加固](../../2026-12-01-agent-loop-hardening/README.md) | 依赖本议题；它的 improve-1 判断插话分界用 `inputIds`，不看位置，旧会话也适用 |

## 11. SWE 原则审视

| 角度 | 观察 |
|---|---|
| 单一事实来源 | "模型在哪一步看到这条输入"现在只能靠 `inputIds` 推回去，消息位置给的是另一个答案。改为首次登记时定位置后，位置本身就是答案 |
| 复杂度放在哪 | 所有中途输入都经 `admitRequestAttempt` 第一次登记进请求，定位置只改这一个事务；排序、撤销、复制、导出不用改 |
| 和现有模式一致 | 排队消息本来就是 run 开始时才写，位置就是送达位置；插话改为送达时定位置，两者成了同一个规则 |
| 不过度设计 | 不加表和列、不迁移（输入记录的 `message_id` 是指向消息表的非空外键，`services/database/migrations.ts:723`，所以消息行照旧到达时写），不改插话通道和默认值 |
| 可逆性 | 可逆。回滚后不再改写入时间，已改过的消息仍是合法的普通消息 |
