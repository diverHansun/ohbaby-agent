# 1. 问题基线与当前实施状态

> 时间口径：`main@215f842c`（2026-12-08）。路径相对仓库根目录。

---

## 1.1 问题陈述

后端加上 `history` 后，如果前端不做处理，它会和其他工具一样显示：

- Web 显示一张工具卡片；
- TUI 显示工具名加主要参数的一行，并且可以展开。

用户会看到大量回查细节，比如关键词、消息 id、整页历史记录。这些对用户没有意义，还会把真正的工作淹没。

---

## 1.2 Web 现状

- **工具卡片**：`apps/ohbaby-web/src/ui/conversation/tool-card.tsx` 渲染工具卡片。运行中的工具名带 `ohb-tool-executing` 类（`tool-card.tsx:196`），扫光动画定义在 `messages.css:397-418`，并且已经处理了 `prefers-reduced-motion`。
- **隐藏工具的先例**：todo 工具不显示在对话流里。主要的隐藏发生在后端：`packages/ohbaby-agent/src/core/message/origin.ts:17` 的 `HIDDEN_TRANSCRIPT_TOOLS` 让这些 part 不进入快照，`adapters/ui-state/persistent-store.ts:305` 再给这条消息打上 `hiddenToolCalls: true`。`run-process.ts:85` 靠这个标记判断「这一步调过工具，正文不是最终回答」。前端的两个过滤函数只是兜底：
  - `MessageRow.tsx:251` 的 `filterTodoToolParts`：在消息内部，把 `todo_read` 和 `todo_write` 的调用和结果过滤掉；
  - `MessageRow.tsx:275` 的 `filterTodoToolMessages`：在消息列表层面做同样的过滤，由 `ConversationStream.tsx:263` 调用。
  - 两处都把工具名写死在代码里。
- **安静文字的先例**：`ExecutionProgress.tsx` 里有「Quiet text rather than a card」这样的淡色文字行，用来显示提示信息，不用卡片。

## 1.3 TUI 现状

- **隐藏名单**：`packages/ohbaby-cli/src/tui/store/events.ts:1630` 的 `HIDDEN_TRANSCRIPT_TOOLS` 包含 `select_tools`、`todo_read`、`todo_write`，这些工具不进入 transcript。
- **工具行渲染**：`packages/ohbaby-cli/src/tui/components/message/message-row.tsx` 里，`pairToolCallResult`（`:191`）配对工具调用和结果，`renderMessageParts`（`:267`）逐个渲染；运行中的工具走 `<Spinner>` 分支（`:376`）。单次工具调用的文字行由 `parts/tool-display.ts` 的 `renderToolDisplay` 生成。
- **扫光文字**：`packages/ohbaby-cli/src/tui/components/shimmer-text.tsx:110` 的 `ShimmerText`，目前只用于底部的 working spinner，自带一个脉冲符号 ✻。

## 1.4 Web 设置页现状

- 导航和区块：`apps/ohbaby-web/src/ui/settings/sections.ts` 的 `SETTINGS_SECTIONS` 定义 6 个区块的顺序；`SettingsDialog.tsx` 的 `Section` 按 id 切换渲染；`SettingsDialog.integration.test.tsx:180` 精确断言了导航顺序。
- 读写样板：`SearchSection.tsx` 用 `useSettingsResource(settings, "search", visible)` 读取，`settings.updateSearch(patch)` 写入。数据链路是 `api/daemon/settings-client.ts`（`SettingsApi`）→ `runtime/settings-layer.ts`（`READERS`、`DOMAIN_KINDS`、写队列）→ `store/settings-cache.ts`（`SettingsData`）。开发用的假数据在 `dev/mock-settings.ts`。
- 设置页里还没有开关控件。现有表单都是「改完点 Save」。

---

## 1.5 SWE 原则审视

- Web 和 TUI 各有一份「隐藏哪些工具」的名单。`history` 运行中要换一种显示，结束后才隐藏，所以不能整类放进隐藏名单，只能在现有过滤里加一个「已有结果才隐藏」的条件。
- Memory 页只有一个开关，照 Web search 的读写链路加一个资源即可，不需要表单、草稿和 Save。
- 需要的只是一个「按名字把相邻的 `history` 调用折成一行」的小函数，再加一个渲染一行淡色文字的组件。Web 复用现有的扫光样式，TUI 复用现有的工具 spinner。
- `history` 只在前端隐藏，后端不打 `hiddenToolCalls` 标记，所以前端隐藏时要自己补上这个标记，否则「正文 + 已结束回查」的那一步会被误当成最终回答。
- 不需要为此建立通用的「工具显示注册表」。目前只有一个工具需要特殊显示，等以后真有第二个再抽象。
