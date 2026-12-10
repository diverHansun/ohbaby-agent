# Context 模块：架构

当前契约已同步 [Compact 议题第 5 批](../../problem-lists/2026-10-10-compact-cache-and-tool-output/improve-5/02-optimization-plan-and-change-scope.md)（2026-10-13）。测试范围见[本批测试与验收标准](../../problem-lists/2026-10-10-compact-cache-and-tool-output/improve-5/04-test-and-acceptance.md)，实际结果见[本批验收](../../problem-lists/2026-10-10-compact-cache-and-tool-output/improve-5/05-implementation-acceptance.md)。文末先前批次章节仅保留历史设计；与当前正文冲突时，以当前正文为准。

本文描述 Context 的当前结构、依赖方向和 improve-4～5 联合回归的目标边界。目标不是把 `ContextManager` 机械拆成很多类，而是让请求投影、策略、持久化与观测之间的数据流单向且可验证。

## 一、架构总览

```text
UI / CLI / Subagent Host
          │ accepted prompt / manual compact
          ▼
Prompt Scheduler + Lifecycle
          │ resolved tools + run snapshot + scoped identity
          ▼
┌──────────────────────────────────────────────────────────────┐
│ Context core                                                 │
│                                                              │
│ assemble → project → measure → decide rung → compact →       │
│ re-project → PreparedModelRequest                            │
└──────────────────────────────────────────────────────────────┘
   │ read/write         │ summary candidate       │ observe
   ▼                    ▼                         ▼
Message port       ContextLLMClient               Bus
   │                    │
   ▼                    ▼
in-memory / SQLite   Provider adapter
```

### 灵魂数据流

```text
durable truth
  Message + Part + compacted metadata
          ↓
scoped active history
          ↓
run snapshot + dynamic request inputs + step-local tool definitions
          ↓
canonical model projection
          ↓
PreparedModelRequest { messages, tools, settings?, inputIds? }
          ├─→ wire heuristic / ContextUsage
          ├─→ final attribution / ContextOccupancyComposition?
          └─→ Lifecycle provider request
                  ↓
             TokenUsage/cache observation
                  ↓
          scoped calibration + UI projection
```

依赖只能沿这条数据流前进。UI tracker、Context event 或 Provider usage 都不能反向成为 durable history 的事实源。

## 二、当前内部结构

```text
packages/ohbaby-agent/src/core/context/
├── context-manager.ts           # 编排、纯策略入口、scoped ephemeral state
├── types.ts                     # ports、请求/usage/结果值对象
├── constants.ts                 # 当前阈值与保护预算
├── compaction-policy.ts         # 触发策略、完整组与固定尾段切点
├── serializer.ts                # durable history → ModelMessage
├── failed-history.ts            # 失败正文/事实选择，普通请求与摘要共用
├── serialization.ts             # 可读历史评分与诊断（非摘要发送源）
├── token-estimation.ts          # messages + tools wire heuristic
├── summary.ts                   # summary 识别/分区
├── filters.ts                   # active durable part 判定
├── compression-prompt.ts        # summary prompt
├── file-ops.ts                  # summary 的文件操作事实投影
├── events.ts                    # Context event catalog
├── scoped-exclusive-lane.ts     # session/scope durable mutation 排队
├── context-window-usage.ts      # primary UI window projection/tracker
├── tool-metadata-projection.ts  # tool metadata 的模型投影
└── *.test.ts                    # unit/contract/integration/real gates
```

旧文档中的 `context-assembler.ts`、`context-compressor.ts`、`context-pruner.ts` 和 `__tests__/` 布局不存在，不能作为实现或评审依据。

## 三、稳定边界与变化原因

| 边界 | 隐藏的变化 | 当前形态 | 约束 |
|---|---|---|---|
| Request projection | durable/UI/provider message shape | serializer + tool metadata projection | 不写 store、不调 Provider |
| Compaction policy | threshold、容量压力、成功占用地板 | `decideCompactionRung()` + scoped floor | 纯决策与进程内状态分开；无次数帽或 thrash lock |
| Summary candidate | 读取／保留／遗漏集合、模式 A/B、两次实际请求额度 | `ContextLLMClient` + candidate functions | 候选不是提交事实 |
| Durable commit | summary、成功 requests、metadata 与 compacted marks | `MessageManager.commitCompaction()` + store transaction | 一次原子提交；事件在提交后发布 |
| Scoped coordinator | auto/manual/prompt mutation order | per-scope exclusive lane + pre-commit snapshot check | key=`sessionId+scope`，异 scope 并发 |
| Observation | progress/window/cache event | Bus + tracker | 不回滚、不重放 durable truth |

这里应用 SRP 的尺度是“独立变化原因”，不是“一函数一类”。只有测试证明变化需要独立替换时才抽窄端口。

## 四、请求身份与快照

### 4.1 Run snapshot

`AgentRunPromptSnapshot { systemPrompt, environment? }` 在 initiating turn 创建，在同一 run 内保持稳定。每一步由[指令服务](../../services/instructions/dfd-interface.md)读取当前文件。内容变化时在用户侧追加完整快照，同一 run 内的下一次请求即可生效。

### 4.2 Prepared request

`PreparedModelRequest` 固定同一次请求的模型输入、设置与输入归属：

```typescript
interface PreparedModelRequest {
  readonly settings?: PreparedRequestSettings
  readonly inputIds?: readonly string[]
  readonly messages: readonly ModelMessage[]
  readonly tools: readonly ModelToolDefinition[] | undefined
}
```

- `messages` 已包含 system、active history、active reasoning 和 `tailDirectives`。
- `tools` 是当次已解析、已排序、已做 permission/admission 的 schema 快照。
- `onRequestMeasured` 接收 detached/frozen 请求；Provider 发送同一快照。
- final-step 从完整 tool set 派生 system tool names，但发送的 `tools` 为 `[]`。
- `settings` 固定已解析 model、temperature、reasoning 与 maxTokens；`inputIds` 固定本请求纳入的 run 输入。摘要从同一普通请求完整历史投影分叉，继承 system/tools/settings 与模型可见历史，追加 user 指令并覆盖摘要输出预算；模式 A 必要时只裁请求副本中的较老完整组，不改普通请求快照或重建 transcript。

### 4.3 Tools 不进入 AssembledContext

工具属于 request/epoch，而不是 session history。Lifecycle 与 static/manual composition 各自解析一次工具集合，再把 names/schemas 交给 Context；Context 不依赖 ToolScheduler 或 MCP registry。

## 五、预算与 compaction ladder

每次准备压缩时，`compactionBudget` 使用本次模型窗口 W、普通请求的实际最大输出 O 和安全余量 M（默认 1,024 tokens）。去掉历史的普通请求仍包含系统提示、工具、提醒和本次受保护输入，其校准后估算为 F。若去掉受保护输入后的固定开销仍大于普通输入预算，准备步骤直接返回窗口太小的错误，运行以不可重试的 `context_overflow` 结束。单次输入超限仍使用原有的输入容量错误。

```text
ordinaryInputBudget = W - O - M
A = max(0, ordinaryInputBudget - F)
q = floor(A / 4)
```

`getContextUsage()` 优先采用 `TokenCounter.getBudget()`。普通请求的 `usageRatio` 为当前输入除以普通输入预算，`remainingInput` 为预算剩余空间。压缩的 0.90 阈值按完整窗口占用率计算。

摘要总输出 S 同时容纳思考和正文，并受 O 限制。

| 思考设置 | S |
|---|---|
| 关闭 | `min(O, 16384)` |
| effort、binary、service-default，无固定预算 | `min(O, 32768)` |
| 固定预算 B | `min(O, B + 16384)`，若 `S − B < 1024` 则明确失败 |

正文目标为 `min(16384, q, S − B)`，无固定预算时 B 取零。提示词从该目标扣除宿主必须追加的图片路径和遗漏说明。含宿主文字的最终正文硬上限为 16,384 tokens。尾段目标为 `min(20000, q)`，从最近一组向前保留完整组，并始终保护最近一组和未闭合依赖。

```text
lookahead = min(O, bodyTarget)
summaryInputBudget = W - S - M
capacityPressure = ordinaryInput > ordinaryInputBudget
                || summaryInput + lookahead >= summaryInputBudget
```

普通输入等于预算时可以发送。第二个条件在等号处触发。`summaryInput` 包含普通请求和追加的摘要指令。自动压缩还会在完整窗口占用率达到 0.90 时触发。成功后按 scope 记录绝对占用地板，容量条件相同且占用未增长时跳过自动压缩。容量变化重新判断，手动和强制压缩可越过地板。

模式 A 按摘要请求自身的输入预算复核。超窗时先从请求副本释放旧摘要引文，再按需移除最旧的可裁完整组。原件保存在库中。全部活动旧摘要进入单滚动摘要，传输重试与 provider overflow 恢复共用最多两次实际请求。

模式 B 用原切点投影完整普通请求。如果文件列表使正文超限、请求超窗或抵消节省的空间，可以整块省略展示文字；结构化文件列表和省略标记仍随摘要保存。若完整请求仍超窗，则压缩失败。提交要求普通请求可发送且占用严格下降。

旧用户引文优先保留起始请求。预算取 20,000、`floor(A / 8)` 和「压缩后距最近触发线的余量减去 lookahead」三者中的最小值。尾段和引文选择前均换算为选择器的计量单位。回填引文后复核完整请求，超窗或失去净收益时采用无引文候选。普通请求发生 provider overflow 时，每个模型步骤最多强制恢复一次。

## 六、主/子代理 scope

内部统一使用 `scopedSessionKey({ sessionId, contextScopeId })`：

- primary：`contextScopeId === undefined`，归一为 primary key；
- subagent：显式 child scope；
- calibration、compaction floor 和 mutation lane 都使用同一 key；
- `disposeScope()` 只清一个 child，`disposeSession()` 清全部；
- public static window 查询没有可信 child identity，因此 child session 返回 unavailable，不聚合 sibling 数据。

## 七、并发与恢复

同一 `ContextManager` 内使用 per-scope 排队；store 事务内的 message/part 快照前置条件与 atomic commit 覆盖跨 manager 竞态和 crash consistency：

1. 后端先为手动 compact 取得空闲独占资格，活跃 run、重复压缩和运行时切换立即返回 busy。已接纳操作的 Context mutation 共用同 scope exclusive lane；异 scope 保持并发。
2. logical compaction 从 snapshot 到 terminal 持有 scope lease；`prepareStep()` 内部直接执行 compaction core，不重复进入 lane，因此不会嵌套死锁。
3. candidate await 后把精确退场 Part 和相关完整 Message/parts 快照交给 `commitCompaction()`；store 在任何写入前深比较当前值。退场快照或相关工具组追加、修改、删除时冲突失败，返回 `failed` 并重读最新 view；新建独立输入消息不使候选失效。
4. failpoint 已证明旧的 summary/mark 多步写存在部分终态窗口；当前由窄的 `commitCompaction()` 端口修复，SQLite 使用 `BEGIN IMMEDIATE`，in-memory 在写前完整校验，不做 catch-only rollback。子进程在首个 part update 后被 `SIGKILL` 的 reopen 测试确认 SQLite 会回滚整个未提交事务。
5. 新摘要正文、成功请求 records、遗漏 metadata 与精确退场 marks 同事务提交。未读且未原样保留的 part IDs 标为 `summary-capacity` 遗漏；失败、Stop、冲突都不应用候选。abort signal 贯通到排队放行后的 store 写入口；事务完成后到达的 Stop 不撤销或误报已提交成功。

手动准入的互斥边界是 canonical workspace 对应的唯一 backend/runtime owner。正常 daemon 由 InstanceStore 保持该边界，不同工作区可共用数据库；独立构造多个同工作区 persistent backend 时，本地 session 锁与账本读取不提供跨 owner 原子准入保证。store 的提交冲突检查仍保护原子性，但不替代准入互斥。

## 八、事件与 UI projection

- 所有 Context event 具有 session/scope identity；primary wire payload 可省略 scope，但消费者归一为 primary。
- compaction progress/terminal event 具有 `attemptId`，每个 accepted attempt 只有一个 terminal outcome。
- summary progress 每次 Provider attempt 继续观测 `attempt/estimatedHistoryTokens`；token 值来自正式 history 投影的 heuristic，不含固定请求开销，不记录 message 正文或额外通用状态。
- durable commit 先于 success event；subscriber 错误不得回滚已提交状态。
- primary UI 只消费 `UiContextWindowUsage` tracker；child scope 不显示 session-only 聚合的伪精确窗口。
- `ContextUsage` 继续只承载窗口控制总量；七类 `ContextOccupancyComposition` 是最终 `PreparedStep` 的 optional 解释字段，不参与 compaction 决策。
- composition 只从 compaction 后的最终 context、实际 request 与同一步 definitions 计算一次；重建 messages 与 final request 不一致或缺少非空 tool schema provenance 时省略整份 composition，不猜来源。
- `context:prepared` 的 `usage + composition?` 经 worker 进入 stream bridge：raw event 分支更新 primary UI tracker，run-event-source 分支重建 LifecycleEvent；total-only 更新整对象覆盖并清旧 composition。
- Web 顶栏和 Web `/status` 可解释七类；TUI footer 与 TUI `/status` 的 Context 行仍只显示总量。Provider cache 是独立事实，不进入 composition；Web/TUI `/status` 通过独立 `promptCacheUsage` 投影在 Context 后显示 session 累计命中率，可信 Step 的纳入规则见 [Responses migration improve-5](../../problem-lists/2026-09-11-llm-sdk-and-responses-migration/improve-5/02-optimization-plan-and-change-scope.md)，历史设计见 [session-cache-hit](../../problem-lists/2026-08-27-session-cache-hit/README.md)。
- resume/replay 不重新发布历史 observable event，也不重新调用 LLM。

## 九、架构取舍

| 决策 | 选择 | 放弃/代价 |
|---|---|---|
| Context 存储范式 | 继续使用 MessageStore + 窄端口 | 不获得全量 event sourcing 的统一 replay，但避免高迁移复杂度 |
| Compaction 修复 | `commitCompaction()` atomic port | 不增加 durable marker；当前 SQLite/in-memory 都能提供原子边界 |
| 并发控制 | per-scope lane + atomic message/part snapshot precondition | 底层 Context mutation 按 scope 串行，手动请求在外层遇忙拒绝；跨 manager 冲突失败，不增加全局锁或持久化 revision |
| 项目／全局说明 | 每步收集 user 侧 instructions reminder，与本会话活跃历史中的 key 比较 | 变更随当前请求追加，既有 system 和历史前缀保持稳定 |
| Provider window | 声明 budget + calibration + bounded recovery | 不持久化 observed adaptive ceiling |

这些决策优先正确性、可靠性和隔离性；复杂度必须由可复现失败证据挣得。

## 迁移 improve-6 的计量与摘要边界（历史记录）

Context 直接选择 `ModelMessage`／扁平工具定义作为计量材料，不再转换为内部旧 Chat 形状。原生状态中的可读推理仍按文本估算，含不透明推理数据时才额外加一次既有 token 代理值；密文和签名不按字符计数；分类来源核对包含完整原生状态。七类分桶是未校准的解释值。

摘要客户端等待流耗尽并要求正常 `stop` 与非空文本。摘要专用序列化补足工具名称、输入、状态与结果；普通历史评分不变。overflow progress 的 `estimatedHistoryTokens` 仍是可读历史评分，不代表完整摘要请求。

## improve-7：失败历史的请求、摘要与计量（历史记录）

`failed-history.ts` 是纯选择函数，不写持久化、不新增历史系统。普通请求和实际摘要（`includeToolContext: true`）共用它：可靠截断、过滤、已知断流可用 active 可见正文加说明；取消只有持久化事实；未知失败为空。所有失败协议消息的 native、推理和未完成工具均不回放。

合成中断事实由 Lifecycle 在原 assistant 上保存。已接受工具步骤的事实单独置于调用/结果之后，不混入 native 正文。退休以现有 Part compacted 标记为准，不能每次从错误枚举重新产生没有载体的事实。

计量使用同一请求投影；失败回复的派生说明与正文整体计入 conversation 一次。scoped assemble 仍负责主/子隔离。默认 readable scoring、选段、prune、低收益锁和 95% 触发策略保持不变。

## Compact 议题 improve-3：重试与 records 所有权（历史记录）

`ContextManager` 是摘要重试的唯一 owner，至多两次实际 Provider 请求；summary client 关闭流层重试，OpenAI Chat、Responses 与 Anthropic SDK 均设置 `maxRetries: 0`。只对 transient transport／可重试 HTTP 错误使用同一 prepared 输入重试；overflow、abort、空白、length、工具调用、协议不完整直接结束。

summary client 返回 `SummaryRequestResult { text, summaryMessageId, requests }`；`SummaryRequestRecord` 属于 compaction／预分配摘要消息，不伪造 runId/step。成功结果返回 records，未应用记录作日志观测，本批不持久化摘要 records 或新增统计消费者。既有 summary + marks 原子提交保持；第 4 批再处理 records 的持久化归属、尾段和终止策略。mask 的普通／摘要一致投影本批保留，第 5 批再清理。
