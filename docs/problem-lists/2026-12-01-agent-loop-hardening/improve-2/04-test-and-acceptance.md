# 测试与验收

> 本文是实施完成后的验收契约，对应 [02](02-optimization-plan-and-change-scope.md) 的三个 Stage。测试按仓库现有分类放置：单元测试用 `*.unit.test.ts`，集成测试用 `*.integration.test.ts`，contract 测试用 `*.contract.test.ts`；`pnpm test` 跑全部不带 `.e2e` 后缀的测试，验收以它为准。全仓搜索用 `git grep`，避开 `dist/`。
>
> 下文 A、B、C 指 00 §2 的三种截断。断言里的文案以 00 给出的英文原文为准。假模型用现有 lifecycle 测试里的写法，按步返回指定的 `finishReason`、正文和工具调用快照。2026-12-04 按"统一续写"重写（00 §1.1）。

## 1. 测试范围

| 类型 | 覆盖什么 |
|---|---|
| 单元测试 | LLM 适配层的停止原因映射和用量；serializer 的三种派生通知；lifecycle 的统一分支、连续计数、最后一步、失败文字；子代理输出拼装 |
| 集成测试 | 真实 `ContextManager` + `Lifecycle` 下，通知和插话在请求里的顺序、压缩后的表现、重启回放；各类 agent 入口都走同一规则；子代理结果交回主代理；Goal 不受专门处理 |
| contract 测试 | SDK 新字段、server 协议 schema |
| 改写现有测试 | 01 §8 列出的"截断即失败"断言 |
| 人工检查 | 一次真实的截断会话 |

## 2. 关键场景

### 2.1 Stage 1：上下文溢出

| ID | 场景 | 期望 |
|---|---|---|
| L1 | Anthropic 成功流明确报告生成中填满窗口 | 接受完整终态，保存原始停止原因和实际 usage 一次；单有中间帧、随后断流时沿用断流处理 |
| L2 | 有较早历史可压缩。步骤 4 写出“甲”填满窗口，步骤 5 正常返回“乙” | 正文“甲”先落库，再强制压缩一次。实际续写请求保留“甲”和紧随其后的一条通知；只发一次续写，最终交付“甲乙”。重新打开 SQLite，各步原文分别为“甲”和“乙”，原生协议校验通过 |
| L3 | 输入被拒绝，强制压缩后重试仍被拒绝 | 重试属于同一逻辑步，只压缩一次；没有续写通知，最终为 `context_overflow`。两次请求的已知用量分别只计一次，无回执时不推算 |
| L4 | Chat 兼容流以明确的窗口停止原因结束，用量在后续 `choices: []` 帧到达 | 合并尾帧用量后按 L2 处理；没有提前抛错或漏计 |
| L5 | Anthropic `max_tokens`、Chat `length`、Responses `max_output_tokens` | 按普通输出截断续写。容量充足时不强制压缩 |
| L6 | 输入过长被拒绝一次，压缩后成功 | 同一逻辑步、同一批已取输入，有一次重试，没有截断通知。run 与 Goal 只计真实报告的用量 |
| L7 | 成功流填满窗口，分别返回半截工具参数、空白或仅思考 | 工具执行次数为零。能续写时先压缩，分别发 B 或 C 通知；工具只有在后一步完整重发并正常通过检查后才可执行 |
| L8 | 普通输出截断、生成中填满窗口、普通输出截断连续发生；另测窗口停止发生在最后一步 | 共用次数，第三次或最后一步直接停止，不再压缩、续写或派生下一条通知。用户 Stop 优先 |
| L9 | 半篇已落库，下一步无历史可以压缩、摘要生成失败，或已强制压缩的续写请求仍被拒绝 | 保留实际的超窗或压缩失败原因；原半篇可回看。用子代理跑同一场景，主代理在现有完成通知中收到错误及已保存的正文各一次，没有额外的重试循环 |
| L10 | 满窗后已为续写压缩一次。分别模拟发送前重新登记输入、发送后遇到可重试的网络错误，再完成同一个逻辑步 | 强制压缩只发生一次。重发的请求中只有一份前文和一条续写通知；最终交付的前文也只出现一次。每份实际收到的用量回执只结算一次 |

### 2.2 Stage 2a：回放（单元，serializer）

| ID | 历史 | 期望 |
|---|---|---|
| S1 | 一条 A 消息（`kind: "text"`） | 投影为：助手消息（带"不完整"前缀的正文）+ 一条 user 消息，`<system-reminder>` 包着 00 §3.2 的 A 通知 |
| S2 | 一条 B 消息，`toolNames: ["write", "edit"]` | 助手消息 + B 通知，列出 `write`、`edit` |
| S3 | B 消息的工具名有一个为空字符串，另一个含 `<`、`>` 等需要转义的字符 | 空名字写成 `one unnamed tool call`；其余名字经 `escapeReminderValue` 转义 |
| S4 | 两条 C 消息：（a）只有思考、没有正文；（b）正文只有空白 | （a）助手消息是事实 part；（b）助手消息是"不完整"前缀加空白。两种后面都紧跟 C 通知 |
| S5 | 旧数据：`MessageOutputLengthError` 没有 `kind` | 和现在一样只加前缀，不派生通知 |
| S6 | 截断消息后面紧跟一条插话 | 顺序：助手消息 → 通知 → 插话。Anthropic 下通知和插话是同一条 user 消息里的两个文本块，顺序不变；Chat、Responses 下是两条 user 消息 |
| S7 | 同一份历史投影两次 | 结果逐字节相同 |
| S8 | 截断消息的 `messageRanges` | 范围包含派生通知 |
| S9 | 历史里有一条 A 消息，触发压缩 | 检查实际交给 `generateSummary` 的摘要请求（不是只测 `serialization.ts` 的辅助函数）：A 的正文仍在，带"不完整"前缀 |
| S10 | 一条没有 `kind` 的 `MessageOutputLengthError`（第 3 次截断或最后一步截断留下的） | 只加前缀，不派生通知 |

### 2.3 Stage 2b：lifecycle（单元，`tests/unit/core/lifecycle/lifecycle.unit.test.ts`）

下表"｜"分隔 step，"正常"指 `finishReason: "stop"` 或正常的工具调用步。

| ID | 每步返回 | 期望 |
|---|---|---|
| F1 | A｜正常 | 第一步消息为 `finish: "error"`、`MessageOutputLengthError`、`kind: "text"`；没发 `turn:end` 就进入第二步，第二步的 `parentMessageId` 是第一步的消息；run 成功，`terminalReason: "completed"`；`finalResponse` 是第一步正文直接接上第二步正文（00 §3.6）；只发一次 `turn:end` |
| F2 | B｜正常 | 第一步工具不执行、不存工具部分；消息带 `kind: "tool_calls"` 和工具名；其余同 F1 |
| F3 | C｜正常 | 同 F1，`kind: "no_text"` |
| F4 | A｜A｜A | 第三步后失败：`output_length`，`finalResponse` 为 00 §3.1 的 A 文字，`partialResponse` 是三步正文依次相接；前两条消息带 `kind: "text"`，第三条不带 `kind` |
| F5 | B｜B｜C | 失败，`finalResponse` 为 00 §3.1 的 C 文字（只说最后一步没有正文） |
| F5b | A｜C｜B | 失败，`finalResponse` 为 00 §3.1 的 B 文字 |
| F6 | A｜B｜A | 失败（三种合计计数），A 文字 |
| F7 | A｜正常工具步｜A｜A | 不失败（中间那步归零），第四步之后继续。中间一步必须是工具调用步，`stop` 会让 run 直接结束 |
| F8 | 只有思考、正文全是空白的截断 | 判为 C，不是 A |
| F9 | `maxSteps = 2`：正常工具步｜(最后一步) A | 最后一步当步失败，`output_length`，文字为 00 §3.5 的收尾文字，`partialResponse` 是这一步的正文，这条消息不带 `kind`；不抛"Lifecycle loop exited…" |
| F10 | `maxSteps = 1`：(最后一步) C | 同 F9，不带 `partialResponse` |
| F11 | A｜被取消 | `cancelled` |
| F12 | A｜工具解析失败等真实失败 | 用那个失败的终止原因 |
| F13 | `content_filter` | 原有失败分支，`content_filter`，不受影响 |
| F14 | 用量 | 每个截断步的用量都计入 run 的总用量 |
| F15 | 正常（有正文）｜C｜C｜C | 失败；`partialResponse` 不带（只取这几次连续截断里的正文，不取更早那一步） |
| F16 | 新增终止原因 | `AgentTerminalReason` 没有新增值。注意 `output_truncated` 这个词已被后台 shell 任务的表列占用（`services/database/schema.ts:53`），检查看类型定义，不要用全仓 `git grep` 判断 |
| F17 | 截断步写错误标记时写库失败 | run 以 `model_state_persistence_failure` 结束，没有下一次模型请求 |
| F18 | A｜A｜正常文字回复 | `finalResponse` 是三步正文依次相接 |
| F19 | A｜正常工具步｜正常文字回复 | `finalResponse` 只有最后一步正文（工具步清空续写正文） |
| F20 | A｜C｜正常文字回复；另测 A｜B｜正常文字回复 | 前者 `finalResponse` = 第一步 + 第三步正文（C 不清空）；后者只有第三步正文（B 清空） |

### 2.4 Stage 2：集成

| ID | 场景 | 期望 |
|---|---|---|
| I1 | 真实 `ContextManager`：A 之后的下一步请求 | 请求里被截断的消息后面紧跟 A 通知 |
| I2 | A 那一步进行中，用户插话"别写了" | 下一步请求里顺序是：被截断的消息 → 通知 → 插话 → 本步 reminder |
| I3 | 插话在本步取完输入之后、助手消息入库之前到达（前置议题已实施） | 当次请求的 `inputIds` 不含这条插话（它来晚了）；下一步、再下一步、重启后回放，顺序都是"被截断的正文 → 通知 → 插话"，逐字节一致（必过） |
| I4 | 父代理给子代理发消息，子代理那一步是 B | 同 I2 |
| I5 | 截断之后立刻触发压缩：（a）被截断的消息在保留区内；（b）被截断的 A 消息本身超过 20K 保留额度（输出上限 32K 时可能发生），但整份请求仍装得下；（c）最新一组连同系统提示、工具和输出预留已经超过整个窗口 | （a）（b）下一步仍收到一次通知：压缩总会保留最新一组消息，不论大小（`core/context/compaction-policy.ts:170-185`）。（c）按现有行为准备失败（`core/context/context-manager.ts:1536` 附近），不承诺模型收到通知 |
| I6 | 被截断的消息已被压缩进摘要 | 后续请求里不再出现这条通知 |
| I7 | 重启进程后加载含 A、B、C 消息的会话 | 同一份持久历史重启前后各投影一次，结果逐字节相同（不比较首次送达时的请求，那部分见 I3） |
| I10 | B｜B｜B 失败后，用户在同一会话开一个新任务 | 新 run 的第一次请求里：前两条截断消息后各有一条 B 通知（当时确实发过），第三条只有"不完整"前缀，没有第四条重发指令；失败事实仍在 |
| I11 | 跨轮（承接 improve-1 R28）：真实 lifecycle 下，同一工具调两次｜用户 steer｜收到 steer 的那一步撞上输出上限（任一类）｜续写后再调一次同一工具 | 不发重复调用提醒。截断步没有工具部分，但它的 `inputIds` 证明插话已送达，计数从那里清零 |
| I8 | 界面投影（持久化投影和实时投影各测一次） | 派生通知不出现在 UI 消息里；进入续写的三种截断消息状态为 error，`outputLimit` 分别为 `text`、`tool_calls`、`no_text`；导致失败的那条（不带 `kind`）和旧数据都没有 `outputLimit`，实时和重载后都显示成错误 |
| I9 | 各类入口，假模型都返回 A｜正常：主会话提问、子代理、侧边对话会话、Goal turn、后台任务结果唤醒的那一轮 | 每个入口的 run 都成功，第二步请求里都有 A 通知；没有哪个入口另做截断处理 |

### 2.5 Stage 3：下游

| ID | 场景 | 期望 |
|---|---|---|
| G1 | Goal turn：A｜正常 | run 成功，Goal 照常续跑，不暂停 |
| G2 | Goal turn：A｜A｜A | run 以 `output_length` 失败；Goal 走现有失败路径暂停，原因是 `runtime error: ` 加 00 §3.1 的 A 文字；`git diff` 里 `goals/` 没有改动 |
| A1 | 子代理：A｜正常 | 状态完成；主代理收到第一步正文接上第二步正文的最终回复，不带任何截断标注 |
| A2 | 子代理连续 3 次截断失败 | 状态失败；输出 = 错误信息 + `partialResponse`（00 §3.6，三段相接）；附"实例还开着，可以发消息让它继续或写得更简短" |
| A3 | A2 的正文超过落文件的阈值 | "内容不完整"出现在"Complete result: 文件路径"之前；打开结果文件，里面有那段正文 |
| A5 | 执行已被中断（终态已定）之后，子代理才以 `output_length` 失败，走迟到结算路径（`agents/subagent-host.ts:1940-1955`） | 原终态保持不变；`lateResult.output` 有那段正文，`lateResult.error` 只有错误文字；主代理**没有**收到第二次通知（迟到结果只存不通知，`agents/subagents/execution-store.ts:513`、`agents/subagent-host.ts:1015`） |
| A4 | A2 的 run | `run_ledger.error` 和 Goal 暂停原因里只有错误信息，没有半截正文 |
| C1 | `ohbaby run`：A｜正常 | stdout 依次有两段正文；退出码 0；stderr 无截断提示 |
| C2 | `ohbaby run`：A｜A｜A | 走现有失败路径，stderr 有 `OUTPUT_LENGTH` 和失败文字，退出码和其他运行失败相同 |
| C3 | SDK contract：`UiMessage.outputLimit` | 新字段可选；老 fixture 不带它也能通过；prompt 契约和 `UiRun` 没有变化 |
| U1 | TUI 渲染三种截断消息，以及一条导致失败的截断消息 | 前三种按 `outputLimit` 显示 00 §3.2 的附注，不是错误样式；没有 `outputLimit` 的那条显示成错误 |
| U2 | Web 同 U1 | 同上 |

### 2.6 人工检查

用一个输出上限很小的模型配置（例如 512），分别触发：

1. 让它一次写一个很长的文件（B），确认它收到通知后拆成多次写入，run 成功。
2. 让它写一篇长文（A），确认它从断处接着写、没有重复前文，run 成功，`ohbaby run` 退出码 0。
3. A 那一步进行中插话"别写了"，确认模型停下，没有接着写。
4. 让子代理生成一段会触发 A 类截断的回复，确认续写成功后，主代理从原有结果通知中收到从头到尾的正文，并检查两段衔接处。

会话 ID 记进 05。

## 3. 集成边界

| 边界 | 风险 | 覆盖 |
|---|---|---|
| LLM 适配层 → lifecycle | 溢出错误识别不了，或用量漏记 | L1 至 L10 |
| lifecycle → 消息存储 | `kind`、`toolNames` 没存上 | F1 至 F8、I8 |
| 消息存储 → serializer | 派生通知位置错、旧数据或失败那一步误派生 | S1 至 S10、I10 |
| runtime input → 请求 | 插话排到通知前面 | I2 至 I4 |
| 压缩 → 回放 | 通知孤立留下，或提前消失 | I5、I6 |
| 各入口 → lifecycle | 某个入口另做处理，行为不一致 | I9 |
| lifecycle → `RunCompletion` → Goal | Goal 仍有截断专用逻辑 | G1、G2 |
| lifecycle → `RunCompletion` → `AgentRunner` → 子代理宿主 | 失败时正文中途丢失 | A1 至 A5 |
| UI 投影（持久化、实时）→ SDK → TUI、Web | 截断仍显示成错误；实时投影漏填 `outputLimit` | I8、C3、U1、U2 |

## 4. 回归清单

- `content_filter` 仍判失败，`CONTENT_FILTER` 错误码不变（F13，原 `protocol-terminal.integration.test.ts` 的 filter 分支）。
- 取消、提供方重试用尽、工具解析失败等终止原因不变。
- 断网、流提前结束等现有的步重试（`agentStepRetry`）不变。
- 最后一步正常收尾仍是 `max_steps_finalized`。
- 原有 6 类 reminder 的顺序和去重不变；improve-1 的 `repeat-tool` 不受影响。
- `forceRecoveryStep` 对抛出的溢出错误仍只重试一次。
- Goal 其他暂停原因（blocked、预算、用户停止）不变。
- 旧会话里的截断消息照常加载、回放。
- 01 §8 列出的 smoke 用例按新行为改写后仍能跑通（需要真实模型的，记进 05 由人工补跑）。

## 5. 验收标准

| 项 | 标准 | 怎么验证 |
|---|---|---|
| Stage 1 与 Stage 2 联验 | L1 至 L10 通过 | `pnpm test` |
| Stage 2 完成 | S1 至 S10、F1 至 F20（含 F5b）、I1 至 I11 通过（I3 首送和重启回放均必过）；01 §8 的旧断言已按新行为改写 | `pnpm test` |
| Stage 3 完成 | G1、G2、A1 至 A5、C1 至 C3、U1、U2 通过 | `pnpm test` |
| 人工检查 | 2.6 四项完成，会话 ID 记进 05 | 人工 |
| 文档同步 | `docs/core/lifecycle/architecture.md:38` 已更新 | 检查 |
| 无越界 | 没有数据库迁移；没有新增配置项和终止原因；SDK 只多了 `UiMessage.outputLimit`；`goals/`、`cli/commands/run.ts` 没有改动；没有调高输出上限的代码 | `git diff --stat`、`git grep` |

## 6. 对抗性审查要点

| 攻击面 | 可能出的错 | 防御 | 剩余风险 |
|---|---|---|---|
| 最后一步 | 截断分支 `continue` 越出步循环 | D6；F9、F10 | 无 |
| 入口一致 | 子代理、侧边对话、Goal 走了别的路径，没有续写 | 规则只在 lifecycle；I9 | 无 |
| 通知顺序 | 通知做成 reminder 或 `tailDirectives`，排到插话后面；后续请求里顺序颠倒 | D3；I2、I3；前置议题 | 升级前的旧会话保持旧顺序 |
| 空白正文 | 只有空格或换行的回复被当成 A | F8 | 无 |
| 计数 | 三种分开计数，A 和 B 交替时永远不失败 | F6 | 无 |
| 失败文字 | B、B、C 被写成"三步都没有正文" | F5 | 无 |
| 错误通道 | 半截正文混进 `run_ledger.error`、stderr、Goal 原因；迟到结算丢了正文 | A4、A5 | 无 |
| 过期指令 | 失败那一步也派生通知，下一个 run 被要求重发旧工具 | 00 §3.4；S10、I10 | 无 |
| Goal 残留 | 仍按旧方案改了 Goal | G2 的 `goals/` 无改动检查 | 无 |
| 用量 | 溢出抛错漏记一次请求 | L1、L3、L4、L6 | 无 |
| 缓存 | 派生通知每次投影不同，打断缓存前缀 | S7 | 同样的前缀不保证命中缓存 |
| 模型行为 | 收到通知仍不续写、重复前文，或续写仍超长 | 3 次上限兜底；人工检查 2.6 | 真实效果要靠人工检查和后续观察 |
| 子代理最终正文 | 续写成功后主代理只拿到最后一段；或把 B 的过程说明、工具步之前的文字也拼进来 | 00 §3.6 的规则；F1、F18 至 F20、A1 | 模型续写时重复前文 |
