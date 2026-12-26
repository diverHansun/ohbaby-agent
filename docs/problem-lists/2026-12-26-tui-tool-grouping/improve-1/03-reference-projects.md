# 3. 参考项目

> 2026-12-26 核对 `code-cli/` 下的源码。只看终端界面。

## 3.1 归组的写法

| 项目 | 归组范围 | 一组里有多种工具 | 只有一次 | 失败 |
| :--- | :--- | :--- | :--- | :--- |
| codex | 读取、列目录、搜索 | `Explored` 下面逐条列出，连续的读取合成一行文件名 | 同左 | 该行末尾写 `(exit N)` |
| claude-code | 读取、搜索等 | 一句话：`Searched for 2 patterns, read 3 files` | 也写成次数 | 不写 |
| kimi-code | 几乎所有工具 | 一句话：`Read 3 files, searched 2 patterns` | 整组只有一次时显示原内容 | 写数量 |
| opencode | 读取、搜索、网页 | 一句话：`Explored: 3 reads, 2 searches` | 也写成次数 | 不写 |
| minimax-code | 读取、列目录、搜索 | `Explored 4 operations`，默认在下面逐条列出 | 整组只有一次时照常显示 | `· 1 failed` |
| pi、Step-Code | 不归组 | — | — | — |

- claude-code、kimi-code 和 minimax-code 统计文件时会去掉重复的文件。没有项目用 `×6` 这种写法。
- 执行中：claude-code 显示当前这一项；kimi-code 只在变慢时显示；opencode 不显示。

## 3.2 留白

claude-code、opencode、kimi-code、minimax-code、pi 和 Step-Code 都会在正文与工具之间空一行。minimax-code 的连续工具之间不空行，与本议题的 G2 相同。

## 3.3 取舍

- **采用**：未定型的组留在实时区（codex）；一组写成一句话（claude-code、kimi-code）；标题写失败数量（kimi-code、minimax-code）；正文与工具之间空一行。
- **不同之处**：每类工具都只有一次时逐条显示。claude-code 和 kimi-code 会写成 `Read 1 file, …`，看不到读了什么。
- **不采用**：逐条列出每次调用（codex、minimax-code），真实会话里最大的一组有 154 次。

## 3.4 源码位置

- codex：`codex-rs/tui/src/exec_cell/{model,render}.rs`
- claude-code：`src/utils/collapseReadSearch.ts`、`src/components/messages/CollapsedReadSearchContent.tsx`
- kimi-code：`apps/kimi-code/src/tui/utils/group-view.ts`
- opencode：`packages/tui/src/routes/session/group-view.tsx`
- minimax-code：`packages/tui/src/tui/transcript/view.ts`
