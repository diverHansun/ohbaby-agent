# 参考项目调查：压缩摘要怎么写、怎么放回、怎么扩展

> 调查日期：2026-12-01。路径相对 `/Users/hansun025/Projects/code-cli/`，ohbaby 路径相对 `packages/ohbaby-agent/src/`。
> 提示词和摘要包装的取舍见 [improve-1 / 03](./improve-1/03-reference-projects.md)，输出额度的专题调查见 [improve-2 / 03](./improve-2/03-reference-projects.md)。

`claude-code` 目录是社区逆向重建版（见 `claude-code/CLAUDE.md:7`），不是 Anthropic 官方源码，下文简称 CC。ZCode 的压缩提示词与 CC 几乎逐字相同。

## 1. 摘要请求怎么发

七个参考项目里，CC、ZCode、kimi-code、deepseek-harness、opencode 和 ohbaby 一样，都是“在原对话后面追加一条压缩指令”，模型、系统提示词和工具列表与主循环保持一致，目的是复用前缀缓存。codex 的本地路径也是追加指令，但请求不带工具（`codex/codex-rs/core/src/compact.rs:331-340`）。pi 把对话序列化成文本，单独发一次请求，并关闭缓存（`pi/packages/coding-agent/src/core/compaction/compaction.ts:633-637, 720-729`）。

| 项目 | 模型 | 输出上限 | 思考 |
| --- | --- | --- | --- |
| ohbaby | 当前会话模型 | 正文 16384，开启思考时再加思考预算（`core/context/context-manager.ts:671-694`） | 沿用会话设置，思考内容丢弃，只取正文 |
| CC | 当前会话模型 | 主路径不设上限；兜底路径 `min(20000, 模型上限)`（`claude-code/src/services/compact/compact.ts:1215-1219, 1357-1360`） | 主路径沿用；兜底路径关闭思考（`compact.ts:1345`） |
| ZCode | 当前会话模型 | `min(模型上限, 20000)`（`ZCode/apps/zcode-cli/packages/core/src/runtime/methods/compact-active.ts:864-873`） | 沿用 |
| kimi-code | 当前会话模型 | 模型上限，或 `min(窗口, 128K)` | 沿用 |
| deepseek-harness | 当前会话模型 | 65536 | 沿用（适配器默认 high） |
| codex | 当前会话模型 | 客户端不传 `max_output_tokens` | 取当前会话在这个窗口使用的思考档 |

## 2. 提示词的结构和规则

### 2.1 小节

| 项目 | 小节 | 出处 |
| --- | --- | --- |
| ohbaby | Goal、Current State、Key Decisions、User Intent & Feedback、Relevant Files、Next Steps（6 节） | `core/context/compression-prompt.ts:1-36` |
| CC／ZCode | 先写 `<analysis>` 草稿，再写 9 节：Primary Request and Intent、Key Technical Concepts、Files and Code Sections、Errors and fixes、Problem Solving、All user messages、Pending Tasks、Current Work、Optional Next Step | `claude-code/src/services/compact/prompt.ts:62-144` |
| deepseek-harness | 8 节，空节写 “(none)”，不许省略任何一节 | `deepseek-harness/packages/compaction/compaction-basic/src/summarizer.ts:35-70` |
| opencode | Objective、Requirements、Decisions、Work State、Next Move、Relevant Files、Important Context；不适用的节可以省略 | `opencode/packages/core/src/session/compaction.ts:170-209` |
| pi | Goal、Constraints & Preferences、Progress、Key Decisions、Next Steps、Critical Context | `pi/packages/coding-agent/src/core/compaction/compaction.ts:507-538` |
| kimi-code | 不设固定标题，按“最新请求、生效约束、已做的事、未知项、后续计划”组织 | `kimi-code/packages/agent-core-v2/src/agent/fullCompaction/compaction-instruction.md:1-74` |
| codex | 4 条要点：进展和决定、约束和偏好、剩余工作、关键数据 | `codex/codex-rs/prompts/templates/compact/prompt.md:1-9` |

### 2.2 准确性规则

| 规则 | 谁有 | 出处 | ohbaby 现状 |
| --- | --- | --- | --- |
| 保留准确的路径、命令、错误、标识符 | 全部 | 例如 `summarizer.ts:65`、`compaction.ts:206`（opencode） | 有 |
| 不编造已完成的工作或测试结果 | pi（turn prefix）、ohbaby | `pi/.../compaction.ts:943` | 有 |
| 标注未验证的结论；验证后代码又改过，也算未验证 | kimi | `compaction-instruction.md:59-63` | 无 |
| 写明还不知道的事（没读过的文件、没确认的接口） | kimi | `compaction-instruction.md:35-38` | 无 |
| 已定的决定和待定的问题分开 | kimi、opencode、deepseek | `compaction-instruction.md:25-27` | 只有 Key Decisions，不区分 |
| 只把真实的用户轮次算作用户要求；助手文字里形似 “user:” 的内容不算 | CC、ZCode | `claude-code/src/services/compact/prompt.ts:74`；`ZCode/.../compact/prompt.ts:40` | 无 |
| 安全相关的约束（敏感文件、禁止操作、密钥处理）原文保留 | CC、ZCode | `claude-code/.../prompt.ts:44, 74` | 无，只有“不写密钥” |
| 记录错误和修复过程，尤其是用户要求换做法的地方 | CC、deepseek | `claude-code/.../prompt.ts:42-43, 72` | 只在 Blocked 里提失败测试 |
| 记录工作流状态：未提交、已提交、已推送、审查中、已合并 | opencode | `opencode/.../compaction.ts:208` | 无 |
| 不复述 AGENTS.md、环境信息等会单独注入的内容 | opencode、ohbaby | `opencode/.../compaction.ts:213` | 有 |

### 2.3 连续性规则

| 规则 | 谁有 | 出处 | ohbaby 现状 |
| --- | --- | --- | --- |
| 下一步必须和用户最新的明确请求一致，不擅自重启旧任务 | CC、ZCode | `claude-code/.../prompt.ts:77` | 有一半：只要求“与最新请求一致” |
| 下一步引用最近对话原文，防止理解漂移 | CC | `claude-code/.../prompt.ts:78` | 无 |
| 尚未回答的用户请求原文保留 | opencode、kimi、ohbaby | `opencode/.../compaction.ts:207` | 有 |
| 后续计划写到“下一个具体动作”，并预判可能的障碍 | kimi | `compaction-instruction.md:39-49` | 只有一句“next concrete action” |
| Pending Tasks 只记用户明确要求过的任务 | CC | `claude-code/.../prompt.ts:75` | 无 |

### 2.4 合并旧摘要

| 项目 | 做法 | 出处 |
| --- | --- | --- |
| ohbaby | 一句规则：“把之前的检查点并进来，保留仍然相关的约束、决定、未完成工作和风险” | `compression-prompt.ts:29` |
| opencode | 单独的更新版提示词：“新历史优先；旧信息保留，除非被新历史明确推翻、取代、解决或已过时”；完成的事从 Active 移走，已解决的阻塞删掉 | `opencode/.../compaction.ts:226-244` |
| deepseek-harness | 旧摘要是“之前的检查点”，不要原样照抄：保留仍然成立的，删掉过时的，再合并 | `summarizer.ts:69` |
| pi | 只发上次摘要之后的新消息加 `<previous-summary>`，配单独的更新提示词：保留已有信息，加入新信息，把进行中挪到已完成 | `pi/.../compaction.ts:540-579, 869-901` |
| CC、ZCode、kimi、codex | 旧摘要留在输入里一起重新总结，提示词里没有专门的合并规则 | — |

### 2.5 篇幅

| 项目 | 篇幅要求 |
| --- | --- |
| ohbaby | “terse”，相关文件最多 15 个，16384 是上限不是目标 |
| CC／ZCode | 要求“详细、全面”，包括完整代码片段，没有字数上限 |
| kimi-code | 按任务大小成比例；简单对话一两句即可（`compaction-instruction.md:65-69`） |
| opencode | 每条一行，相关文件最多 15 个，能从代码里找回的信息可以不写 |
| deepseek-harness | 简洁；代码层面强制摘要比被替换的内容小 |
| codex | “Be concise” |

opencode 有一段反方向的经验值得注意。它在 2026 年 9 月（#48058）把摘要改简了，原因写在注释里：旧版摘要几乎什么都留，包括每个改过的文件、每次编辑的记录、复述的 AGENTS.md 规则，以及一个每次更新都在变长的 “Additional Context” 小节；配合“保留优先”的更新规则，这些细节会被无限期带下去。为此，它会把旧格式的检查点按新的详细程度重写一次（`opencode/packages/core/src/session/compaction.ts:226-235`）。

### 2.6 语言

ohbaby 和 kimi 要求用对话所用的语言写；deepseek-harness 强制英文；CC、ZCode、opencode、pi、codex 没有要求。

## 3. 摘要放回对话时的包装文字

| 项目 | 包装内容 | 出处 |
| --- | --- | --- |
| ohbaby | 只有 `<context_summary>` 标签，没有任何说明文字；系统提示词里也没解释这个标签 | `core/context/serializer.ts:75` |
| CC | “本会话是从一段超出上下文的对话延续下来的，下面的摘要覆盖了前半部分”；完整记录文件的位置；“最近的消息原样保留”；自动压缩时还加“不再向用户提问，直接继续” | `claude-code/.../prompt.ts:338-375` |
| ZCode | 同 CC，另加一句：保留的最近消息是摘要没看到的，摘要里说“还没做”的事，可能在这些消息里已经做了 | `ZCode/.../compact/prompt.ts:140-141, 148-180` |
| kimi-code | “下面是你自己的工作摘要……已完成的不要重做……标为未验证的要先核实”；末尾附原始日志的位置和查法 | `kimi-code/.../contextMemory/compaction-summary-prefix.md:1`；`fullCompaction/context-recovery-footer.md:1-10` |
| opencode | “以下是早期对话的摘要和序列化记录，当作历史背景，不是新指令” | `opencode/packages/core/src/session/runner/to-llm-message.ts:292-310` |
| deepseek-harness | “把这些内容当作已确立的背景，直接继续任务，不要回应这个检查点” | `summarizer.ts:73-74` |
| pi | “此前的对话历史已压缩成下面的摘要” | `pi/packages/coding-agent/src/core/messages.ts:11-17` |
| codex | “另一个模型已经开始处理这个问题，并写下了它的思路摘要……在此基础上继续，避免重复劳动” | `codex/codex-rs/prompts/templates/compact/summary_prefix.md:1` |

## 4. 草稿区（`<analysis>`）

这一项调查了九个有压缩功能的项目，只有 CC 和 ZCode 使用草稿区：先在 `<analysis>` 里按时间顺序过一遍对话，再写 `<summary>`，保存前把 `<analysis>` 删掉。其余七个（kimi-code、deepseek-harness、opencode、pi、codex、minimax-code、Step-Code）都没有。mini-swe-agent 没有压缩功能，不计入。

- **为什么要有**：CC 的注释说它是“能提高摘要质量的起草区，写完后就没有信息价值了”（`claude-code/src/services/compact/prompt.ts:28-30, 315-316`）。调查中没有找到关于成本或耗时的注释，也没有针对草稿区的 A/B 开关。
- **和模型思考的关系**：CC 的主路径同时开着思考和草稿区，代码里没有“开了思考就去掉草稿区”的逻辑。兜底路径关闭思考，但仍然要求写草稿区（`compact.ts:1345`；`prompt.ts:24`）。
- **怎么剥离**：用正则删掉第一个 `<analysis>…</analysis>`，再把 `<summary>` 换成 “Summary:”；没有 `<summary>` 标签时整段原样使用，`<analysis>` 没闭合时不删（`claude-code/.../prompt.ts:312-336`）。ZCode 的测试确认：大写的 `<ANALYSIS>` 不会被删，两个 `<analysis>` 只删第一个（`ZCode/apps/zcode-cli/packages/core/tests/runtime-compact.test.ts:419-431`）。
- **会不会留下**：CC 把含草稿区的原始输出交给 PreCompact 钩子并写入旁路记录；ZCode 只保存剥离后的版本。
- **输出预算**：草稿区和摘要共用同一个输出上限。几个项目明确提到思考也占输出预算：pi 曾因思考吃掉大部分上限导致压缩失败，干脆去掉了上限（pi 提交 `6fcb48670`）；minimax-code 的注释说“思考和检查点文本共用一个输出预算”。
- **ohbaby 现状**：没有草稿区。摘要请求沿用会话的思考设置，思考内容在 `generateSummary` 里被丢弃，只取正文（`adapters/ui-runtime/prompt-context.ts:148`）。本地两次真实压缩的 `reasoningTokens` 都是 0。

## 5. `/compact` 附加说明

| 项目 | 是否支持 | 拼进提示词的方式 | 自动压缩 | 是否持久化 |
| --- | --- | --- | --- | --- |
| CC | 支持 | 提示词末尾加 `Additional Instructions:\n…`，放在“不要调用工具”的结尾提醒之前（`prompt.ts:294-304`） | 不带；但会读 CLAUDE.md 里的 “## Compact Instructions”，PreCompact 钩子的输出也会并进来 | 不保存 |
| ZCode | 支持 | 同 CC（`compact/prompt.ts:112-117`） | 不带 | 只存“有没有附加说明” |
| kimi-code | 支持 | 模板末尾加 `Optional user instruction:\n…`（`compactionInstruction.ts:9-14`） | 不带 | 保存原文，界面可回放 |
| pi | 支持 | 末尾加 `Additional focus: …`（`compaction.ts:715-716`） | 不带 | 不保存 |
| opencode | 不支持 | — | 可以用插件钩子改写压缩请求 | — |
| codex | 不支持 | — | 配置项 `compact_prompt` 可以整体替换提示词 | — |
| deepseek-harness | 不支持，带参数直接报错 | — | — | — |

ohbaby 现状：`/compact` 的参数按 argv 解析，第一个不带横杠的参数会被当成会话 ID（`commands/catalog.ts:139-150`；`commands/builtin.ts:456-474`）。也就是说，今天输入 `/compact 重点保留迁移细节`，“重点保留迁移细节”会被当成会话 ID。要支持附加说明，要先改掉这个解析方式。

附加说明需要经过的地方，从入口到提示词：TUI 命令目录与处理函数、SDK 的 `UiCompactSessionOptions`、进程内适配器、runtime 组合层、`CompactOptions`、`ContextManager` 的 `compactUnlocked` 和 `summaryRequest`；Web 端还要改 REST 路由、OpenAPI、daemon 客户端和手动压缩面板（组件 `CompactOverlay`）。JSON-RPC 两端会自动透传。项目里已有可以复用的自由文本参数写法：`/goal` 拼接 `rawArgs` 和 `body`（`commands/goal.ts:82-84`），skill 用 `argumentMode: "raw"`（`commands/service.ts:111-113`）。

## 6. 其他做法（本轮不采用，留作参考）

- **保留用户原话**：codex 把最近的真实用户消息原样保留，上限 20K token（`codex/codex-rs/core/src/compact.rs:69, 745-860`）；kimi 也保留 20K，开头 2K 加末尾（`compactionHandoff.ts:10-11, 88-131`）。ohbaby 保留的是最近 20K 的完整历史。
- **压缩后重读文件**：CC 和 ZCode 重新读取最近 5 个文件，上限 50K token。用户 2026-12-01 决定暂不做。
- **格式检查**：opencode 要求输出至少有一个模板标题，没有就补发一次提示，再不行就失败（`opencode/.../compaction.ts:476-511`）。
- **第二次调用模型审查摘要**：专门核查过的 deepseek-harness、kimi-code、ZCode 都没有；其余项目的调查中也没有发现。

## 7. codex 压缩流程补充调查（2026-12-01）

子代理逐个读代码核对。路径相对 `codex/codex-rs/`。

### 7.1 入口和触发

- 手动 `/compact`：`core/src/tasks/compact.rs:27-108`。提供商支持远程压缩时走远程，否则走本地。
- 自动压缩：轮次开始前（`core/src/session/turn.rs:1751-1780`），以及一轮中间模型还要继续调用工具时（`turn.rs:810-836`）。阈值是 min(配置值, 窗口 90%)（`protocol/src/openai_models.rs:574-585`），用的是接口返回的真实用量。
- 切换到窗口更小的模型前，先用旧模型压缩一次（`turn.rs:1794-1877`）。
- 后台预压缩：用量到窗口 65% 时就在后台先生成压缩结果，等到触发线时直接用（`config/mod.rs:249`；`core/src/session/async_compaction.rs:43-80`）。需要远程压缩和功能开关。opencode 也有类似的后台预计算（`opencode/packages/core/src/session/compaction.ts` 的 `PRECOMPUTED_TAIL_SHARE`）。
- deepseek-harness、kimi-code、ZCode 都没有后台预压缩（2026-12-01 搜索核对）：deepseek-harness 的 `packages/compaction` 里没有相关代码；kimi-code 的 `compactionWorker`（`kimi-code/packages/agent-core-v2/src/agent/fullCompaction/fullCompactionService.ts:377, 588`）是到阈值后才异步执行压缩，不是提前预算；ZCode 的 `docs/conversation-session-case-catalog.md:3096` 明确把 background compaction 列为“明确忽略”。

### 7.2 本地压缩请求

- 输入：完整历史，后面追加一条压缩指令（`core/src/compact.rs:285-293`）。
- 不带工具：`tools` 为空，`parallel_tool_calls=false`（`compact.rs:334-340`，代码里没有显式写出，是 `..Default::default()` 的默认值，见 `client_common.rs:49-61`）。普通轮次带完整工具列表，所以本地压缩请求和普通请求的形状不同。
- 思考强度：沿用当前窗口固定的强度，不降低，注释明确说是为了保住缓存（`core/src/session/reasoning_effort.rs:1-8, 96-145`）。
- 不设输出上限（没找到 `max_output_tokens`）；`store:false`，流式，带 `prompt_cache_key`（`core/src/client.rs:1366-1385`）。
- 不换便宜模型，不降思考，没有草稿区，也没有第二次审查。
- 提示词只有 4 条要点：进展和决定、约束和偏好、剩余工作、关键数据（`prompts/templates/compact/prompt.md`）。

### 7.3 远程压缩（V2）

- OpenAI 和 Azure 的 Responses 提供商默认使用（`model-provider/src/capabilities.rs:33-52`）。
- 走普通的流式 Responses 调用，工具、指令和普通轮次一致，末尾追加一个 `CompactionTrigger` 项（`core/src/compact_remote_v2_attempt.rs:91-196`）。
- 返回一个加密的 `Compaction` 项，内容不可读（`core/src/compact_remote_v2.rs:487-553`）。
- 发送前，从最新的开始把超大工具输出换成占位文字，直到估算能放下（`core/src/compact_remote_history.rs:112-169`）。

### 7.4 压缩后重建历史

- 摘要前缀：“另一个模型已经开始处理这个任务，并写下了下面的摘要”，以用户消息放回（`compact.rs:393-405`）。
- 本地压缩保留最多 20K token 的近期用户原文，从新往旧取，放不下的截断，图片、音频和旧摘要不随这部分保留（`compact.rs:69, 643-655, 745-859`）。远程 V2 对保留消息的预算是 64,000 token（`compact_remote_v2.rs:98`）。两者衡量的是放回历史的内容。
- 重新注入初始上下文和环境信息（`compact.rs:89-121, 682-731`）。

### 7.5 失败处理

- 压缩请求本身超窗：删掉最老的一项（连同配对的调用和结果），无限循环直到只剩一项；注释说从前面删能保住缓存前缀（`compact.rs:359-371`）。
- 其他错误：最多重试 5 次，带退避，界面显示“Reconnecting... n/max”（`compact.rs:372-388`）。远程最多 2 次。
- 空摘要：除轮次结束后压缩外，直接接受（摘要只剩前缀）（`compact.rs:394-404`）。
- “长对话和多次压缩会降低准确性”的提示：当前代码里没找到，可能已删除。

### 7.6 和 ohbaby 对照

| 项目 | codex 本地压缩 | ohbaby |
| --- | --- | --- |
| 请求方式 | 追加指令，一次请求 | 相同 |
| 工具 | 不带 | 带，和普通请求一致，前缀能完整命中缓存 |
| 思考强度 | 沿用，不降 | 沿用 |
| 输出上限 | 不设 | 正文 16384，开思考时加思考预算 |
| 超窗处理 | 从最老的开始删，不限次数 | 从最老的消息组开始删 |
| 重试 | 最多 5 次 | 提供商层先重试，摘要层最多 2 次（`core/context/constants.ts:14`） |
| 空摘要 | 接受 | 判失败 |
| 保留什么 | 最近 20K 的用户消息 | 最近约 20K 的完整历史 |
| 后台预压缩 | 有（远程，65%） | 没有 |
