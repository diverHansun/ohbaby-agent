# 现状与问题

代码基线为 ohbaby-agent `e295163a`。数据取自 2026-12-02 的直接请求、会话端到端记录，以及 12 月 3 日的本地复现。这里的“缓存命中率”按输入 token 算。服务端负责报告实际读回的数量；ohbaby 负责保留这些事实，并展示用户正在查看的统计范围。

## 从一次提问到两个读数

1. 会话组合层根据工作范围选择 Skill 注册表和 MCP 工具，把固定工具和从历史中发现的工具交给 Context。Context 准备系统提示、有效历史和工具。模型每调用一次工具，返回工具结果后，通常还要发下一次模型请求。[工具组合](../../../../packages/ohbaby-agent/src/adapters/ui-runtime/composition.ts) · [Context 准备入口](../../../../packages/ohbaby-agent/src/core/context/context-manager.ts)
2. LLM 适配器把同一份业务输入转成各供应商的 HTTP 请求。Responses 将工具定义和当前推理档位放在顶层；Anthropic 按路由与请求用途标记缓存点。缓存取决于供应商最终看到的前缀。[Responses 组装](../../../../packages/ohbaby-llm/src/providers/openai-responses.ts) · [Anthropic 组装](../../../../packages/ohbaby-llm/src/providers/anthropic.ts)
3. 服务端回报 usage，LLM 层归一化；主代理逐次请求已有 requestId、用途、终态和可选用量，随 assistant 消息保存。现有状态面板却主要读取进程内按会话累加的值。统计恢复和模型协议回放是两项不同的数据需求。[用量归一化](../../../../packages/ohbaby-llm/src/providers/token-usage.ts) · [请求记录](../../../../packages/ohbaby-agent/src/core/message/types.ts) · [内存累计](../../../../packages/ohbaby-agent/src/adapters/ui-inprocess/prompt-cache-usage.ts)

## 五项基线

| 项目 | 代码与已有事实 | 差距 |
| --- | --- | --- |
| 1. Skill | `buildSkillToolDescription` 把目录拼进工具描述。Chat 实测增加 Skill 时，三笔连续请求分别读取 17,579、0、17,815 个缓存 token。[工具定义](../../../../packages/ohbaby-agent/src/skill/tool.ts) | 目录变动会改写顶层工具表，连带影响未变的历史。注册表已有会话范围和模型可调用过滤。 |
| 2. Anthropic | 官方普通请求已有固定 system 点和顶层自动点；摘要请求把移动点放在临时指令前。SDK 0.124.0 接收并发送应用构造的参数。[SDK 调用](../../../../packages/ohbaby-llm/src/providers/anthropic.ts) · [请求契约](../../../../packages/ohbaby-agent/src/core/context/prompt-cache-wire.contract.test.ts) | 本地契约通过。ZenMux 只证明中转行为，官方直接读数和整条对账仍缺。 |
| 3. 统计 | 在本地会话中，连续打开面板和只改 effort 都保留了 20 / 90。重选同一条目后变成 0 / 0，前端显示 `—`。客户端对象变化也可触发清理，旧模型在途用量另受当前模型筛选。[后端模型观察与清理](../../../../packages/ohbaby-agent/src/adapters/ui-inprocess.ts) | 后端重启失去累计，TUI 与 Web 只有累计项。摘要、活动分支、重试和旧消息需要从原始记录辨认。 |
| 4. effort | 官方 GPT-6.2 Sol Responses 从 low 改 medium，改顶层读到 0 / 2,780，保留顶层并追加换档记录读到 2,761 / 2,784。各组独立预热。[适配器](../../../../packages/ohbaby-llm/src/providers/openai-responses.ts) | 这是直接请求的对照。ohbaby 尚未按实际发送位置持久回放换档；Chat 和 Anthropic 也不能直接套用 Responses 字段。 |
| 5. 工具 | 在已有固定工具的同一 Responses 模型上，顶层增加工具读到 0 / 2,870，追加定义读到 2,813 / 2,970，未改变工具的对照读到 2,813 / 2,836。从空集开始追加首个工具则是 0 / 2,916。[MCP 发现记录](../../../../packages/ohbaby-agent/src/mcp/integration/dynamic-tool-menu.ts) | 已有工具的顺序基本稳定，但适配器仍发送完整顶层工具表。上述实验没有真的调用新增工具。 |

普通续聊的基线覆盖 Chat、Responses 和 ZenMux 的 Anthropic 协议路线。既有正式会话的第二笔主代理请求分别读取 17,573 / 17,752（Chat）、17,498 / 18,349（Responses）及 30,739 / 31,030（ZenMux Claude）。这些来自已观察的具体请求，供本轮比较输入路径。原始回包与本地记录曾按请求对账。用量单位、端点、模型、直接请求或真实会话必须随结果保存。历史证据位于工作区忽略目录 `.ohbaby/test-evidence/cache-audit-2026-12-02/`，例如 `responses-settings.json`、`responses-tools-seeded.json`、`skill-change.json` 和 `reconciliation.json`。干净检出可以按 04 重新采样。

## 与已有文档的关系

| 既有设计 | 当前实现或新决定 |
| --- | --- |
| [8 月会话命中率](../../2026-08-27-session-cache-hit/00-discussion.md) 采用单项、内存累计 | 10 月[会话模型方案](../../2026-10-25-session-model/improve-1/02-optimization-plan-and-change-scope.md) 改为切换模型条目时清空。两份文档记录当时的决定。本轮 00 第 3 项替代其统计范围、恢复和显示口径，窗口容量仍跟随当前模型。 |
| [11 月 Responses 前缀优化](../../2026-11-26-responses-prefix-cache/README.md) 稳定基础指令 | 本轮保留既有基础指令位置和缓存键规则，处理新增工具与换档的发生位置。 |
| [上下文职责](../../../core/context/goals-duty.md) 与 [LLM 数据模型](../../../core/llm-client/data-model.md) | Context 负责选取有效历史，适配器拥有协议字段，生命周期管理每次请求。状态面板从已保存的观测值派生，避免同一笔同时从实时回调和数据库入账。 |
