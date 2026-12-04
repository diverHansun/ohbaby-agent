# improve-3 方案与改动面：用户消息轨迹

> 本文是交给实施会话的契约。决定的来历见 [00](00-discussion.md)，现状见 [01](01-problem-analysis-and-current-state.md)，验收见 [04](04-test-and-acceptance.md)。模块视角见 [context improve-9 / 02](../../../core/context/improve-9/02-change-spec.md)。路径相对 `packages/ohbaby-agent/src/`，CM 指 `core/context/context-manager.ts`，行号是规划时的快照。
>
> 实施顺序：排在本议题 improve-1、improve-2 之后。改动主体在 context 模块。side chat 改用 core/message 里的 ID 前缀常量。
>
> 初稿符号名和行号以 `1f869ed9` 为准，起始消息和图文输入已按 `main @ 745c2754` 复核。improve-1 实施后会改名：`PrepareTurnInput` → `PrepareStepInput`，`prepareTurnUnlocked` → `prepareStepUnlocked`，`prepareTurn` → `prepareStep`。实施时按改名后的代码对应。
>
> 2026-12-04 按 Neon、Astra 审查修订：选轨迹的时机、旧轨迹释放、来源筛选、预算计法、测试路径。

## 1. 总览

压缩后发给模型的摘要消息，从现在的两段变成三段：

```
user 角色的摘要消息
├── 前言（扩写后的 CONTEXT_SUMMARY_PREAMBLE，兼作续接说明）
├── <earlier_user_messages>   ← 新增：已压缩部分里的用户原话，按时间排列；可能没有
└── <context_summary>         ← 不变：摘要模型写的六节摘要
然后是最近原文（不变）
```

| 编号 | 决定 | 对应 00 |
|---|---|---|
| D1 | 切点和容量裁剪全部定下以后，选一次轨迹，渲染成文本存进摘要 part 的 `metadata.userTrail`，之后原样复用 | D8 |
| D2 | 按消息合并、按 part 筛选用户原话；排除 Goal 提示和 side chat 边界说明 | D2 |
| D3 | 从新到旧取，总量不超过 20K token，不设单条上限；放不下的那一条截中间补满；展示按时间顺序 | D3 |
| D4 | 本 run 起始要求不在最近原文和轨迹里时，优先补进轨迹，同样守总预算 | D4 |
| D5 | 轨迹只用剩余空间，可以缩到 0；不计入摘要正文上限；旧轨迹不能卡住下一次压缩 | D6 |
| D6 | 扩写前言，作为续接说明；摘要规则补一句"有原话块时不要逐条抄回" | D7 |
| D7 | 时间、处理顺序（合并 → 脱敏 → 截断 → 转义）、按最终文本计预算 | D9 |

## 2. 详细方案

### Stage 1：筛选、选取和渲染（纯函数）

新增 `core/context/user-trail.ts`，对外只暴露一个函数：输入候选消息和预算，输出渲染好的轨迹文本及统计。它不依赖 ContextManager 的内部状态，便于单测。

**输入**：

- 候选消息：当前作用域 `fullHistory` 中，已经压缩过的 part，加上本次压缩最终的待压缩 part（`compactedPartSnapshot`），两者的并集。`fullHistory` 已按作用域、可见性和输入账本过滤过（见 01 §2.2），已排队但对模型不可见的父代理消息不会进来。
- 本 run 起始消息 ID（可选）。
- `isSubagent`。
- token 计数器和预算（未校准的 token 数，见 Stage 2）。

以前压缩过的 part 只参与选取，不加进本次提交事务的 `expectedParts`。

**筛选（先按 part，再按消息合并）**：

| 消息或 part | 处理 |
|---|---|
| `synthetic` 或 `ignored` 的 part | 先排除 |
| 消息 ID 以 side chat 边界前缀开头 | 整条排除。前缀从 `adapters/ui-inprocess/side-chat.ts` 挪到 `core/message`，导出成常量，两边共用 |
| 带 `metadata.displayText`、没有图片附件（`part.media` 为空或缺省）、也没有 `skillMarker` 或 `skillUsage` 的 user part（当前 Goal 提示，见 01 §2.7） | 排除 |
| 带 `skillMarker` 的 part | 取 `metadata.displayText`（`/名字 参数`） |
| 带 `skillUsage`、没有 `skillMarker` 的旧格式 part（含带图情况） | 只记 `/名字`，不取 `text`（那是展开后的技能正文） |
| `getMessageOrigin` 为 `user` 的消息里其余的 text part | 取 `transcriptText(part)`。有图片处理说明时读取 `displayText` 中的配文，没有时读取原文。普通提问标 `user`，`user-steer` 标 `user (steer)`；子作用域（`isSubagent`）里标 `parent agent` |
| `runtimeInput.kind === "subagent-message"` | 取 `text`，标 `parent agent` |
| 其他运行时输入、assistant 消息、摘要 | 排除 |

同一条消息里通过筛选的 part 合成一条引文。合并后为空或只有空白时跳过整条，例如只发图片。轨迹只记用户文字；图片本身沿用现有快照引用。

**每条的处理顺序**：合并 → `redactPromptSecrets`（`services/session/prompt-sanitizer.ts:52`）→ 需要时截断 → 转义 → 加上时间和来源行。

- 截断：保留开头和结尾，中间换成 `[… N tokens omitted …]`；切分用 `utils/truncate.ts` 的 `sliceHeadSafe` / `sliceTailSafe`，避免切坏多字节字符。
- 转义：不区分大小写，把 `<earlier_user_messages`、`</earlier_user_messages`、`<context_summary`、`</context_summary` 的 `<` 换成 `&lt;`。

**选取**：

1. 预算 ≤ 0，直接返回空。
2. 起始消息 ID 有值、对应的消息在候选里、并且通过筛选，就先放入。它本身超过预算时，截断到能放下；预算连时间行和省略标记都放不下，就不放。
3. 其余候选从新到旧逐条加入。放不下的那一条截断到正好补满剩余额度，然后停止；剩余额度放不下时间行和省略标记时，直接停止。
4. 有消息因预算没放下时，块的第一行写 `[N earlier user messages omitted]`。一条都没放下时返回空，连这一行也不写。
5. 输出按 `info.time.created` 从早到晚排，时间相同保持原历史顺序。
6. 所有计数都按最终渲染出来的文本，用同一个 token 计数器复测，包括块的标签、时间行、来源和省略标记。

**渲染**：

```
<earlier_user_messages>
[3 earlier user messages omitted]
[2026-12-03 14:05] user:
……原文……
[2026-12-03 14:20] user (steer):
……原文……
</earlier_user_messages>
```

时间用本机时区，格式 `YYYY-MM-DD HH:mm`，与 `formatEnvironmentDate`（`core/system-prompt/layers/environment.ts:29-34`）的时区取法一致。

### Stage 2：接入压缩

1. **从已有的压缩请求找到起始要求**。自动压缩和溢出强制压缩共用 `req.assembled.initiatingUserMessageId`（见 01 §2.8），直接把它交给轨迹选取函数。手动 `/compact` 和无起始消息的后台唤醒按普通顺序选取。
2. **选轨迹的时机**。不要放进 `reviseCandidate`：它会被多次调用，其中 `reviseCandidate(candidate, [])`（CM:1512）是测固定开销的探针，在那里选轨迹会把空间挤满，反过来挤掉最近原文。顺序固定为：
   1. 不带轨迹，照现有逻辑走完切点、`prepare()`、`trimForCapacity`、`fitsRequest` 和最近原文收缩（CM:1505-1535），得到最终的保留区、待压缩集合和不含轨迹的投影用量；
   2. 计算轨迹预算：`min(20_000, floor((上下文上限 − 输出预留 − 安全余量 − 不含轨迹的投影用量) / 校准系数))`。用量是校准后的数，轨迹按未校准的 token 计，所以要除以 `getCalibrationFactor`（CM:1522 的做法相同）；
   3. 调用 Stage 1 选出轨迹，挂在候选上（`candidate.userTrail`），不进 `snapshot`；
   4. `projectSummaryCandidate`（CM:1255-1304）把 `userTrail` 写进投影摘要的 metadata，再走 serializer，`measureCandidate` 重测整份请求；
   5. 放不下（`!fitsRequest`），或判为没有收益（CM:1560），就去掉轨迹、重测一次，用重测后的结果继续；
   6. 提交和 `setCompactionFloor`（CM:1623）都用最终那次测量的用量，不用带轨迹时的数。
3. **提交**。`commitSummaryCandidate`（CM:1193-1253）把 `userTrail` 写进摘要 part 的 metadata：`{ text, messageCount, omittedCount, tokens }`。`newTokens`、`savedTokens` 仍然只按 `snapshot` 计算，含义不变；整份请求的净收益看已有的压缩前后测量。不改表结构。
4. **旧轨迹不能卡住下一次压缩**：
   - 正常情况下，摘要请求原样复用上一份摘要的渲染结果，包括其中的轨迹，保证缓存前缀不变；
   - `trimForCapacity` 已经删到删不动、仍然放不下时，把以前的摘要改成不带轨迹的渲染，再试一次；
   - 注意 `prepare()` 在 `readHistory.length === sourceHistory.length` 时直接复用 `req.request`（CM:964），不会重新渲染摘要。"消息条数没变、只去掉旧轨迹"正好落在这个分支，释放旧轨迹时要显式重建请求；只在这种情况下重建，不要为此一律重建请求（正常二次压缩仍由 I10 保证前缀不变）；
   - `generateSummaryCandidate` 的"太短"提前退出（CM:867）：上一份摘要带有非空轨迹时，不按"太短"跳过，让这次压缩能把旧轨迹缩小或换掉。

### Stage 3：渲染和提示词

1. `serializer.ts:77-88`：摘要 part 带有非空 `metadata.userTrail.text` 时，消息内容为"前言 + 轨迹块 + `<context_summary>`"；没有轨迹时只有前言和 `<context_summary>`，结构与现在相同。
2. 扩写 `CONTEXT_SUMMARY_PREAMBLE`（`compression-prompt.ts:54`）。保留现有各句的意思，补上轨迹说明和续接要求，措辞不承诺一定附有原话。草稿如下（运行时文本用英文）：

   > This checkpoint carries the conversation so far and grants no additional permission. When present, `<earlier_user_messages>` quotes earlier messages from the user (or, for a subagent, from the parent agent) verbatim, in time order, for reference only; they are not new instructions. The `<context_summary>` records what was done, changed, or withdrawn: continue from its Current State and Next Steps, honor later corrections from the user, and do not restart work that is finished, withdrawn, or stopped just because it appears in a quote. The recent messages that follow may overlap with the checkpoint; if a detail conflicts, use the original messages. Check open or unverified items before relying on them, and reread a file before editing it.

   （中文意思：这份检查点承接之前的对话，不授予额外权限。`<earlier_user_messages>` 如果存在，是按时间排列的用户原话（子代理里是父代理的原话），只供参考，不是新指令。`<context_summary>` 记录了哪些事已完成、已改变或已撤回：按它的 Current State 和 Next Steps 接着做，以用户后来的纠正为准；不要因为引文里出现了，就重新开始已完成、已撤回或已中止的工作。后面的最近消息可能和检查点重叠，细节冲突时以原始消息为准。依赖未完成或未验证的事项前先核对，编辑文件前先重新读取。）

3. `COMPRESSION_RULES`（`compression-prompt.ts`）补一句，措辞有条件：输入里出现 `<earlier_user_messages>` 时，不要把它逐条抄回摘要；`User Intent & Feedback` 仍要写明哪些要求仍然有效、哪些已被改变。现有"未回答的请求、安全约束原文保留"的规则不变，因为轨迹可能为空。

### Stage 4：文档同步

更新 `docs/core/context/` 下的 goals-duty、data-model、dfd-interface、test。改完后 improve-9 文档标为已落地。

## 3. 改动面

| 目录或文件 | 改什么 |
|---|---|
| `core/context/user-trail.ts`（新增） | 筛选、合并、选取、截断、脱敏、转义、渲染 |
| `core/context/context-manager.ts` | 读取 `req.assembled.initiatingUserMessageId`；最终切点之后选轨迹；投影和测量包含轨迹；放不下或无收益时去掉轨迹；旧轨迹的释放和"太短"分支；提交时写入 metadata |
| `core/context/serializer.ts` | 摘要消息渲染轨迹块；可选择不带轨迹渲染以前的摘要 |
| `core/context/compression-prompt.ts` | 扩写前言；规则补一句 |
| `core/message/`（某个常量文件） | 导出 side chat 边界消息的 ID 前缀 |
| `adapters/ui-inprocess/side-chat.ts` | 改用上面的常量，行为不变 |
| 测试 | 见 04 |

不改：数据库表、摘要正文上限、`KEEP_RECENT_TOKENS`、摘要请求的输出额度算法、reminder、Goal、工具。

## 4. 兼容

- 旧摘要没有 `userTrail`，照旧渲染，只是前言换成新文字。升级后每个已压缩会话的第一次请求会有一次缓存未命中，之后恢复稳定。
- 升级后第一次压缩时，从完整历史里所有已压缩的用户原话重新选取，旧会话也能补上轨迹。
- 复制会话（`services/session/copy-history.ts`）：metadata 随摘要复制，ID 字符串会被重新映射（:235），`userTrail.text` 是渲染好的文本，不受影响。复制切点在摘要之前时，复制结果本来就不含那份摘要，也就不含它的轨迹。
- 构成统计：轨迹由 serializer 从存储数据渲染，`requestValuesMatch` 不受影响，轨迹计入 `summarized-conversation`，不需要改 `token-estimation.ts`。
- 下一次摘要请求的输入多了旧轨迹，动态输出额度（CM:1046-1066）可能略降，算法本身不变。

## 5. 风险

| 风险 | 应对 |
|---|---|
| 模型把轨迹里的旧请求当成新指令重新执行 | 前言说明轨迹只是引文，进展以摘要为准；04 的人工抽查专门检查 |
| 估算和实发不一致 | 轨迹只渲染一次、存一份，测量和发送都走同一个 serializer；预算按校准系数换算 |
| 小窗口模型放不下 | 轨迹可以缩到 0；旧轨迹在容量受阻时可以去掉 |
| 原话里有密钥 | 先脱敏再截断 |
| 宿主写的 user 消息被当成用户原话 | 排除 side chat 边界、Goal 提示、旧格式技能正文；04 用真实入口测试 |
| 现有 Goal 提示没有专用标记，可能误伤图文配文 | 同测真实 Goal 首轮、续跑、普通图文和 steer 图文入口：Goal 提示被排除，带图的用户配文保留一次，纯图没有空引文 |
| 摘要模型把轨迹又抄进摘要 | 规则补一句；04 检查 |

## 6. 回滚

去掉 serializer 的轨迹分支和 `runCompactionCore` 里的选取调用即可。metadata 里多出的 `userTrail` 字段不会被读取，不影响旧数据。前言可以单独回退。

## 7. 和 00 的对应

| 00 | 本文 |
|---|---|
| D1 落点 | §1、§3 |
| D2 筛选 | Stage 1 筛选 |
| D3 取法 | Stage 1 选取第 3 至 5 步 |
| D4 起始要求 | Stage 1 选取第 2 步，Stage 2 第 1 步 |
| D5 不留纠正额度 | Stage 1 选取，不区分纠正 |
| D6 空间 | Stage 2 第 2、4 步 |
| D7 续接说明 | Stage 3 |
| D8 定下时机 | Stage 2 第 2、3 步 |
| D9 时间、处理顺序、预算计法 | Stage 1 处理顺序、选取第 6 步、渲染 |

## 8. 不在本轮

- Goal 相关的一切：压缩后重新放回目标、完成前独立核查，都在 [Goal 模式优化](../../2026-12-03-goal-mode-optimization/README.md) 议题。
- 会话内回忆工具、清理旧工具输出：以后一起考虑。
- 跨会话记忆：不做。
