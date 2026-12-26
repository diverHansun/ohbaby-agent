# 1. 问题基线与当前状态

> 时间口径：分析时代码为 `main@b1222dbe`，工作区干净。以下路径省略前缀 `apps/ohbaby-web/src/ui/`。

## 1.1 问题陈述

1. 每次工具调用占一行。模型每走一步就是一条独立的 assistant 消息，消息之间还有 26 px 间距（`conversation/messages.css` 的 `.ohb-stream-inner`），所以 20 步就是 20 段。
2. 整轮折叠只解决“看不看过程”，没解决“过程太长”。展开后，中间正文被工具行隔开。
3. 失败、被中断和中途插话的轮次不会整轮折叠（`conversation/run-process.ts` 的 `foldable`），会一直摊开。

## 1.2 数据

对本机会话库做了只读统计，只取数量，不看内容。规则与 02 §2.3 一致。

| 项目 | 结果 |
| :--- | ---: |
| 参与归组的工具调用 | 4,015 次 |
| 落在 2 次及以上的组里 | 3,831 次（95%） |
| 2 次及以上的组 | 650 个 |
| 每组次数：中位数 / p90 / 最大（含单次） | 3 / 7 / 66 |
| 含失败调用的组 | 95 个 |
| 组内不超过 3 类工具 | 641 个（98.6%） |

样本来自一台机器，只能说明量级。

## 1.3 现有渲染过程

```
后端消息 → visibleConversationMessages（过滤）→ timelineItems（排序）
        → projectRunProcesses（整轮折叠）→ MessageRow → ToolCard
```

- `conversation/ConversationStream.tsx` 的 `visibleConversationMessages` 去掉重试时作废的消息和三种只给模型看的输入。
- `conversation/MessageRow.tsx` 按 `callId` 把调用和结果配成一对，再逐条画出 `ToolCard`。
- 子代理由 `session/DelegationRow.tsx` 渲染，后台命令由 `conversation/BackgroundTaskEntry.tsx` 加一条入口。
- 一条消息没有可见内容时，外层会被 CSS 的 `:empty` 规则隐藏，不占间距。整轮折叠用的是另一种办法：给外层加 `hidden`，内容不卸载。

## 1.4 后端消息与字段

协议在 `packages/ohbaby-sdk/src/contract/snapshot.ts` 和 `execution.ts`，投影在 `packages/ohbaby-agent/src/adapters/ui-state/persistent-store.ts` 的 `messageToUiMessage`。

| 内容 | 识别字段 | 现在怎么显示 |
| :--- | :--- | :--- |
| 中间正文 | `text` part，非空 | 显示 |
| 思考块 | `reasoning` part，写完后带 `endReason`。旧的 `reasoningByMessageId` 仍有代码，但当前客户端不再往里写流式内容 | 没有 `endReason` 时展开，有了就折叠 |
| 工具调用与结果 | `tool-call` / `tool-result`，用 `callId` 配对 | 一行 |
| 执行阶段 | `execution.phase`、`outcome`、`review` | 图标、耗时、拒绝原因 |
| 找不到调用的结果 | 只有 `tool-result` | 单独一行 |
| `todo_*`、`select_tools`、`history` | 后端 `HIDDEN_TRANSCRIPT_TOOLS` 与前端 `HIDDEN_TOOL_NAMES` | 不显示，只留 `hiddenToolCalls` |
| 用户消息 | `role: "user"` | 显示 |
| 中途插话 | `runtimeInputKind: "user-steer"` | 显示 |
| 主代理发给子代理的话 | `runtimeInputKind: "subagent-message"` | 在子代理页显示 |
| 子代理状态、子代理结果、后台任务结果 | `subagent-status`、`subagent-result`、`background-task-result` | 不显示 |
| 压缩消息 | `metadata.kind: "context-compaction"` | 一行提示 |
| 中断说明 | `metadata.kind: "lifecycle-interruption"` | 显示；失败轮次里隐藏 |
| 输出超限 | `outputLimit` | 消息末尾一行提示 |

两条事实直接影响方案：

- **归组要细到 part，不能按整条消息分。** 库里有 540 多条消息是“正文在前、工具在后”，正文要断开上一组，后面的工具要开始新的一组。
- **不显示的输入不能断组。** 按 02 的规则统计，有 22 条这样的输入夹在一组工具中间。用户看不到它们，如果断开就会出现两行挨着的汇总，看不出原因。

## 1.5 归组会碰到的现有行为

| 行为 | 位置 | 风险 |
| :--- | :--- | :--- |
| 向上加载更早消息后保持阅读位置 | `ConversationStream.tsx` 的 `restoreReadingRow` | 组可能跨页。旧页加载后，原来的组标题行并入更早的组，按消息 ID 找不到可见行，画面会跳 |
| 搜索跳转 | `ConversationStream.tsx` 的 `anchorMessageId` | 搜索只匹配正文（后端 `search-visibility.ts` 的 `SEARCH_PART`），正文不会进组，所以只需沿用展开整轮的逻辑 |
| 工具展开状态 | 主会话和侧边对话存在 `ToolCard` 自己的状态里；只有子代理面板提供 `ConversationPresentation` 的 `tools` | 收起组时如果卸载成员，已展开的工具会丢状态 |
| 整轮展开状态 | `ConversationStream.tsx` 的 `expandedRuns` | 消息流卸载后就没有了，不跨会话保存 |
| 等待提示 | `ExecutionProgress.tsx` 的 `ModelWaiting` | 这一步已有思考内容时不显示“思考中” |
| 排队的插话 | `deliveryPending` 的消息始终排在最后 | 按位置判断“组后面有没有内容”会误判 |
| 审批 | `permissions/ApprovalPanel.tsx` | 审批面板在输入框位置，消息流里仍要能看到是哪一条在等 |
| 自动把 bash 转后台 | 结果的 `details.mode: "background"` | 调用时不知道，结果回来才知道，组会在那一刻变化 |

## 1.6 测试现状

`run-process.unit.test.ts`、`MessageRow.unit.test.tsx`、`history-autoload.unit.test.tsx` 和 `ConversationStream.unit.test.tsx` 覆盖了整轮折叠、消息行、历史加载和滚动。没有跨消息合并显示的测试。
