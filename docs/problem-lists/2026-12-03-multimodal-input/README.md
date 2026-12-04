# 图片、音频和视频如何进模型

本轮规划沿用 ohbaby 的工具调度、会话和三个协议适配器。后端已接入三种协议、会话媒体快照、内置 `view_image` 和 MCP。第二批在 Web 输入框增加别针，在 TUI 增加 `/upload`。这两个入口接收图片，音视频直传和本地文件引用留到下一阶段。

| 从哪里看起 | 内容 |
| --- | --- |
| [讨论记录](improve-1/00-discussion.md) | 用户已确认的行为、顺序和范围 |
| [现状与问题](improve-1/01-problem-analysis-and-current-state.md) | 工具到模型的哪几处会丢掉图片 |
| [方案与改动面](improve-1/02-optimization-plan-and-change-scope.md) | 分阶段改动、三协议发送方式、兼容已有会话 |
| [参考项目](improve-1/03-reference-projects.md) | Pi、dsh、Kimi Code、Codex、ZCode 的具体做法 |
| [SDK 实测](improve-1/protocol-probes.md) | 直连、Magpie 和协议切换的逐项结果 |
| [后端实现与实测](improve-1/05-implementation-acceptance.md) | 真实请求、缓存读取量、daemon 重开与 MCP 按需读取 |
| [用户传图验收](improve-1/06-user-image-upload.md) | 浏览器选图、TUI 本地与远程传图、重开追问及三种协议的实测结果 |
| [验收场景](improve-1/04-test-and-acceptance.md) | 从原始协议请求到实际产品操作 |
| [协议适配模块的目标与职责](improve-1/provider-media/goals-duty.md) | 细化现有 ohbaby-llm 的职责边界 |

实施以已确认的讨论结论和分阶段方案为依据。上下文组装、缓存前缀、模型切换和后端能力存储的约定见讨论记录 §2。
