# 参考项目

> 本轮决定见 [00](00-discussion.md)。2026-12-04 由子代理逐个读本机代码整理，路径省略 `code-cli/<项目>/` 前缀，行号是调研时的快照。标"未证实"的是代码里没找到或没读完的。

## 1. 两条通道：插话和排队

七个项目都有两条通道：一条在当前 turn 的下一个步边界送达（插话），一条等整个 turn 结束再送（排队）。直接按回车时，四个项目默认插话，三个默认排队。

| 项目 | 回车默认 | 另一条通道 | 依据 |
|---|---|---|---|
| pi | 插话 | Alt+Enter 排队 | `packages/coding-agent/src/modes/interactive/interactive-mode.ts:3617-3623`、`core/keybindings.ts:68-71`；循环在每次回复前取插话，只在本要停下时取排队（`packages/agent/src/agent-loop.ts:185-247`） |
| claude-code | 插话（优先级 `next`，工具跑完后取） | 无用户按键；斜杠命令等 turn 结束 | `src/types/textInputTypes.ts:271-289`、`src/query.ts:1841-1870` |
| opencode | 插话 | TUI `<leader>return`、Web Mod+Enter 排队；Web 可设默认 | `packages/core/src/session/inbox.ts:67-78`、`session/prompt.ts:52`、`tui/src/config/keybind.ts:203` |
| ZCode | 排队 | 修饰键切换；排队模式下修饰键直接打断当前 turn | `runtime/methods/steering.ts:484-495`、`packages/shared/src/validationAppSettings.ts:572` |
| codex | 插话 | Tab 排队 | `codex-rs/tui/src/bottom_pane/chat_composer.rs:889-890` |
| kimi-code | 排队 | Ctrl-S 转插话；插话会中止正在进行的请求 | `apps/kimi-code/src/tui/config.ts:201`、`packages/core/src/loop/loop-actor.ts:651-662` |
| dsh | 排队 | Cmd/Ctrl+Enter 切换 | `packages/core/agent-loop/src/agent.ts:176-186`、`client/ui-conversation/src/submission-settings.ts:18` |

ohbaby 默认排队、点 Steer 转插话，和 ZCode、kimi-code、dsh 同类。本议题不改。

## 2. 什么时候写进历史、按什么排序

| 项目 | 什么时候进历史 | 排序依据 | 会不会出现 ohbaby 的错位 | 依据 |
|---|---|---|---|---|
| pi | 步边界取出、追加到上下文时 | 父子链 | 不会；有测试"准备请求之后不再取插话" | `agent-loop.ts:220-224`、`session-manager.ts:1243-1252`、`agent/test/agent-loop.test.ts:1581-1623` |
| claude-code | 工具跑完后统一取出，作为附件追加 | 父子链 | 不会 | `src/query.ts:1864-1904`、`utils/sessionStorage.ts:1086-1090` |
| opencode | 到达时进收件箱表；步边界提升进消息表 | 持久事件序号 | 不会；注释写明"准备上下文期间接受的输入归这个边界" | `session/runner/llm.ts:195-210`、`projector.ts:820-827`、`history.ts:212` |
| ZCode | 回复入库之后取出写入 | 自增序号 | 不会；注释提到持久化续写消息是为了避免前缀变化、缓存失效 | `runtime/methods/turn-stop.ts:183-212`、`adapters/.../repositories/messages.ts:74-94` |
| codex | 每次采样开始前取出并记录 | 追加顺序 | 不会；有测试保持轮间顺序 | `core/src/session/turn.rs:550-586`、`tests/suite/pending_input_persistence.rs:386` |
| kimi-code | 下一轮开始时追加 | 日志序号 | 不会 | `core/src/loop/loop-actor.ts:1050-1052`、`core/src/loop/record.ts:115-134` |

六家都是"送达时才进历史，按写入先后排序"，没有一家用到达时间排序。opencode 和 ohbaby 最像：都在到达时就持久化（防止崩溃丢失），但 opencode 存在单独的收件箱表，到步边界才进消息表。本议题保留 ohbaby 现有的"到达时写消息行"（输入记录对消息有外键），改为在第一次登记请求时定它的位置，效果相同，不加表。

## 3. 送达前在界面上怎么显示、送达后在哪

| 项目 | 送达前 | 送达后的位置 |
|---|---|---|
| pi | 编辑器上方的淡色区域，"Steering: …"，Alt+Up 拉回编辑 | 送达的边界，当前回复和工具输出之后 |
| claude-code | 输入框上方的淡色用户消息，按上键可编辑 | 工具结果之后，作为普通用户文字显示 |
| opencode Web | 插话以"sending"状态显示在时间线里，可转排队或删除 | 步边界 |
| ZCode | 时间线里的用户气泡，标"Waiting to steer the current run…" | 模型步边界 |
| codex | 输入框上方预览，分"下一次工具调用后发送""turn 结束时发送"等几组 | 服务端回执到达时，采样边界 |
| kimi-code | 转插话后立刻进对话，带 `steerPending` 标记；失败放回队列 | 中止点，等同边界 |
| dsh | 当前 turn 状态行之后的待送达气泡 | 下一步 |

ohbaby 本轮：点 Steer 后立刻以普通消息气泡显示在对话末尾，不加任何提示或标记，送达后原地显示送达时间（00 §4.3、C9）。显示在对话里这一点和 ZCode、kimi-code、dsh 一致；它们送达前都加标记，ohbaby 按用户要求不加。

## 4. 主代理插话子代理

| 项目 | 做法 |
|---|---|
| claude-code | SendMessage 给运行中的子代理：放进待送达队列，返回"会在它下一次工具轮次送达"；子代理按附件取出，和用户插话同一条路径、不同队列（`packages/builtin-tools/src/tools/SendMessageTool/SendMessageTool.ts:917-927`、`src/utils/attachments.ts:1137-1150`） |
| opencode | 再次调用 subagent 工具，走子会话的收件箱，默认插话，和用户输入同一机制（`core/src/tool/plugin/subagent.ts:165-172`） |
| ZCode | 协调者调用 `steerTurn`，和用户插话同一条（`core/src/subagent/message-steering.ts:30-50`） |
| codex | `send_input` 插进子代理当前 turn，或先打断（`core/src/tools/handlers/multi_agents/send_input.rs:78-102`） |
| dsh | `send_message` 走 `agent.steer`，和用户插话同一条（`packages/subagent/subagent/src/manager.ts:588-597`） |
| kimi-code | 子代理运行中不允许再发 |

能发的五家里，四家和用户插话共用同一机制。ohbaby 的主代理插话子代理本来就和用户插话共用输入存储，本议题统一改写入时机，两种情况一起解决。

## 5. 没送达就结束

| 项目 | 做法 |
|---|---|
| pi | Esc 时把插话和排队内容都放回编辑器 |
| claude-code | 取消后队列保留，空闲时作为新一轮执行；拒绝审批时放回输入框 |
| opencode | 留在数据库里；恢复时重新唤醒插话；崩溃有 `wake_on_restart` |
| ZCode | 打断时把待送达的插话转成排队，下一轮执行 |
| codex | 打断时放回输入框；Esc 时把待送达插话立刻作为新一轮提交 |
| kimi-code | turn 结束后取出到下一轮（取消后是否自动发出未证实） |
| dsh | 取消时清空，除非设了保留 |

各家不一致。ohbaby 已有决定：Stop 后未送达的插话显示"Not processed"，由用户点 Resend（执行可靠性 improve-4 D12、Goal 升级 improve-5），本议题不改，只保证它们仍能显示（00 §4.2）。

## 6. 取舍

| 本轮做法 | 跟谁 | 没跟谁、为什么 |
|---|---|---|
| 送达时写进历史，按写入先后排序 | 六家全部 | — |
| 到达时持久化，送达时才定位置 | opencode（收件箱 + 步边界提升） | pi、codex、kimi-code 放在内存里，崩溃会丢；ohbaby 现在就持久化，不倒退 |
| 消息行原地改位置，不另建收件箱表 | — | opencode 用单独的表；ohbaby 的输入记录对消息有外键，原地改写入时间改动最小 |
| 点 Steer 后立刻以普通气泡显示在对话末尾，不加标记 | 显示位置同 ZCode、kimi-code、dsh | 这三家送达前都加标记（"Waiting to steer…"、`steerPending`、待送达气泡），pi、claude-code、codex 放在输入框上方；用户要求"立刻发出"、只显示气泡（00 C5、C9） |
| 主代理插话子代理和用户插话同一规则 | claude-code、opencode、ZCode、dsh | — |
| 未送达的由用户重发 | — | 各家不一致；沿用 ohbaby 既有决定 |
| 不改两条通道和默认值 | ZCode、kimi-code、dsh（默认排队） | pi、claude-code、opencode、codex 默认插话；不在本议题范围 |
