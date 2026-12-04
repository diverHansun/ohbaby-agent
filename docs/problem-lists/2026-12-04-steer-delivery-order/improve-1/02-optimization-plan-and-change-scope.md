# 方案与改动面

> 本文是交给实施会话的执行契约，现状证据见 [01](01-problem-analysis-and-current-state.md)，已确认的决定见 [00](00-discussion.md)，验收标准见 [04](04-test-and-acceptance.md)。路径约定同 01：除特别说明外，都相对于 `packages/ohbaby-agent/src/`。只写到文件一级；行号是 `1f869ed9` 的快照，定位以符号为准。
>
> 2026-12-04 按 Astra 审查重写：第一版"接受时不写消息表"被输入记录的外键挡住（00 §4.1），改为"到达时照旧入库，首次登记请求时定位置"。00 §5 的 C7 至 C9 已由用户确认。

## 1. 方案总览

一句话：**中途输入到达时照旧存下来，但它在历史里的位置，要等第一次被某个请求登记时才定，并且紧挨着带上它的那一步回复前面。**

```
接受（acceptSync，和现在一样）
  写消息行 + 输入记录，写入时间暂取接受时刻
  模型历史：filterModelHistory 照旧隐藏（未处理）
  界面：用户插话标"待送达"，作为普通消息气泡排在对话末尾，不加文字
        │
        ├─ 某一步请求登记（admitRequestAttempt，同一事务）
        │     本次第一次带上的输入：按接受顺序改写入时间 = next, next+1, …
        │     这一步的回复：改写入时间 = 紧接其后
        │     → 上一步回复 < 这批输入 < 这一步回复
        │     已经被带过的输入：不动
        │     界面：按新位置显示，显示送达时间
        │
        └─ 从没被登记就关闭（Stop、run 失败、崩溃）
              什么都不做：停在接受时的位置，模型看不到
              界面：照旧 Not processed + Resend
```

`next` 是"同会话、同作用域里最后一条消息的写入时间 + 1"和当前时间中较大的那个。

不加表和列，不迁移旧数据。排序语句、撤销、复制、导出不用改：它们读的顺序本身变对了。

## 2. 设计决策

| # | 决策 | 选择 | 理由 | 放弃的选项 | 代价 |
|---|---|---|---|---|---|
| D1 | 消息行什么时候写 | 接受时，和现在一样 | `current_run_input.message_id` 是非空外键（`services/database/migrations.ts:723`），输入记录不能先于消息；恢复、幂等、子代理校验都按消息 ID 读（`adapters/ui-inprocess/steer-recovery.ts:85`、`agents/subagents/execution-message-channel.ts:81`） | 送达时才写行（要迁移外键，还要改所有读取方） | 消息行在送达前就存在，靠 D3、D6、D7 让它不被模型和界面当成已送达 |
| D2 | 位置什么时候定 | 第一次被请求登记时，在 `admitRequestAttempt` 的事务里（`runtime/prompt-scheduler/current-run-inputs.ts:587-649`） | 这个事务同时拿着本次请求的 `inputIds`、这一步回复的 ID 和锁；快照冲突时整体回滚，准备失败、登记前 Stop 都不会留下半截状态 | 每次 `beforeStep` 重排（准备失败、快照冲突后还要再排一次）；送达时只看 `beforeStep`（选中不等于发出） | 回复行在 `:1484` 已经发布过一次，登记后要再推一次它的新位置 |
| D3 | 写入时间怎么取 | 新增一个按会话和作用域分配的单调时间：`max(现在, 最后一条 + 1)`，在写事务里分配 | 只用当前时间会撞同一毫秒；只改插话不改回复，回复仍可能取到更早的时间（`core/message/factory.ts:22`） | 只用当前时间 | 一次取最大值的查询 |
| D4 | 哪些写入用单调时间 | 正常往历史追加的入口：每一步的回复（`core/lifecycle/lifecycle.ts:1484`）、新一轮的用户消息（`core/agents/runner.ts:81`）、D2 的定位置。有意指定时间的路径不变：复制历史保留原时间、Goal 提醒的 `now-1`（`adapters/ui-runtime/runtime-opening.ts:46`） | 只改本步会让本步被推后几毫秒，下一轮用户消息又排回前面 | 所有写入一律单调（会破坏有意指定的时间） | 新一轮用户消息的写入路径要改一处 |
| D5 | 适用范围 | 所有中途输入：用户插话、主代理给子代理的消息、子代理结果、子代理状态、后台任务结果 | 00 C2、C7；同一个接受入口、同一个登记事务；后台任务结果的写入时间现在可能早于到达 | 只改两种插话 | 后台任务结果在模型历史中的位置以送达时间为准 |
| D6 | 送达前对模型隐藏 | 不改 `filterModelHistory`（`current-run-inputs.ts:568-586`） | 它本来就只放行已处理的输入，以及已关闭且尝试过的用户插话和子代理状态 | — | — |
| D7 | 送达前的界面 | 用户插话：投影标 `deliveryPending: true`，客户端排到最末尾，只显示消息气泡，不加任何文字或标记，不显示时间。其他来源：从没登记过就一直不出现。这一步的回复在请求登记前也不出现。按 Stage 2 第 3 点的表排除分页 | 00 C5、C8、C9；位置还没定的行不能进分页游标，否则同一条消息会在两页之间移动 | 让客户端自己从排队记录推导 | SDK 的 `UiMessage` 加一个可选字段；分页查询加一个排除条件 |
| D8 | 从没登记就关闭 | 什么都不做，留在接受时的位置 | 模型本来就看不到；界面和恢复照旧（Not processed、Resend） | 关闭时补写或挪到末尾 | 导出、对运行中会话 fork 时，仍能看到这些未送达消息（和今天一样） |
| D9 | 改已有消息的写入时间 | 新增显式的更新：同时改消息表的 `created_at` 列和 `data` 里的 `time.created`，并通过现有通知把新位置推给界面 | `putMessage` 遇到同 ID 只改内容和更新时间（`current-run-inputs.ts:1018`），复用它会让 SQL 排序和导出读到的时间不一致；投影缓存不会自己刷新 | 复用 `putMessage` | 一个新的存储方法 |
| D10 | 旧会话 | 不改 | 00 C4 | 迁移重排 | 升级前的会话保持旧顺序 |

## 3. 分阶段实施

三个 Stage 都属于 improve-1，按顺序做，各自单独提交。

### Stage 1：位置在登记时确定

1. **单调时间**：在消息存储一侧新增"按会话和作用域分配下一个写入时间"的函数（`max(现在, 最后一条 + 1)`），在写事务内调用。用到它的地方：
   - lifecycle 建每一步的回复（`core/lifecycle/lifecycle.ts:1484`，经 `core/message/factory.ts:22`）；
   - 新一轮开始时写用户消息（`core/agents/runner.ts:81`）；
   - 第 2 点的定位置。
   其他写入路径不改。
2. **登记时定位置**：`admitRequestAttempt`（`runtime/prompt-scheduler/current-run-inputs.ts:587-649`）在冻结 `inputIds`、写 `firstAttemptRequestId` 的同一事务里：
   - 找出本次请求里**第一次**被带上的输入（写入前 `firstAttemptRequestId` 为空），按接受顺序（`accepted_at`、`input_id`）依次分配写入时间；
   - 再给这一步的回复分配紧接其后的写入时间；
   - 本次请求里已经被带过的输入不动；本次没有新输入时，回复保持创建时取到的单调时间，也不动；
   - 用 D9 的显式更新写回；**事务提交成功后**才通知界面这些消息的新位置，回滚时不发任何通知；
   - 把回复的新写入时间返回给 lifecycle（第 5 点）。
3. **事务失败**：快照冲突（`RuntimeInputSnapshotChangedError`，`current-run-inputs.ts:609-624`）等让登记事务回滚时，位置也随之回滚，下次成功登记时再定。
4. **溢出强制压缩**：复用原来的 `stepInput` 重发（`core/lifecycle/lifecycle.ts:774-830` 附近）。原请求已登记过的输入位置固定在那条失败回复之前；重发时本次没有新输入，新回复保持创建时的单调时间，不再移动。
5. **回复完成时不能写回旧时间**：lifecycle 在 `runModelStep` 里拿着登记前创建的 `assistantMessage`，没有原生状态的完成分支会把整个 `time` 写回（`core/lifecycle/lifecycle.ts:1020-1028`，`updateMessage` 随之更新 `created_at`，`core/message/database-store.ts:495`），会把第 2 点定好的位置改回去。改为：登记后用返回的新写入时间更新 lifecycle 手里的 `assistantMessage`；完成时只补完成时间，保留库里最新的 `created`。实施时再查一遍 lifecycle 里其他整体写回 `time` 的地方。
6. **不改的路径**：`acceptSync`、`steerQueued`、`getMessages`、`close`、`tryCloseForCompletion`、`sealSteer`、恢复投影、子代理消息通道、`filterModelHistory` 都不改。

### Stage 2：界面

1. `packages/ohbaby-sdk/src/contract/snapshot.ts` 的 `UiMessage`（`:136-143` 附近）：加可选字段 `deliveryPending?: boolean`。
2. 后端投影 `adapters/ui-state/source-session-projection.ts`：
   - 接受用户插话时（`:298` 的 `acceptRuntimeInput`），推一条带 `deliveryPending: true` 的消息；
   - 登记定位置后，推同 ID 消息的新位置并去掉标记；回复的新位置也推一次；
   - run 关闭时，还带标记的插话去掉标记，按原位置显示（照旧带 Not processed 等标记）；
   - 快照重建（刷新、重连、第二个客户端）时，本 run 仍可送达、还没被登记的用户插话照样标 `deliveryPending: true`。
3. **分页和可见性**：持久历史的分页查询（`core/message/database-store.ts:337-343` 的游标，投影侧 `source-session-projection.ts:237`）在 `LIMIT` 之前按下表排除，被排除的不进分页游标：

   | 消息 | run 运行中 | run 已关闭 |
   |---|---|---|
   | 已被登记的中途输入 | 按送达位置进入持久投影，客户端沿用各来源的显示规则 | 同左 |
   | 没被登记的用户插话 | 不进分页，只通过待送达通道显示在末尾 | 显示在接受位置，带 Not processed 和 Resend（和现在一样） |
   | 没被登记的其他中途输入（子代理消息、结果、状态，后台任务结果） | 不显示 | 不显示（模型从没看到过，界面也不显示；包括发请求前被撤销的子代理状态） |
   | 这一步的回复，请求还没登记 | 不进分页、不渲染（这时还没有任何内容）；登记后带着定好的位置出现 | — |

   这样待送达的插话和这一步的回复在登记前后的相对顺序不会颠倒，客户端也不会把位置未定的消息当成游标。
4. **排序**：待送达消息一律排在已定位的消息之后，彼此按接受顺序。后端投影（`:226`、`:799-801`）、SDK（`packages/ohbaby-sdk/src/contract/session-view.ts:209-213`）、TUI（`packages/ohbaby-cli/src/tui/store/events.ts:481-484`）、Web（`apps/ohbaby-web/src/ui/conversation/ConversationStream.tsx:283-289`）都加这一条。
5. Web：带 `deliveryPending` 的用户消息照常显示气泡，样式和已送达的用户消息相同，不加提示文字、徽标或特殊配色，只是不显示时间；定位后显示送达时间，消息位置不变。
6. TUI：`packages/ohbaby-cli/src/tui/store/transcript.ts:368-382` 和 `components/transcript/live-tail.tsx:87-105` 现有的"排在当前回复之后的插话"改为按 `deliveryPending` 判断，同样只显示消息本身、不显示时间。
7. 子代理对话在登记后显示主代理发来的指令。子代理结果、子代理状态和后台任务结果按登记顺序进入模型历史；Web 和 TUI 主聊天继续隐藏这些内部消息的正文。

### Stage 3：文档

1. `docs/runtime/prompt-scheduler/subagent-inputs.md`：补"接受时入库，首次登记时定位置，从没登记的留在原位"。
2. `docs/problem-lists/2026-09-19-execution-reliability/improve-3/02-optimization-plan-and-change-scope.md` §2.6："界面收到确认才移除排队行，并在当前任务显示该条真实用户追加消息"处加一句说明，指向本议题。只加说明，不改原文。

## 4. 按目录的改动面

| 目录 | 修改 |
|---|---|
| `core/message/` | 单调写入时间的分配函数；显式更新写入时间的存储方法；分页查询的排除条件 |
| `core/lifecycle/` | 建步骤回复时用单调时间；登记后更新手里的回复时间，完成时不写回旧的 `created` |
| `core/agents/` | `runner.ts` 新一轮用户消息用单调时间（一处调用） |
| `runtime/prompt-scheduler/` | `current-run-inputs.ts` 的 `admitRequestAttempt`：首次登记的输入和回复定位置 |
| `adapters/` | `ui-state/source-session-projection.ts`（待送达标记、新位置推送、快照重建、分页排除）、`ui-inprocess.ts`（通知时机，如需要） |
| `packages/ohbaby-sdk/` | `contract/snapshot.ts`（`UiMessage.deliveryPending`）、`contract/session-view.ts`（排序） |
| `packages/ohbaby-cli/` | TUI 的排序和待送达显示 |
| `apps/ohbaby-web/` | 对话排序、待送达消息不显示时间 |
| `docs/` | 见 Stage 3 |
| 测试 | 见 04；`current-run-inputs.integration.test.ts:385` 按新规则改写 |

不改：`core/context/`（`filterModelHistory`、请求尾部组装）、消息表的排序语句、撤销、复制、导出、子代理消息通道、恢复投影。

## 5. 协议、数据与兼容

- **数据库**：不加表、不加列、不迁移。
- **旧会话**：已有消息保持原来的写入时间和位置（D10）。升级时没有运行中的 run（不跨进程继续），新会话或新 run 开始后按新规则。
- **SDK**：`UiMessage` 多一个可选字段。老客户端忽略它，可能在接受时按接受位置显示插话，定位后收到新位置再移动一次；新客户端不跳。
- **撤销、复制、fork**：按操作当时的 `(created_at, rowid)` 切。未登记的输入保留接受位置。公开 fork 和新建侧聊的复制边界在已完成轮次，运行中的未登记输入和对应回执均留在原会话（W12）。
- **导出**：按写入时间排序，未送达的插话出现在接受位置，和今天一样。
- **提示词缓存**：同一条输入从第一次被登记起位置固定，前后请求的前缀一致。

## 6. 风险与回滚

| 风险 | 影响 | 应对 |
|---|---|---|
| 登记事务里分配时间和改写回复出错 | 插话排在回复之后，或和回复同毫秒 | D2、D3；04 W2 至 W5 断言完整的"上一步回复 → 输入 → 这一步回复" |
| 只改了数据库列，没改 `data` 里的时间 | SQL 排序和导出、投影读到的时间不一致 | D9；04 W6 |
| 投影没收到新位置 | 界面停在旧位置，刷新后才变 | Stage 2 第 2 点；04 U2、U4 |
| 分页游标里出现了位置未定的消息 | 同一条消息在两页之间移动或重复 | Stage 2 第 3 点；04 U5 |
| 下一轮消息排回本步之前 | 跨轮顺序错 | D4；04 W7 |
| 登记成功后立刻取消，模型其实没看到 | 位置已定在这一步，模型却没收到 | 沿用现有"尝试过、未确认"的处理和标记；04 W9 |

**回滚**：三个 Stage 一起 `git revert`。回滚后不再改写入时间，已经改过的消息保留新时间，仍是合法的普通消息。

## 7. 与 00 的对齐

| 00 条目 | 02 落点 |
|---|---|
| C1 送达时进历史、按写入先后排序 | D1、D2、D3、D6、Stage 1 |
| C2 两种插话 | D5；同一个登记事务覆盖主代理和子代理作用域 |
| C3 排队消息不变 | 第 4 节"不改"；新一轮用户消息只改写入时间的取法（D4） |
| C4 旧会话不改 | D10 |
| C5 立刻显示 | D7、Stage 2 |
| C6 先于 agent loop 加固；侧边对话放 improve-2 | README 轮次地图 |
| §4.1 存和定位置 | D1 至 D4、D9、Stage 1 第 1 至 3 点 |
| §4.2 未送达就结束 | D8、Stage 1 第 6 点 |
| §4.3 界面 | D7、Stage 2 |
| §4.4 不改的 | 第 4 节"不改" |
| §5 C7 至 C9 | D5、D7、Stage 2 第 5、6 点 |
