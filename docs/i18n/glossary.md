# ohbaby 界面翻译用词

开发时先改 `apps/ohbaby-web/src/i18n/locales/en.ts`。翻译时对照改动和调用位置，补齐其他七种语言。英文原句变更时复核原有译文。保留与改动无关的人工修订。不要在构建或运行时请求翻译服务。

- 保留 Agent、Subagent、Skill、Token、Provider、Prompt、Hook 的英文拼写。英文原文使用复数时，目标语言可以按语法使用对应英文单数。产品名称、MCP、SSH、CLI、TUI、URL、API、SDK、快捷键、路径、命令和配置项原样保留。
- 工具卡片的 Input、Output、Execution 保持英文。工具名 Edit 保持英文，消息的 Edit 操作翻译为当地语言。原始错误、输出和模型生成的内容不作为词条。
- 每条消息都要保留原有的 `{name}` 等变量。可以调整语序，不翻译变量名，不拼接词片段。权限用语以 `permission.*` 下的译文为准，保留授权范围、拒绝条件和操作后果。
- 简体中文里 Workspace 用「工作区」，Session 用「会话」，Chat 用「对话」，Context 用「上下文」，Rewind 用「回退」。同一语言内，按钮名称及引用该按钮的提示要保持一致。
