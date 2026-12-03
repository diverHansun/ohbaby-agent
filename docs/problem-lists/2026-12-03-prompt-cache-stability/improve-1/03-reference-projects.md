# 四个参考项目与官方协议

以下路径指向本地 `code-cli/` 下的同级检出。参考项目能说明怎样组织代码；服务端是否命中还要用 04 的官方回包判断。

| 项目 | 查看了什么 | ohbaby 采用的做法与差异 |
| --- | --- | --- |
| DSH（deepseek-harness） | [会话用量投影](../../../../../deepseek-harness/packages/llm/token-meter/src/usage-projection.ts)从日志累加。LLM 层[工具历史](../../../../../deepseek-harness/packages/llm/llm/src/content.ts)在删除、空集首次加入和记录不足时重建；[Pi 适配器](../../../../../deepseek-harness/packages/llm/llm-pi-ai/src/adapter.ts)委托传递协议配置。 | 取历史事实恢复累计；新增工具优化只承诺覆盖有基线的纯新增。DSH 的 Skill 目录提醒和本轮按需搜索是不同的产品选择。 |
| Kimi Code | [用量服务](../../../../../kimi-code/packages/agent-core-v2/src/session/usage/usageAgentModel.ts)可跨模型汇总，并有[恢复测试](../../../../../kimi-code/packages/agent-core-v2/test/agent/usage/usage.test.ts)。[Responses](../../../../../kimi-code/packages/core/src/llm/builtin/protocol/openai-responses/lower.ts)发送顶层 effort 和工具；[Anthropic](../../../../../kimi-code/packages/core/src/llm/builtin/protocol/anthropic/lower.ts)标记 system、末工具和合格消息块。 | 参考模型设置与会话用量的职责划分。ohbaby 只需最近与累计两个值，各家缓存点数量要按自身真实请求来定。 |
| ZCode | [统计](../../../../../ZCode/apps/zcode-cli/packages/core/src/runtime/methods/turn-model-step-usage.ts)同时给出最近值和加权累计；[恢复](../../../../../ZCode/apps/zcode-cli/packages/core/src/runtime/methods/resume.ts)使用当前分支。[本地工具搜索](../../../../../ZCode/apps/zcode-cli/packages/core/src/tool/search/exposure.ts)把发现入口和实际调用分开；[工具结果请求测试](../../../../../ZCode/apps/zcode-cli/packages/adapters/tests/tool-result-cache-wire.test.ts)检查最终 HTTP 参数。 | 采用双读数和真实出站请求测试。ohbaby 保留服务端缺字段时的未知状态。Skill 搜索复用已有注册表，避免额外维护第二份目录。 |
| Pi | [Responses 路由判断](../../../../../pi/packages/ai/src/api/openai-responses.ts)按能力和登录方式决定是否支持换档；[历史转换](../../../../../pi/packages/ai/src/api/openai-responses-shared.ts)按原顺序回放 effort 和工具追加。其实现指出追加无法撤销先前工具。[Anthropic](../../../../../pi/packages/ai/src/api/anthropic-messages.ts)也有对应的能力判断。[长缓存测试](../../../../../pi/packages/ai/test/anthropic-long-cache-retention-e2e.test.ts)验证服务端接受请求。 | 采用路由级能力判断和原位回放。ohbaby 沿用会话初始档位，移除工具时重建。验收还要求读取量及可调用性，两者都能从真实会话观察。 |

## 规则来源

- OpenAI 说明了请求设置如何改变前缀、怎样用 `additional_tools` 增补工具，并明确了中途换档的协议和模型范围。[提示缓存](https://developers.openai.com/api/docs/guides/prompt-caching) · [Responses 换档](https://developers.openai.com/api/docs/guides/reasoning#change-reasoning-mid-conversation) · [Chat 参数](https://developers.openai.com/api/reference/resources/chat/subresources/completions/methods/create)
- Anthropic 给出了固定块级缓存点与顶层自动点组合的例子，说明每个点最多回看 20 个位置。连续工具调用块或连续结果块的计数规则影响实验设计。单消息换档另有 beta、模型和 thinking 模式边界。[缓存与用量](https://platform.claude.com/docs/en/build-with-claude/prompt-caching) · [消息级 effort](https://platform.claude.com/docs/en/build-with-claude/effort-per-message)
- 起始阅读材料帮助定位了一个问题：即使历史消息没改，组装器仍可能改动位于它们前面的工具和系统输入。本文的数值结论取自 ohbaby 的直接请求和会话记录。[Context 实现图解](https://artideck.dev/a/9Wgcwefk9chFsYK0dyrnn#context-impl) · [追加式上下文与缓存](https://innei.in/posts/tech/append-only-context-kv-cache-memory-design)
