# 方案与改动面

## 1. 翻看历史

- 向上滚动，离顶部不到一屏时，自动加载更早的消息。这与 Web 的规则一致。
- 加载后保持阅读位置。全屏模式下不再更换画面标识，由全屏外壳按消息定位。
- 工具组可能跨在两页之间，加载后标识会变。找不到原来的消息时，按新增的行数推算位置。
- 输入框为空时，PageUp / PageDown 翻一屏。输入框有内容时，仍在草稿内移动，与原来相同。

参考项目 opencode、minimax-code 和 claude-code 都把 PageUp / PageDown 用于会话翻页。

## 2. 性能

- 文字更新每 50 ms 合并一次，见 [Web 议题的 02](../../2026-12-26-web-stream-lag/improve-1/02-optimization-plan-and-change-scope.md)。
- 传给消息的可见范围改为整屏移动，滚动一行不再牵动所有消息。文档变短时也会刷新一次，避免屏幕外的占位行进入画面。
- 使用 React 生产版。

`react-production.ts` 在加载 React 期间设置 `NODE_ENV`，加载完立即还原。智能体执行的命令会继承环境变量，如果留着 `production`，`npm install` 会漏装开发依赖。用户自己设置过 `NODE_ENV` 时不做改动。`pnpm dev` 经由 tsx 运行，仍使用开发版。

## 3. 改动面

均在 `packages/ohbaby-cli/` 下：

| 文件 | 改动 |
| :--- | :--- |
| `src/tui/layout/fullscreen-shell.tsx`、`app-shell.tsx` | 翻页、接近顶部的通知、定位兜底、可见范围 |
| `src/tui/app.tsx`、`src/tui/session-recovery.ts` | 加载更早的消息，保持位置 |
| `src/tui/components/prompt/` | 输入框为空时的翻页键 |
| `src/tui/components/message/message-row.tsx` | 屏幕外判断的范围 |
| `src/react-production.ts`、`src/bin.ts`、`tsup.config.ts` | React 生产版 |
