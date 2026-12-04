# Context 现状与优化动机（improve-9）

> 关联全局议题：[Agent Loop 加固 improve-3](../../../problem-lists/2026-12-01-agent-loop-hardening/improve-3/01-problem-analysis-and-current-state.md)。初稿基线为 `1f869ed9`，起始消息和图文输入已按 `main @ 745c2754` 复核。
>
> 这一轮是为 agent loop 的专注问题而做，改动主体在 context 模块。side chat 边界前缀也要改用共享常量（见 [02](02-change-spec.md)）。

## 1. 受影响的权威设计文档

- [../goals-duty.md](../goals-duty.md)：压缩的职责，需补"保留用户原话"。
- [../data-model.md](../data-model.md)：摘要 part 的 metadata，需补 `userTrail`。
- [../dfd-interface.md](../dfd-interface.md)：选取原话时使用压缩请求里已有的起始消息 ID，以及摘要消息的渲染结构。
- [../test.md](../test.md)：新增轨迹相关的测试分类。

## 2. 当前问题摘要

1. **压缩只按 token 切**：`compaction-policy.ts:140-198` 从新到旧保留约 20K，切点以外的用户原话只剩摘要模型的转述。
2. **起始要求可能丢失**：压缩请求已有 `req.assembled.initiatingUserMessageId`（`context-manager.ts:1430`）。目前按切点保留最近消息时，较早的起始原话可能只剩摘要转述。
3. **二次压缩更走样**：第一次压缩掉的原话只在 `fullHistory` 里，第二次摘要只能基于上一份摘要。
4. **容量检查只看当前历史**：`projectSummaryCandidate` 和 `measureCandidate` 基于 `assembled.history`。新增内容必须进入测量，否则估算和实发不一致。

普通提交和 steer 的图文消息也可能带 `displayText`，里面是用户配文。现有 Goal 提示带同名字段，但没有图片引用或技能标记。判断来源时要看这几项，纯图片没有可引用的文字。

详细的代码锚点见全局议题的 [01](../../../problem-lists/2026-12-01-agent-loop-hardening/improve-3/01-problem-analysis-and-current-state.md)。
