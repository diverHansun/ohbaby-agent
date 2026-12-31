# 1. 现状与问题分析

> 基线：`ee185c44`。路径省略前缀 `packages/ohbaby-agent/src/`。数据来自 2026-12-30 的本机数据库，共 134 个可导出的会话。

## 1.1 结论

导出的主干仍然正确：收集一次，得到 `ExportDocument`，再分别渲染成 JSONL 和 HTML。134 个会话的消息顺序与数据库一致，已回退的消息、系统提醒、skill 正文和 model-state 都没有泄漏。

问题有两类：

1. **内容边界过时。** improve-1 之后消息模型有了新内容，`collect.ts` 的白名单没有跟上。
2. **HTML 按数据库的消息逐条排版。** 一轮回答往往由几十条消息组成，页面因此又长又散。

## 1.2 内容问题

| # | 问题 | 证据 | 影响 |
|---|---|---|---|
| P1 | 图片丢失 | `exportPart` 不读 `TextPart.media` 和 `ToolState.media`（`services/session-export/collect.ts`；字段见 `core/message/types.ts`） | 1 条提问和 12 次工具结果的图片丢失 |
| P2 | 失败的回答消失 | `exportMessage` 在 `parts.length === 0` 时直接跳过，没有看 `info.error` | 24 条，只剩用户提问 |
| P3 | 未发送的输入被当成正式消息 | 界面用 `positionedForTranscript` 判断（`adapters/ui-state/source-session-projection.ts`），导出没有判断 | 读者误以为 AI 已经看到这句话 |
| P4 | 内部通知在 HTML 中展开 | 收集后变成 `role: "system"` 并保留全文；Web 和 TUI 都会隐藏（`ConversationStream.tsx`、`transcript.ts`） | 189 条，含命令、日志路径和内部 ID |
| P5 | 看不出 `write` 覆盖了什么 | diff 只在 `state.metadata.diff`（`tools/write.ts`） | 12 次覆盖写入 |
| P6 | 缓存 token 丢失 | `readUsage` 丢掉 `inputBreakdown` | 有会话的输入为 666 万 token，约 94% 是缓存，导出中看不出来 |
| P7 | 中断提示混入正文 | `lifecycle-interruption` part 按普通 text 导出（`core/message/interruption.ts`） | 13 条，其中 7 条没有其他错误标记。提示没有 `sourceOrder`，还会排到正文前面 |
| P8 | token 漏算，覆盖率失真 | 统计在过滤之后进行，只含 `todo_read` 等工具的消息连同用量一起消失 | 5 条；页面仍显示 `0 unknown` |
| P9 | 名称不统一 | `app.name` 和浏览器标题写着 `ohbaby` | 与产品名 `ohbaby-agent` 不一致 |

P3 由代码路径确认，没有在真实会话中复现。其余各项都在真实数据中出现过。

## 1.3 HTML 阅读问题

| # | 问题 | 证据 |
|---|---|---|
| R1 | 每一步都重复角色、时间和模型 | 1490 条助手消息中，754 条没有正文。一个 71 条消息的会话高达 21,710 像素 |
| R2 | 页头统计过重 | 六个大号数字占了首屏近一半，`Usage coverage` 是内部口径 |
| R3 | 工具内容不好读 | 命令显示为带 `\n`、`\"` 的 JSON；diff 没有颜色；MCP 工具名带 `mcp_s10_…` 编码 |
| R4 | `COMPACTED` 重复 | 每个 part 标一次，两个压缩过的会话共 356 处 |
| R5 | 用户提问不突出 | 和助手回答使用相同的字号和版式 |
| R6 | 配色偏黄，衬线字体偏装饰 | 米色纸底、棕色助手名和链接、衬线标题、斜体思考正文，与 Web 的中性风格不一致 |

## 1.4 现有测试为什么没有发现

现有 74 个导出测试全部通过。它们覆盖了 improve-1 定义的规则，但没有图片、无正文的错误、未发送的输入和隐藏步骤的用量这几种数据。

## 1.5 过时的设计说明

| 文档 | 过时内容 |
|---|---|
| [data-model.md](../data-model.md) §2.1 | 内部通知的处理“和 UI 一致”。UI 现在会隐藏它们 |
| [data-model.md](../data-model.md) §2.3 | 用量和覆盖率按可导出的助手消息统计 |
| [data-model.md](../data-model.md) §3.3 | MCP 图片以 data URI 写在 output 文本里。新会话的图片单独存成文件，旧会话仍可能内嵌 |
| [data-model.md](../data-model.md) §四 | 两种格式内容范围完全一致 |
| [architecture.md](../architecture.md) §2.1、§4 | 两个渲染器直接消费同一份数据；页面结构说明 |

## 1.6 核查后不处理的问题

| 问题 | 不处理的理由 |
|---|---|
| 时间戳相同时，导出与界面的顺序可能不同 | 真实数据中为 0 次 |
| 压缩摘要可能排到前面 | 属于写入阶段的问题，现有 2 条摘要都没有错位 |
| 失败请求的 token 可能不准 | 34 次未成功的请求都没有用量记录 |
| 请求 ID、耗时、审批等诊断字段 | improve-1 已明确排除，见 [data-model.md](../data-model.md) §2.4 |
