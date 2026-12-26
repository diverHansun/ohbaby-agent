# 3. 优秀项目借鉴

> 路径相对上级目录 `code-cli/`，均为 2026-12-25 的本地代码。只读了代码，没有逐个运行。

## 3.1 工具执行时怎么表示

| 项目 | 执行中 | 结束后 | 是否在动 | 代码位置 |
| :--- | :--- | :--- | :--- | :--- |
| kimi-code | 普通文字色的 `●` | 成功绿 `●`，失败红 `✗` | 普通工具不动；子代理用 spinner | `kimi-code/apps/kimi-code/src/tui/components/messages/tool-call.ts` 的 `statusMarker` |
| minimax-code（代码评审项） | 强调色 `•` | 成功绿 `✓`，失败红 `×`，取消黄 `○` | 不动 | `minimax-code/packages/tui/src/tui/transcript/view.ts` |
| pi | 执行中的背景色 | 成功、失败各一种背景色 | 不动 | `pi/packages/coding-agent/src/modes/interactive/components/tool-execution.ts` |
| Step-Code | spinner，所有行共用一个 200 ms 时钟 | 成功绿 `●`，失败红 `✗` | 动 | `Step-Code/apps/cli/src/ui/view/transcript/step-spinner.ts` |
| opencode | 80 ms spinner | 换成工具自己的图标，失败变红 | 动 | `opencode/packages/tui/src/routes/session/message-parts.tsx` 的 `InlineToolRow` |
| codex | 圆点扫光；终端颜色不足时改为 600 ms 闪动 | 成功绿 `•`，失败红 `•` | 动 | `codex/codex-rs/tui/src/motion.rs` |
| claude-code | 圆点每 600 ms 闪一次 | 成功绿，失败红 | 动 | `claude-code/src/hooks/useBlink.ts` |

## 3.2 取舍

- **采用**：kimi-code、minimax-code 和 pi 的静态状态。我们的底部短句已经有扫光，工具行再动就是重复提示。
- **采用**：minimax-code 用不同符号区分结果的做法，不只靠颜色。
- **备选**：Step-Code 的共享时钟。如果试用后觉得需要看出哪一行在跑，就用它，不让每行各自计时。
- **不采用**：claude-code 的闪点，用户已明确否决；codex 在颜色不足时也会闪，同样不采用。
- **不采用**：pi 的整块背景色。它会让每个工具都像一张卡片，与现有风格不符。
