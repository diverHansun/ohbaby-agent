# 2. 优化方案与改动面

> 决策依据见 [00 §2](./00-discussion.md#2-已确认)。

## 2.1 方案总览

工具行左侧固定 2 列放标记。标记不动，状态变化时换符号和颜色。动效只有底部短句的扫光。

```
✓ read src/store/events.ts · 1–120
✓ bash pnpm typecheck · 14s
✗ bash pnpm test events · 6s ⚠ error
    2 tests failed
● bash pnpm test transcript · 21s
○ edit src/store/events.ts

Working…                               ← 只有这一行在扫光
```

## 2.2 设计决策

| 决策 | 选择 | 理由 | 放弃的选项 | 代价 |
| :--- | :--- | :--- | :--- | :--- |
| 工具行是否有动效 | 静态 | 底部扫光已经说明还在工作；长命令还有秒数在走 | 共享时钟的慢速 spinner（Step-Code 的做法）：能看出是哪一行在跑，但会与扫光叠加 | 关闭动画且命令不满 2 秒时，只能靠符号分辨 |
| 符号 | `○ ● ✓ ✗` | 不看颜色也能分辨；前三个与 `components/todo-panel.tsx` 一致 | 全用 `●` 只换颜色（kimi-code 的做法）：色弱或无色终端里分不清执行中和成功 | 完成的 `✓` 会比较多 |
| 耗时位置 | 跟在标题第一行后面 | 眼睛不用横跨整行 | 右对齐 | 标题可用宽度略减 |
| 耗时门槛 | 满 2 秒 | 读文件之类的短调用不需要数字 | 一直显示 | 无 |

## 2.3 状态对照

| 状态 | 标记 | 颜色（`theme`） |
| :--- | :--- | :--- |
| `preparing`、`queued`、`waiting-predecessor` | `○` | `text.dim` |
| `awaiting-approval` | `○` | `status.waiting` |
| `executing` | `●` | `status.accent` |
| 成功，包括后台命令启动成功 | `✓` | `tool.success` |
| `error`、`timed-out`、`rejected` | `✗` | `tool.failed` |
| `cancelled` | `✗` | `text.dim` |

- 判断顺序：先看 `outcome`；没有 `outcome` 但结果有错误，或调用状态为失败，用红色 `✗`；再看 `phase`；没有 `execution` 的旧记录按调用状态判断。崩溃恢复的记录走第二条。
- 找不到调用的结果没有标题行，不加标记，保留左侧 2 列空白。
- 异常原因的文字保留，不能只靠符号表达。

## 2.4 布局规则

1. 标记列宽固定为 2，不参与压缩。正文宽度等于总宽减 2，执行前、执行中、执行后都相同。
2. 耗时与异常原因接在标题第一行末尾，标题宽度要先扣掉预留宽度：
   - 执行中固定预留 10 列，够放 ` · 59m 59s`。耗时出现或变长都不会引起折行；超过 1 小时放不下时，执行中不显示耗时，结束后再显示。
   - 结束后按实际后缀的宽度预留，没有后缀就不预留。
   - `wrapAnsi` 对所有行用同一个宽度，所以标题的每一行都按扣除后的宽度折行，正文宽度不受影响。
   - 预留由主会话主动开启。侧边对话和子代理浏览器不显示耗时，标题宽度不变。
3. 标题本来就有两行时（bash），耗时仍在第一行末尾。
4. 实时区域裁剪后如果标题行不在画面里，就不画标记和耗时。
5. 整块渲染和逐行渲染的结果必须一致。逐行渲染时，只有第一行有标记和耗时，其余行左侧留 2 列空白。
6. 极窄终端放不下时，先省略耗时，再缩短标题，标记始终保留。

## 2.5 分阶段实施

### Stage 1：标记与耗时

- `components/message/message-row.tsx`：把 `spinner` 与 `text` 两条工具渲染路径合成一条，加标记列，移动耗时。
- `components/message/parts/tool-display.ts`：标题宽度与正文宽度分开，支持预留。
- `components/execution-duration.tsx`：让工具行能判断是否满 2 秒。底部短句也用这个 hook，它的显示不能变。
- `components/transcript/live-tail-window.ts`：跟随新的 part 结构，落实 §2.4 第 4 条。
- `components/transcript/replayable-transcript.tsx`：`splitPartRows` 落实 §2.4 第 5 条。
- `components/side-chat-panel.tsx`：在工具标题前加标记，其余行左侧补 2 列空白。
- `components/subagent-browser.tsx`：只适配 part 结构，显示不变。
- 完成定义：04 的 T1–T8 和 T10 通过。

### Stage 2：清理与文档

- 确认没有其他引用后，删除 `components/spinner.tsx`，以及 `theme/tokens.ts`、`theme/index.tsx` 里的 spinner 字段和对应测试。目前只有 `message-row.tsx` 使用这个组件。
- 更新 `docs/ui/components/message/parts/tool-part.md` 里的状态图标和 spinner 说明；同步处理 `docs/ui/components/shared/spinner.md`，以及 `shared/index.md`、`components/index.md` 里的对应条目。
- 完成定义：T9 通过，并在真实终端里走查。

两个阶段在同一分支完成，没有数据和协议迁移。

## 2.6 风险与回滚

| 风险 | 处理 |
| :--- | :--- |
| 部分中文终端把 `○ ● ✓` 画成两列宽 | 待办面板已在用同样的符号；走查时在用户常用的终端确认 |
| 行数算错导致实时区域跳动 | §2.4 第 2 条，T5、T6 验证 |
| 用户觉得工具行太静 | 只需把 `●` 换成共享时钟的 spinner，布局不用改 |

回滚时还原该分支即可。

## 2.7 不在本轮

- TUI 工具归组。
- 底部短句的样式和文案。
