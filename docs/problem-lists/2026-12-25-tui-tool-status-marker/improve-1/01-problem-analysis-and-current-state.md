# 1. 问题基线与当前状态

> 时间口径：分析时代码为 `main@b1222dbe`，工作区干净。以下路径省略前缀 `packages/ohbaby-cli/src/tui/`。

## 1.1 问题陈述

| 编号 | 问题 | 依据 | 核实方式 |
| :--- | :--- | :--- | :--- |
| P1 | 耗时离标题很远。标题一长，耗时会占住右侧，把标题挤成多行 | `components/message/message-row.tsx` 的 `MessageParts` 把整块文字和 `ToolDuration` 横排 | 60 列终端的临时渲染测试 |
| P2 | 工具有多行输出时，耗时按整块最宽的一行往右推。只出现在整块渲染的路径，见 §1.3 | 同上 | 临时渲染测试 |
| P3 | 工具结束后没有标记，成功与否要读文字 | 结束后走 `renderTextPart`，左侧只留 2 列空白 | 临时渲染测试 |
| P4 | 工具 spinner 与底部扫光同时在动 | `components/spinner.tsx` 与 `components/shimmer-text.tsx` | 读代码 |
| P5 | 并行几个工具就有几个 80 ms 定时器，各转各的 | `components/spinner.tsx` 的 `SPINNER_INTERVAL_MS` | 读代码 |
| P6 | 很短的调用会闪一下 spinner 就消失 | 进入 `executing` 立即显示 | 读代码推断 |

临时测试已删除，没有留在仓库里。

## 1.2 现有状态与显示

| 执行状态 | 现在的显示 |
| :--- | :--- |
| `preparing`、`queued`、`waiting-predecessor` | 2 列空白加标题 |
| `awaiting-approval` | 2 列空白加标题，黄色文字说明 |
| `executing` | spinner 加标题 |
| 成功 | 2 列空白加标题 |
| 失败、超时、取消、被拒绝 | 2 列空白加标题，末尾 `⚠` 加原因 |

执行中的 spinner 正好占 2 列，结束后左侧也空 2 列（`pairedPartIndent`）。所以加一列标记不用改正文宽度。

## 1.3 渲染路径

工具行都由 `renderMessageParts` 生成内容，但画法有三种：

| 路径 | 用在哪里 | 画法 |
| :--- | :--- | :--- |
| 整块渲染 | 还没写入滚动区的工具（`components/transcript/live-tail.tsx`），包括已结束、但排在未完成工具后面的；以及全屏记录、不支持滚动区的终端 | 一个工具一块，耗时在块的右侧，P1 和 P2 都会出现 |
| 逐行渲染 | 已写入滚动区的内容（`components/transcript/replayable-transcript.tsx` 的 `splitPartRows`） | 拆成一行一行，只有第一行带耗时，P2 不出现 |
| 纯文字 | 侧边对话（`components/side-chat-panel.tsx`）、子代理浏览器（`components/subagent-browser.tsx`） | 只取文字，没有 spinner 和耗时 |

同一个工具从执行到写入滚动区，会从第一种画法换成第二种，耗时的位置可能跟着变。

## 1.4 约束

- **已提交的内容应当稳定。** 写进终端滚动区的行一旦变化，会触发整屏清除重画（`replayable-transcript.tsx` 的 `needsReplay`）。正常结束的工具在提交前已是最终状态；会话停下或出错时，未完成的工具也会被提交（`store/transcript.ts` 的 `splitTranscript`），之后状态更新就会重画一次。
- **恢复的记录可能没有结果类型。** 进程崩溃后，恢复程序把工具写成 `phase: "ended"` 加一条错误，但不写 `outcome`（`packages/ohbaby-agent/src/runtime/execution-recovery/history.ts`）。
- **行数要算得准。** `components/transcript/live-tail-window.ts` 用文字里的换行数裁剪实时区域。耗时变长时如果引起折行，算出的行数就会错。
- **裁剪后可能没有标题行。** 长输出只保留尾部时，标记和耗时不应该挂到输出的某一行上。

## 1.5 文档与实现的差距

| 文档 | 写的 | 实际 |
| :--- | :--- | :--- |
| `docs/ui/components/message/parts/tool-part.md` | 每种状态都有图标 | 只有执行中有 |
| `docs/problem-lists/2026-10-01-tui-pi-migration/README.md` | 只保留一种活动效果 | spinner 与扫光同时存在 |

## 1.6 测试现状

`message-row.unit.test.tsx` 和 `live-tail-window.unit.test.ts` 覆盖了工具行和裁剪，其中有断言要求完成的工具不出现 `✓`、`✗`，需要随方案修改。`transcript-viewport.flicker.contract.test.tsx` 关闭了动画，也没有执行中的工具，测不到工具行的重绘。没有测试覆盖耗时与标题的相对位置。
