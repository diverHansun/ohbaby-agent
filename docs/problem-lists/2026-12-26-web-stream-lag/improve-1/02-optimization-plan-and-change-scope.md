# 方案与改动面

## 1. 方案

**合并文字更新。** `createSessionSync` 新增可选参数 `textFlushMs`。只有文字变长时，最多每 50 ms 通知一次界面；其他任何变化都立即通知，并带上之前积下的文字。`getState()` 始终返回最新内容。

50 ms 沿用 TUI 合并器 `STREAMING_UI_FLUSH_MS` 的取值。合并放在 SDK，Web、App 和 TUI 不用各写一份。

**处理积压时让出主线程。** 连续处理超过 50 ms，就让出一次。这里用 `MessageChannel`，不用定时器，因为浏览器会放慢后台标签页的定时器。

**自动滚动不再重设定时器。** 已经安排了滚动，就等它执行。

## 2. 改动面

| 文件 | 改动 |
| :--- | :--- |
| `packages/ohbaby-sdk/src/sync/session-sync.ts` | `textFlushMs`、`flush()`，判断是否只有文字变长 |
| `apps/ohbaby-web/src/api/daemon/client-sync.ts` | 启用合并；装入更早的消息前先 `flush()` |
| `apps/ohbaby-web/src/api/daemon/events.ts` | 处理积压时让出主线程 |
| `apps/ohbaby-web/src/ui/conversation/ConversationStream.tsx` | 自动滚动的定时器 |
| `packages/ohbaby-cli/src/tui/session-recovery.ts` | 启用合并 |

## 3. 注意事项

- 真实事件会重复携带 `reasoningMissing: false`、`historyInvalidated: false` 和空的 `removedMessageIds`。判断时要看值有没有变，不能看字段在不在。
- 事件以后新增的字段默认算“其他变化”，会立即通知，不会被误合并。
- 更早的一页消息可能比界面已知的内容新。装入前不先 `flush()`，这一页会被当作过新而丢弃。
