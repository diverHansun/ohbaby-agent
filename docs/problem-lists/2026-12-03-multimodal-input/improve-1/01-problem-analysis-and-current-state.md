# 现状与问题

“模型能看图”涉及两条不同的路。用户把图片附在自己的消息里，属于用户输入。模型先调用工具，工具才交回图片，属于工具结果。供应商接受第一种请求，不能作为第二种的验收证据。

| 现有位置 | 当前行为 | 对用户的影响 |
| --- | --- | --- |
| [LLM 消息类型](../../../../packages/ohbaby-llm/src/providers/types.ts) | 用户消息有图片和音频类型，常规工具结果的正文是文本。三个适配器还会各自转换消息。 | 只扩展工具的返回类型，模型仍可能收到一行文字。 |
| [内置 read](../../../../packages/ohbaby-agent/src/tools/read.ts)、[MCP 内容解析](../../../../packages/ohbaby-agent/src/mcp/integration/content-renderer.ts) | 前者按行读文本。后者把内嵌图片和音频转成文字提示，二进制资源另有落盘逻辑。 | 工具或 MCP 服务能访问原文件，当前链路仍无法把像素、声音送回模型。 |
| [消息结构](../../../../packages/ohbaby-agent/src/core/message/types.ts)、[上下文序列化](../../../../packages/ohbaby-agent/src/core/context/serializer.ts) | 工具调用有 ID、执行状态和文本输出。上下文从持久化消息重建下一轮请求。 | 只给当前请求临时附图，重开会话或压缩后就失去当时的画面。 |
| [会话存储](../../../../packages/ohbaby-agent/src/services/session-storage.ts)、[复制历史](../../../../packages/ohbaby-agent/src/services/session/copy-history.ts) | 侧聊和子代理沿用主会话的存储目录。独立分叉按消息边界复制数据库记录，有自己的存储区。 | 原会话永久删除后，它的快照文件随之清理。分叉重放旧图片须遵守既有的跨会话读取规则。 |
| [模型配置写入](../../../../packages/ohbaby-agent/src/config/llm/writer.ts) | 创建完整配置后会启动后台发现；修改连接信息会清理自动发现的旧能力。 | 多模态探测可复用现有入口。同一模型在一个协议上的结果直接沿用到另一个协议会误判。 |
| [上下文估算](../../../../packages/ohbaby-agent/src/core/context/token-estimation.ts) | 当前启发式估算将请求消息转成 JSON 再估算文本用量。 | 媒体 Base64 一旦进入这条路径，就可能把几十万字符算成聊天正文，提前触发压缩。 |

独立的供应商请求验证协议能传什么，尚未覆盖 ohbaby 的 Web、TUI、权限、持久化和历史回放。媒体探测补充现有 effort 和上下文窗口发现；工具权限、结果大小和 MCP 资源读取继续沿用 [00 中列出的现有约定](00-discussion.md)。
