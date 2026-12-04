# 图片、音频和视频如何进模型

本轮规划沿用 ohbaby 的工具调度、会话和三个协议适配器。先打通 Chat Completions、Responses、Anthropic Messages 的图片、音频和视频输入，分别检查用户消息与工具结果。用测试媒体验证这条链后，再接内置 `view_image` 和 MCP，最后开放用户附件。后端已在独立 worktree 接入三种协议、会话媒体快照、内置读图工具和 MCP。用户上传的 Web/TUI 入口属于后续批次。

| 从哪里看起 | 内容 |
| --- | --- |
| [讨论记录](improve-1/00-discussion.md) | 用户已确认的行为、顺序和范围 |
| [现状与问题](improve-1/01-problem-analysis-and-current-state.md) | 工具到模型的哪几处会丢掉图片 |
| [方案与改动面](improve-1/02-optimization-plan-and-change-scope.md) | 分阶段改动、三协议发送方式、兼容已有会话 |
| [参考项目](improve-1/03-reference-projects.md) | Pi、dsh、Kimi Code、Codex、ZCode 的具体做法 |
| [SDK 实测](improve-1/protocol-probes.md) | 直连、Magpie 和协议切换的逐项结果 |
| [后端实现与实测](improve-1/05-implementation-acceptance.md) | 真实请求、缓存读取量、daemon 重开与 MCP 按需读取 |
| [验收场景](improve-1/04-test-and-acceptance.md) | 从原始协议请求到实际产品操作 |
| [协议适配模块的目标与职责](improve-1/provider-media/goals-duty.md) | 细化现有 ohbaby-llm 的职责边界 |

实施以已确认的讨论结论和分阶段方案为依据。上下文组装、缓存前缀、模型切换和后端能力存储的约定见讨论记录 §2。
