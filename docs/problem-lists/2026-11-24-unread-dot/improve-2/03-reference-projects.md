# 3. 参考项目借鉴

> 本文记录 2027-01-01 对 `code-cli/` 下项目的核查结果，只记已读状态怎么共用。蓝点的样式和位置见 [improve-1 的 03](../improve-1/03-reference-projects.md)。

## 3.1 各项目的做法

| 项目 | 已读存在哪 | 怎样算看过 | TUI |
|---|---|---|---|
| opencode | 数据库，会话表的 `time_viewed` 列，用 `max` 保证只增不减 | 窗口或终端有焦点 | 上报 |
| codex | 数据库，单独的 `thread_read_receipts` 表，带版本号防止旧请求覆盖 | 会话正显示在有焦点的界面里 | 上报，并在恢复列表里显示 |
| ZCode | 数据库的 `unread_at` 列，清除时比对看到的值 | 点开会话 | 未核查 |
| dsh | 后端共享的已读状态 | 页面可见且有焦点 | 未核查 |
| pi-web | 蓝点存本地，已读时间存服务端 | 可见、有焦点，且 2 分钟内有操作 | 无 |
| kimi-code | 只存本地 | 选中会话 | 未核查 |

主要出处：

- opencode：`packages/core/src/session/projector.ts` 的 `SessionEvent.Viewed`，`packages/tui/src/context/session-tabs.tsx`
- codex：`codex-rs/state/src/runtime/thread_read_state.rs`，`codex-rs/tui/src/app_server_session/read_state.rs`
- ZCode：`packages/services/src/session/taskIndexRepo.ts` 的 `clearTaskUnreadIfMatches`
- dsh：`packages/client/ui-session-status/src/client/acknowledge.ts`
- pi-web：`frontend/pi-web/lib/unread-markers.ts`、`lib/user-attention.ts`
- kimi-code：`packages/app-client/src/stores/sessionViews.ts`

## 3.2 采用

- **存储用 opencode 的做法**：会话表加一列，存看到的那一轮的结束时间，写入时只增不减。迟到的旧请求不会盖掉新回答，不需要版本号。
- **记已读时不改更新时间**：opencode 也特意保留了 `time_updated`。
- **有焦点才算看过**：opencode、codex、dsh 都这样做。
- **TUI 一定要上报**：opencode 的注释写明，其他端依赖 TUI 上报用户看过什么。

## 3.3 不采用

- **opencode 的焦点初始值**：它的 TUI 在收到焦点信号或按键之前，不算有焦点。我们默认有焦点（00 D3），因为用户刚在这个终端里敲了启动命令。
- **codex 的版本号**：它支持手动标为未读，需要区分先后。本轮没有这个功能，比较时间就够了。
- **opencode 的实时事件和退避重试**：本轮沿用定时刷新。上报失败时，会话还开着就在下一次刷新后再报。
- **pi-web 的“2 分钟内有操作”**：会漏掉用户盯着屏幕等回答的情况。
