# improve-4 · 四个问题逐项看同行源码

2026-12-04 核对 `code-cli/` 下六个本地快照。Pi `4fcd17e92`，Kimi Code `1788f035da`，opencode `7c5e2aa5b7`，Codex `ec746e0366`，DSH（deepseek-harness）`841f76d3c51`，ZCode `a4b44451`。下列链接供同一工作区内直接对照；行号对应这些版本。“共同做法”仅指查看的实现里有相同思路。

## P1　压缩以后，怎样保住工作进度

| 项目 | 源码怎么做 | 借鉴点 |
|---|---|---|
| Pi | 从工具调用参数提取读写路径，和上一轮摘要里的文件集合合并，再写进压缩结果。[提取路径，31–78 行](../../../../../pi/packages/coding-agent/src/core/compaction/utils.ts) · [沿用上次压缩的文件记录](../../../../../pi/packages/coding-agent/src/core/compaction/compaction.ts) | 路径可以跨压缩保留，但单凭调用参数无法证明读取成功或读到哪行 |
| opencode | 摘要空间不足时，从旧到新逐级缩短历史。先截工具输出，再去掉输出，后面才退到只留用户文字、最终省略整轮。[降级次序及切点，142、745 行附近](../../../../../opencode/packages/core/src/session/compaction.ts) | 工具结果太大时，调用事实仍值得优先保留。极小窗口下也会丢细节 |
| Kimi Code | 在摘要后附上已有待办；有会话日志和对应范围时，还可以给模型一条回查指引。[摘要的附加信息，892–919 行](../../../../../kimi-code/packages/agent-core-v2/src/agent/fullCompaction/fullCompactionService.ts) | 程序已经掌握的事实可单独交接。这里的行号指会话日志，不代表模型读过的源文件行号 |

这三家也明确要求摘要交接代理自己的进展。Pi 把工作分为已完成、进行中、受阻，再次压缩时用新进展更新旧摘要。opencode 要求写清为实现目标做了什么、还有什么没做。Kimi 要求把行动和观察结果写在一起，保留关键值、错误和还没有验证的结论。ohbaby 已有相似的工作摘要；这次要讨论的是原始证据先被裁掉时，下一个模型请求还看得见什么。[Pi 工作摘要，509–548 行](../../../../../pi/packages/coding-agent/src/core/compaction/compaction.ts) · [opencode 工作摘要，185–218 行](../../../../../opencode/packages/core/src/session/compaction.ts) · [Kimi 工作摘要，28–63 行](../../../../../kimi-code/packages/agent-core-v2/src/agent/fullCompaction/compaction-instruction.md) · [ohbaby 工作摘要，10–37 行](../../../../packages/ohbaby-agent/src/core/context/compression-prompt.ts)

三家都给摘要以外的线索留了位置。没有在这三条实现里找到“给每个文件维护精确已读区间”的通行方案。ohbaby 的样本可用于检验连续压缩后的进度交接。若以后确有必要补行号，可用被删片段的 ID 核对实际交付的分页结果。

Kimi 在有该代理的会话日志和压缩区段记录时，会在摘要附上日志位置和对应行号，提示模型需要原文才查询相关记录。它回查的是当时的观察结果；要知道工作区文件现在是什么内容，仍要重新读文件。[附加条件](../../../../../kimi-code/packages/agent-core-v2/src/agent/fullCompaction/fullCompactionService.ts) · [回查说明原文](../../../../../kimi-code/packages/agent-core-v2/src/agent/fullCompaction/context-recovery-footer.md)

## P2　缓存命中率和 95% 怎么理解

| 项目 | 源码或测试怎么做 | 借鉴点 |
|---|---|---|
| Pi | 页脚显示最近一步的命中率，另计整段会话的缓存读写 token 数。算命中率时，用拆开的输入、缓存读取和缓存写入还原总输入。真实 Codex 端点回归关闭压缩，检查首次无命中，随后三个热请求各至少 90%。[页脚，120–137、183–186 行](../../../../../pi/packages/coding-agent/src/modes/interactive/components/footer.ts) · [端点测试，85–118 行](../../../../../pi/packages/durable/test/provider-session-cache-e2e.test.ts) | 缓存稳定性有明确的测试条件。阈值要和样本一起看 |
| Kimi Code | 根据供应商用量判断命中，对缺读缓存数据或分母为零单独处理；上下文版本相同时，会比较相邻两次的缓存读取量。代码里的 0.95 是判断明显下降的相对系数，并另有绝对差额门槛。[用量处理](../../../../../kimi-code/packages/agent-core-v2/src/agent/usage/cacheProbe.ts) · [请求观察，68、541–552 行](../../../../../kimi-code/packages/agent-core-v2/src/agent/loop/requestObservation.ts) | 比较条件相近的请求，能发现本来可以复用的前缀突然失效 |
| Codex | 用量结构明确标出总输入已经包含缓存输入。压缩会组装替换后的上下文。[用量定义，2817 行附近](../../../../../codex/codex-rs/protocol/src/protocol.rs) · [上下文替换](../../../../../codex/codex-rs/core/src/compact.rs) | 应按本项目归一化后的字段计算，不能照搬 Pi 拆分字段的加法 |

有依据的共同做法是看供应商实报用量，并说明在哪些请求上比较。这些源码不能支持“所有长任务全程应达到 95%”。ohbaby 已确认全程及稳定续步都按实报告，95% 不作验收要求。

## P3　重复调用时，模型要把选择说出来吗

| 项目 | 源码怎么做 | 借鉴点 |
|---|---|---|
| DSH | 发行配置采用 3、5、8 次提醒。中间提醒让模型重新判断重复调用能带来什么，再决定下一步。[发行配置，473 行附近](../../../../../deepseek-harness/packages/bundle/base/cordis.patch.yml) · [提醒文案和发送](../../../../../deepseek-harness/packages/guard/repeat-tool-reminder/src/index.ts) | 阈值和 ohbaby 接近，可以保留现有节奏 |
| Kimi Code | 3–4 次时要求写一句话说明，5–7 次给三个选项，明确要求先报出选择再行动。[分级提醒，38–67、406–425 行](../../../../../kimi-code/packages/agent-core-v2/src/agent/toolDedupe/toolDedupeService.ts) | 这能解释我们的原设计；当用户指定最终输出格式时，也会引入冲突 |
| ZCode | 相同工具调用反复出现时，要求利用已有结果改变下一步；文案明确允许用户要求按原样重试。[提醒原文，93–101 行](../../../../../ZCode/apps/zcode-cli/packages/core/src/runtime/helpers/model-anomaly.ts) · [提醒接入](../../../../../ZCode/apps/zcode-cli/packages/core/src/runtime/methods/turn-tool-warnings.ts) | 用户明确要求的重复和模型自己卡住，含义不同。用一句提示就能表达区别 |

共同点是让模型停下来判断这次调用值不值得。要不要报选择，各家做法不同。ohbaby 的真实回答已经出现内部选项，因此建议采用直接指导行动的写法。

## P4　怎样验证真的撞上了供应商窗口

| 项目 | 产品代码怎么做 | 查到的测试实际证明了什么 |
|---|---|---|
| ZCode | 请求被拒后可压缩并在原步重试；成功响应明确报生成中满窗时，无工具调用的路径会先保留半篇续写，外层按需压缩。[输入拒收](../../../../../ZCode/apps/zcode-cli/packages/core/src/runtime/methods/turn-model-step.ts) · [输出续写，30–68 行](../../../../../ZCode/apps/zcode-cli/packages/core/src/runtime/methods/turn-output-token-continuation.ts) | [恢复测试](../../../../../ZCode/apps/zcode-cli/packages/core/tests/runtime-context-finish-recovery.test.ts) 使用测试适配器，能证明分支和顺序 |
| opencode | 供应商报告输入超窗且尚无可见输出时可转压缩。Anthropic 的两种成功截断会统一映射成 length，循环对连续截断设限。[步骤错误处理](../../../../../opencode/packages/core/src/session/runner/step.ts) · [终态映射](../../../../../opencode/packages/ai/src/protocols/anthropic-messages.ts) · [续写上限](../../../../../opencode/packages/core/src/session/runner/llm.ts) | [协议用例](../../../../../opencode/packages/ai/test/provider/anthropic-messages.test.ts) 使用构造的流事件，[循环测试](../../../../../opencode/packages/core/test/session-runner.test.ts) 使用测试模型 |
| Pi | 超窗判断与会话恢复分开处理，对部分疑似短截断也会尝试压缩。[错误分类](../../../../../pi/packages/ai/src/utils/overflow.ts) · [会话恢复](../../../../../pi/packages/coding-agent/src/core/agent-session.ts) | [真实端点条件测试](../../../../../pi/packages/ai/test/context-overflow.test.ts) 在有凭据时发送过长输入，检查供应商的响应；该用例本身不经过完整的产品恢复流程 |
| Codex | Responses 对不完整输出有自己的协议与错误策略，会保留已收到的部分产物；普通输入拒收路径也可能直接返回错误。[Responses 事件](../../../../../codex/codex-rs/codex-api/src/sse/responses.rs) · [请求错误处理](../../../../../codex/codex-rs/core/src/session/turn.rs) | [客户端测试](../../../../../codex/codex-rs/core/tests/suite/client.rs) 能验证模拟的 Responses 事件怎样被消费，不能替另一协议的真实终态作证 |

几家对“还要不要压缩、还能续几次”没有统一答案。可借鉴的是按端点实际信号解释结果，用受控测试稳定覆盖少见分支。ohbaby 已选定“输入被拒重试原步，生成中明确满窗保住半篇再压缩续写”；这两项的真实记录可以等后续实际遇到时再补，本轮已暂缓专项验收。
