# 参考项目

> 本轮决定见 [00](00-discussion.md)。更完整的调研记录在 [问题总览](../overview-problems-and-references.md) §3.2、§3.3。

## 1. 来源

| 项目 | 位置 | 读法 |
|---|---|---|
| deepseek-harness（dsh） | `code-cli/deepseek-harness` | 子代理读本机代码 |
| kimi-code | `code-cli/kimi-code` | 同上 |
| ZCode | `code-cli/ZCode` | 同上 |
| pi | `code-cli/pi` | 同上 |
| claude-code | `code-cli/claude-code` | 同上 |
| codex | `code-cli/codex` | 同上 |
| opencode | `code-cli/opencode` | 同上；另据 GitHub 上的旧版 `packages/ai` 核对 |

两轮外部审查由 Pi 调用 GPT-6.2 Astra 完成。它读不到本机的参考项目，对照的是 GitHub 公开源码；关键结论已在本机代码上复核。下文路径省略 `code-cli/<项目>/` 前缀，行号是调研时的快照。

## 2. 截断怎么处理

2026-12-04 为"统一续写"的修订，子代理重新逐个读了本机代码，补了续写的触发、提示、计数和最终正文。路径前缀：OC = `opencode/packages/core/src/session`，ZC = `ZCode/apps/zcode-cli/packages/core/src/runtime/methods`，CC = `claude-code/src`。

| 项目 | 有正文（A） | 带工具调用（B） | 没有正文（C） | 分不分模式 | 用完次数后 |
|---|---|---|---|---|---|
| opencode | 自动续写（OC `runner/llm.ts:384-386`） | 截断的调用以 "length" 报错，算进次数，loop 继续（`runner/publish-stream-event.ts:57-60`） | 自动续写 | 不分，子代理也走同一个 `SessionRunner` | 失败，`opencode run` 退出码 1 |
| ZCode | 自动续写（ZC `turn-output-token-continuation.ts:30-68`） | 不续写，调用照常处理 | 自动续写，和 A 共用次数 | 不分，主代理、子代理、工作流子任务同一路径 | 失败（`ModelError`），prompt 模式退出码 1 |
| claude-code | 自动续写（CC `query.ts:1475-1516`） | 不续写，走工具路径 | 自动续写 | 不分，交互、`-p`、子代理共用 `query.ts` | 失败（`model_error`），`-p` 退出码 1 |
| pi | 正常结束，print 模式提示并退出码 1 | 全部不执行，每个调用回一条错误结果，要求重发（`packages/agent/src/agent-loop.ts:273-279`、`:488-513`） | 无专门处理 | — | 无上限 |
| kimi-code | 记为完成（`max_tokens`），子代理抛 `AGENT_MAX_TOKENS_EXCEEDED` | 照常执行 | 每次请求都查 `empty_response`，可重试 | — | 不续写 |
| dsh | turn 结束，`max-tokens`，粘滞 | 丢弃工具调用，不通知 | 无专门处理 | — | 不续写 |
| codex | 整轮报错，不重试 | 同左 | 同左 | — | 不重试 |

opencode、ZCode、claude-code 遇到 Anthropic 的 `model_context_window_exceeded` 也按输出超限续写（ZCode、claude-code 明确列出）。

## 3. 续写的细节（opencode、ZCode、claude-code）

| 项 | opencode | ZCode | claude-code | ohbaby（本轮） |
|---|---|---|---|---|
| 提示措辞 | 撞上限了；别道歉、别回顾、别重复；剩下的拆小（OC `runner/llm.ts:43-44`） | 直接接着写，可以从半句接上；别道歉、别回顾；剩下的拆小（ZC `turn-output-token-continuation.ts:24-25`） | 同 ZCode（CC `query.ts:1511-1516`） | 同三家的意思，A、B、C 各一条（00 §3.2） |
| 角色 | user（synthetic） | user，`metadata.source` 标记 | user，`isMeta` | user，`<system-reminder>` |
| 存不存 | 存为 synthetic 行，界面隐藏 | 存为隐藏的提醒 | 不存，只在本轮内存里 | 不单独存，回放时从消息标记派生 |
| 次数 | 最近 3 行都是截断就失败（实际续 2 次） | 续 3 次，第 4 次失败 | 续 3 次，第 4 次失败 | 连续 3 步截断就失败（续 2 次），同 opencode |
| 归零 | 用户消息或任何非截断步 | 任何非截断步；压缩不归零 | 工具结果后等；压缩不归零 | 任何非截断步；插话、压缩不归零 |
| 最终正文 | 子代理只拿最后一条消息；`run` 逐段输出；有读取任意会话的工具 | 最后一条（文档写明不拼接） | 最后一条（`-p` 和子代理）；异步子代理的输出文件就是完整对话，父代理可读 | 拼接连续续写的几段（00 §3.6） |

## 4. Goal 和截断

三家的 Goal 都没有截断专用的计数或暂停，全靠 loop 层续写：opencode 的 goal 插件只有轮数和停滞上限（`opencode/packages/core/src/plugin/goal.ts:17-18`）；ZCode 的目标续跑循环里没有输出上限逻辑，只在取消时暂停；claude-code 的 `/goal` 只有 blocked 和轮数上限（CC `services/goal/goalState.ts:12-13`）。

## 5. 其他原因的中断（参考）

断网、流提前结束、空闲超时、5xx：opencode、ZCode、claude-code、codex、pi 都自动重试这一步，多数丢弃半截输出重来。ohbaby 已有同样的步重试（`packages/ohbaby-llm/src/client/provider-error.ts:313`），本轮不改。

## 6. 机制通知和用户插话谁在前

| 项目 | 下一次请求里的顺序 | 通知用什么角色 |
|---|---|---|
| pi | 工具错误结果 → 运行时准备的消息 → 插话（`agent-loop.ts:220`、`:276-304`） | tool_result |
| opencode | 工具错误 → 插话（`runner/llm.ts:192-198`） | tool_result；续写提示是合成的 user 消息 |
| ZCode | 工具结果 → 工具异常提醒 → 插话（`turn-tools.ts:308-318`） | 对话中途的 system 消息，放不了时降级为 user + `<system-reminder>` |
| claude-code | tool_result → 插话 → 其他提醒（`src/query.ts:1894-1952`） | meta user 消息 |
| codex | 插话 → developer 提醒（`core/src/session/turn.rs:577-610`） | developer |
| kimi-code | 插话会中止当前请求；新 turn 里用户消息在前、提醒在后 | user + `<system-reminder>` |
| dsh | 按到达先后 | user |

- 有截断通知的项目措辞都是无条件的（pi `agent-loop.ts:503`，opencode `publish-llm-event.ts:60`，ZCode、claude-code 的续写提示）。
- 没有一家因为收到插话就改写或撤掉截断通知。codex 和 claude-code 会因插话中止**还没开始执行的**工具调用，那是另一回事。
- 提示词里的优先级说法：claude-code 说提醒"may or may not be relevant"；opencode 的 goal 提醒写明"not as higher-priority instructions"；ZCode 写明提醒由 harness 注入、不是用户说的。ohbaby 已有"提醒只报告运行状态，不算用户授权"。

## 7. 取舍

| 本轮做法 | 跟谁 | 没跟谁、为什么 |
|---|---|---|
| A、C 续写，不分模式 | opencode、ZCode、claude-code | kimi-code、pi、dsh 不续写，codex 报错；2026-12-03 版本曾跟 kimi-code、pi，用户 2026-12-04 改为统一续写（00 §1.1） |
| B 整批不执行、要求重发，并计入同一个次数 | pi（不执行）、opencode（计入次数） | ZCode、claude-code 照常执行 B 的调用；参数可能不完整，整批不执行没有副作用，代价只是多重发几次 |
| 连续 3 步截断就失败 | opencode | ZCode、claude-code 续 3 次、第 4 次失败；差一次，按用户确认的"连续 3 次"取 |
| 通知不单独存库，回放时派生 | — | opencode、ZCode 存一条隐藏消息，claude-code 只放内存。派生只要一份数据，位置天然紧跟截断消息，排在插话前面（00 §3.4） |
| 最终正文拼接连续续写的几段 | kimi-code 的思路（不续写，截断时交回已写出的全部正文，上限 32KB） | opencode、ZCode、claude-code 只交最后一条，但它们的子代理提示词要求简短汇报，claude-code、opencode 还能让父代理读完整对话；ohbaby 按 §3.6 拼接连续回复，沿用现有的子代理结果通道 |
| 插话按送达顺序进历史 | pi、claude-code、opencode、ZCode、codex、kimi-code 六家都是"送达时才进历史，按写入先后排序" | 由前置议题 [插话送达顺序](../../2026-12-04-steer-delivery-order/README.md) 实现 |
| Goal 不专门处理 | opencode、ZCode、claude-code | 2026-12-03 版本的"连续 3 轮暂停"取消 |
| 通知紧跟被截断消息、插话在后 | pi、opencode、ZCode | — |
| 通知措辞不因插话改写 | pi、opencode | 第一轮外部审查建议有插话时不要求重发，用户否决：先机制、后用户 |
| 子代理失败时附上已写出的正文 | — | 三家子代理失败时只给错误信息；ohbaby 保留开轮时的 C4"子代理正文要交回" |
| 不调高输出上限 | 除 claude-code 外各家 | claude-code 的调高到 64k 由开关控制、默认关闭；ohbaby 默认 32k，且是用户配置 |
| 输入过长与生成中填满窗口 | ZCode 区分成功流和请求拒绝，见 `turn-output-token-continuation.ts:56–67` | ohbaby 在成功流结束后先保存半篇，再强制压缩后续写。输入过长被拒绝仍压缩并重试原步。ZCode 对成功回复的后续压缩按需触发 |
