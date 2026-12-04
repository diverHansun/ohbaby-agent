# improve-3 现状与问题：压缩时用户原话怎么丢的

> 初稿基线为 `1f869ed9`，起始消息和图文输入已按 `main @ 745c2754` 复核。路径相对 `packages/ohbaby-agent/src/`，以 `tests/` 开头的相对仓库根目录。CM 指 `core/context/context-manager.ts`。行号是规划时的快照。

## 1. 问题

| 编号 | 问题 | 表现 |
|---|---|---|
| P1 | 压缩只按 token 切，不看消息是谁说的 | 最近原文以外的用户原话全部交给摘要模型转述，原文不再发给模型 |
| P2 | 本 run 起始要求可能被切掉 | 一个 run 跑得够久、中途压缩，起始要求只剩摘要里的转述 |
| P3 | 连续压缩时转述会越来越走样 | 第二次压缩把第一份摘要再摘要一遍，原话离模型越来越远 |
| P4 | 压缩请求已有 `initiatingUserMessageId`，还没有用它保留起始原话 | 切点以前的起始要求没有优先位置 |

用户的原则见 [00 §1](00-discussion.md)。

## 2. 现状：压缩链路

### 2.1 切点

- 常量：`core/context/constants.ts` 中 `KEEP_RECENT_TOKENS = 20_000`、`SUMMARY_BODY_TOKENS = 16_384`、阈值 0.9。
- 分组（`core/context/compaction-policy.ts:107-127` `historyGroups`）：
  - 每条 assistant 消息开一组；
  - 来源是 user 的消息开一组，steer 也算 user；
  - 其他运行时输入和合成输入并进前一组。
- 切点（`compaction-policy.ts:140-198` `findCutPoint`）：
  - 从新到旧按组累加，不超过 `KEEP_RECENT_TOKENS`，最新一组总是保留；
  - 有未完成工具依赖的组会把切点往前拉。
- 切点在 `generateSummaryCandidate`（CM:855-866）里计算。

这里的"组"是压缩用的切分单位，不是正式的 turn。steer 会开一个压缩组，这不影响"steer 不参与 turn 划分"的结论，本轮不改分组。

**结论**：切点和"这条是不是用户原话"无关。用户原话落在切点之前，就进入待压缩集合（CM:788-832 `reviseCandidate`）。

### 2.2 摘要怎么存、怎么发

- 存储（CM:1193-1253 `commitSummaryCandidate` → `core/message/manager.ts:261-305`）：
  - 摘要存成一条 assistant 消息，只有一个 text part：`synthetic: true`，`metadata.kind = "context-summary"`；
  - metadata 里另有 `compactionId`、`keptIds`、`omittedPartIds` 等字段；
  - 被压缩的 part 只打上 `time.compacted`，原文仍在库里。
- 重组（CM:614-641 `assembleFromRawHistory`）：
  - `history` 去掉已压缩的 part，并把所有摘要移到最前；
  - `fullHistory` 是完整原始历史，包含已压缩的 part（`core/context/types.ts:82` 的注释）。它已经按作用域和可见性过滤过：排除已撤回的历史，精确匹配 `contextScopeId`（`core/message/database-store.ts:151-160`），运行时消息再按输入账本过滤（`runtime/prompt-scheduler/current-run-inputs.ts:568-585`）。已排队、但还没对模型可见的父代理消息不在里面。
- 发送（`core/context/serializer.ts:77-88`）：摘要渲染成一条 user 消息，内容是 `CONTEXT_SUMMARY_PREAMBLE`（`core/context/compression-prompt.ts:54`）加 `<context_summary>`。

**结论**：已压缩的原话在 `fullHistory` 里拿得到，不用改表就能派生轨迹。

### 2.3 第二次压缩

- 上一份摘要排在 `history` 最前，会跟着进摘要请求；压缩规则要求合并上一份摘要（`compression-prompt.ts:36`）。
- `reviseCandidate` 总把旧摘要放进待压缩集合（CM:797）。
- 第一次压缩掉的原话只在 `fullHistory` 里，摘要模型看不到。

### 2.4 容量检查

- 全部基于 `assembled.history`，不用 `fullHistory`：
  - `runCompactionCore`（CM:1394）；
  - `fitsRequest`（CM:765-775）；
  - `projectSummaryCandidate`（CM:1255-1304）：在当前历史上打标、追加一条只带 `kind: "context-summary"` 的投影摘要，再重组一次；
  - `measureCandidate`（CM:1486-1504）。
- 放不下时，把保留区重新切到 `min(KEEP_RECENT, 可用空间)`（CM:1506-1535）。
- 摘要正文超过 16384，或仍然放不下，就判压缩失败（CM:1536-1559）。
- 压缩后不比压缩前小，判为没有收益（CM:1560）。

**结论**：

- 轨迹必须算进候选测量，否则估算和实发对不上。
- 轨迹只要不放进摘要正文 `snapshot`，就不会碰到 16384 的检查。

### 2.5 摘要请求的输出额度

- 基础额度由 `prepare()`（CM:951-981）按 `16384 − 宿主附加文本` 计算。
- 2026-12-02 的扩展（提交 `c88b1f63`，CM:1046-1066）按摘要请求的输入大小算，最多 64K，只在官方 Responses 的特定模型和高思考档生效。

**结论**：额度算法不变。但上一次留下的轨迹会随旧摘要进入下一次摘要请求，输入变长后，动态算出的输出额度可能略降。

### 2.5.1 旧轨迹会不会卡住下一次压缩

- `trimForCapacity`（CM:982-1041）只从普通消息里删组，不动摘要（CM:1010）。如果旧轨迹占满了空间，又没有足够的普通消息可删，程序会在生成新候选之前就失败。
- `generateSummaryCandidate` 有一个提前退出的分支（CM:867）：普通历史全在 20K 内、只有一份旧摘要时，判为"太短"直接跳过。这时旧轨迹也没有机会被缩小。

**结论**：方案要允许压缩在容量受阻时去掉旧轨迹，并且覆盖这个提前退出的分支。

### 2.6 上下文构成统计

- `core/context/token-estimation.ts:94-197` `estimateContextOccupancyComposition` 会用 `serializeForLlm(history)` 重算一遍，再和实际请求逐字比较（`:323` `requestValuesMatch`），对不上就返回 `undefined`，UI 的构成条随之消失。
- 摘要 part 计入 `summarized-conversation` 桶。

**结论**：轨迹必须由 serializer 从存储的数据渲染，不能在组装请求时临时插入。这样它会自然计入 `summarized-conversation`。

### 2.7 用户原话怎么认

| 判断依据 | 位置 |
|---|---|
| `info.runtimeInput.kind`：`user-steer`、`background-task-result`、`subagent-result`、`subagent-status`、`subagent-message` | `core/message/types.ts:62-72` |
| `getMessageOrigin`：`user-steer` 算 user，其他运行时输入算 runtime | `core/message/origin.ts:62-76` |
| 合成 part 的种类：reminder `system-reminder:v1`、技能正文 `skill-body:v1`、模型上下文 `model-context:runtime:v1`、摘要 `context-summary`、中断 `lifecycle-interruption` | `origin.ts:6-12, 78-106`，`core/message/interruption.ts:58-65` |
| 斜杠技能：用户 part 的 `text` 只有参数，`metadata.displayText` 是完整的 `/名字 参数`，带 `skillMarker` | `skill/slash-expansion.ts:27-38` |
| `ignored` part：serializer 会跳过，目前没有代码设置它 | `core/message/types.ts:151`，`serializer.ts:232-235` |
| 图片引用放在用户 text part 的 `media` 里。宿主追加图片处理说明时，原配文保存在 `metadata.displayText` | `services/prompt-images.ts:76-97`；普通提交见 `adapters/ui-inprocess.ts:5149`，steer 见 `runtime/prompt-scheduler/current-run-inputs.ts:487` |

**斜杠技能的两种格式**（`skill/slash-expansion.ts:21-38`，`skill/usage.ts:63-71`）：

- 新格式：一个合成的技能正文 part，加一个用户 part，用户 part 带 `displayText`（完整的 `/名字 参数`）和 `skillMarker`。
- 旧格式（`legacySlashBody`）：只有一个 part，技能标记是 `metadata.skillUsage`（只有技能名）。`text` 是客户端展开后的技能正文；若还附带有处理说明的图片，也可能出现 `displayText`。这种消息一律只取技能名。

**side chat 的边界说明**（`adapters/ui-inprocess/side-chat.ts:167-205`）：

- 开一个 side chat 时，宿主会写一条普通 user 消息说明边界，没有 `synthetic`、`runtimeInput` 或 `displayText`，正文可能带主会话里的请求。
- 它唯一的特征是消息 ID：前缀是 `message_-side_`。会话数据里也记着 `sideChat.boundaryMessageId`，但 context 模块读不到会话数据。

**Goal 提示**：

- 首轮和续跑提示都存成普通 user 消息，只有一个 text part，`metadata.displayText` 是目标原文或 `Goal auto-continue (turn N)`（`goals/service.ts:231-245`，`adapters/ui-inprocess.ts:2030`，`core/agents/runner.ts:93-99`）。
- 消息上没有专门的 Goal 标记。
- 普通提问和 steer 附带图片时也可能写入 `displayText`。现有 Goal 提示没有图片引用，也没有 `skillMarker` 或 `skillUsage`。这几个条件要和 `displayText` 一起判断。图文消息用 `transcriptText(part)` 取用户配文；它会保留空字符串，避免误把宿主说明当成用户的话（`core/message/origin.ts:34-37`）。图片快照已有压缩保留路径（CM:797-832）。
- 已有的 `adapters/goal-context.integration.test.ts:300-316` 走真实入口，验证了首轮和续跑提示落库后的字段。`tests/integration/goals/goal-compact.integration.test.ts:179` 手写 Goal 提示，没有写 `displayText`，不能用来证明排除规则。

**子代理**：

- 子作用域的首条任务是普通 user 消息，没有任何标记（`agents/subagent-host.ts:1899-1910`）。
- `adapters/ui-inprocess/subagent-compaction-history.integration.test.ts:169-215` 直接调用 `messages.commitCompaction` 手造摘要，没有经过 ContextManager。
- 父代理后来发的消息是 `subagent-message`（`agents/subagents/execution-message-channel.ts:152-166`）。
- 压缩请求里有 `isSubagent`（CM:136-153）。

### 2.8 本 run 起始要求

- lifecycle 创建 run 的提示快照时已放入 `initiatingUserMessageId`（`core/lifecycle/lifecycle.ts:654`，CM:719）。组装当前上下文时从快照取出 ID（CM:674）。
- 自动压缩请求携带组装好的上下文（CM:1945），现有压缩代码已读取 `req.assembled.initiatingUserMessageId`（CM:1430）。溢出强制压缩复用同一份步骤输入（`core/lifecycle/lifecycle.ts:845`）。选取轨迹可直接读取这个 ID。
- 起始消息写入时没有 `info.runId`（`core/agents/runner.ts:81-91`），所以不能靠 runId 反查。
- 后台结果唤醒的 run 传的是空提示（`adapters/ui-runtime/composition.ts:1778-1780`），没有起始消息。

### 2.9 三种压缩入口

手动 `/compact`（CM:1962 → 1675）、自动（CM:1989 → 1814 → 1871）、溢出强制（同一路径，`force: true`），都走 `runCompaction`（CM:1637）。

### 2.10 脱敏和时间

- `redactPromptSecrets`（`services/session/prompt-sanitizer.ts:52-66`）靠 `password=` 这类前缀匹配，只作用在摘要正文上（`adapters/ui-runtime/prompt-context.ts:162`）。原样保留的轨迹不经过它。
- `info.time.created` 是毫秒时间戳（`core/message/types.ts:52-56`）。
- 现有的模型可见日期用本地时区、只到日（`core/system-prompt/layers/environment.ts:29-34`）。

## 3. 参考项目

详见 [03](03-reference-projects.md)。codex、kimi-code 都在压缩后原样保留最近约 20K 的用户消息，opencode 是 15K，pi 对切开的 turn 单独做"Original Request"摘要。kimi-code 的提交 `f12d59e089` 修过"压缩后接错请求"。

## 4. SWE 角度

| 角度 | 判断 |
|---|---|
| 在出问题的地方修 | 原话只在压缩这一处丢，就在压缩这一处补，不在 loop 里加回顾 |
| 单一数据来源 | 轨迹从原始消息派生，选一次、存一份、到处复用，避免估算和实发各算各的 |
| 确定性 | 由宿主按规则选取，不靠摘要模型转述 |
| 可逆 | 只增加 metadata 字段和渲染分支；没有轨迹的旧摘要照旧渲染 |
| 简单 | 不新增表、工具、提醒或配置项 |

## 5. 对旧决定的修订

[压缩摘要质量](../../2026-12-01-compact-summary-quality/README.md) 议题把"原样保留用户原话"列为不做。当时关注的是摘要质量，原话保留不在那一轮的范围内。那一轮 improve-1 的 R10 否决的是"下一步引用最近原文"，"摘要里不逐条列出所有用户消息"是另一条决定，两者都限制摘要模型的输出。本轮的问题来自长 run 中途压缩丢失要求，用户明确要求"必须记住"。轨迹不占摘要正文，也不改摘要格式，那一轮的验收不受影响。
