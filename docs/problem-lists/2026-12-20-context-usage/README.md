# Context Usage · 当前上下文占用

打开面板，先看当前窗口用了多少，再看哪些内容占得多。模型返回的输入量能确认已发请求的大小。回复和工具结果写入后，窗口里又有了新内容，这一段仍需估算。

## 范围与轮次

| 轮次 | 开始日期 | 触发原因 | 状态 |
| --- | --- | --- | --- |
| improve-1 | 2026-12-20 | 现有 Conversation 混合多种内容，回复结束后的占用和实际输入有偏差 | 已实施，真实模型手动与自动压缩复测通过 |

本轮覆盖 Context 估算、自动压缩使用的总量、运行结束后的刷新、SDK 传递和 Web 展示。保留已有模型窗口、输出预留、压缩策略、消息存储和 TUI 的展示范围。累计账单、缓存命中率和子代理自己的窗口另计。

## 阅读顺序

| 文档 | 用途 |
| --- | --- |
| [00 讨论结论](improve-1/00-discussion.md) | 区分用户确认的体验和工程建议 |
| [01 现状与证据](improve-1/01-problem-analysis-and-current-state.md) | 数据库回放、真实请求、现有代码和误差 |
| [02 优化方案](improve-1/02-optimization-plan-and-change-scope.md) | 分类、交互、接口兼容、实施顺序与回滚 |
| [03 参考实现](improve-1/03-reference-projects.md) | Claude App 截图与 Pi、OpenCode、Claude Code 的参考边界 |
| [04 测试与验收](improve-1/04-test-and-acceptance.md) | 可手算的样本、端到端场景和发布条件 |
| [05 实施验收](improve-1/05-implementation-acceptance.md) | 代码审查、误差复算、浏览器实测与未覆盖场景 |

后续开发以 02 和 [Context 模块改动说明](../../core/context/improve-11/02-change-spec.md) 为实施依据，以 04 和 [模块测试要求](../../core/context/improve-11/03-test-criteria.md) 验收。本文档不代表功能已上线。
