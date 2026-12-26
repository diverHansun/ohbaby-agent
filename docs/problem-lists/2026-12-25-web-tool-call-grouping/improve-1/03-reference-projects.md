# 3. 优秀项目借鉴

> 路径相对上级目录 `code-cli/`，均为 2026-12-25 的本地代码。

## 3.1 做法与取舍

| 项目 | 做法 | 代码位置 | 本议题 |
| :--- | :--- | :--- | :--- |
| kimi-code（Web） | 连续的思考和工具归成一段，只有一项时不归组；正文、通知和 `task` 子代理工具会断开 | `kimi-code/packages/app-components/src/chatTurnRendering.ts` 的 `assistantRenderBlocks` | 采用主体规则；我们按工具次数算，思考不计数 |
| kimi-code（Web） | 标题按种类计数，写失败数，运行中显示当前操作 | `kimi-code/packages/app-core/src/lib/activitySummary.ts` | 采用 |
| kimi-code（Web） | 运行中展开，结束后收起 | `kimi-code/packages/app-components/src/chat/ActivityRun.vue` | 不采用，用户的诉求是减少占用 |
| opencode | 默认把正文以外的内容都归组；等待审批的工具在收起时也露在外面，不改变组的顺序 | `opencode/packages/tui/src/routes/session/grouping/session.ts` 的 `partitionPending` | 采用 |
| claude-code | 主要归读取和搜索，全屏模式下也归 Bash 命令；看不见的内容跳过，不断组 | `claude-code/src/utils/collapseReadSearch.ts` | 采用“看不见就不断组”；范围按 W1 扩到全部工具 |
| claude-code | 当前操作提示至少停留 700 ms | `claude-code/src/components/messages/CollapsedReadSearchContent.tsx` | 不采用计时器，首版改为组结束前不切换标题形式；W8 之后采用停留的思路，时长 300 ms |
| kimi-code（Web） | 整轮运行期间常驻一行状态；组标题是纯文字，箭头在后 | `WorkingIndicator.vue`、`ActivityRun.vue` | 采用，另加工具图标 |
| deepseek-harness | 状态行整轮常驻，按整轮计时 | `RunningStatus.tsx` | 采用 |
| codex | 有状态行，输出正文时隐藏 | `codex/codex-rs/tui/` | 不采用隐藏，否则又会时有时无 |
| codex | 只归读取、列目录和搜索；失败后仍可续组 | `codex/codex-rs/tui/src/exec_cell/model.rs` | 采用“失败不断组” |

## 3.2 对 02 的影响

- 四种处理方式来自这几家的共同点：正文断开、看不见的跳过、要用户处理的露出来。
- 归组范围比 claude-code 和 codex 宽，与 kimi-code、opencode 一致。代价是命令和修改也会收起，所以标题必须写清次数和失败数。
