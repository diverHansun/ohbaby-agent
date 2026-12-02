# 压缩摘要质量优化

本议题于 2026-12-01 开启。先改善摘要的内容和说明，再调整高思考档的压缩请求预算。两轮各有验收标准，便于分别验证提示词和预算带来的效果。

起因：用户发现 ohbaby 压缩只要几秒，而 Claude Code、Codex 往往要两分钟以上，担心我们漏了步骤。调查结论是没有漏步骤，快是因为前缀命中缓存、摘要写得短；值得担心的是“短”，以及没有任何测试检查摘要内容。详见[方向讨论与决定记录](overview-direction-and-decisions.md)第 2 节。

## 轮次地图

| 轮次 | 开启日期 | 触发 | 范围 | 状态 |
|---|---|---|---|---|
| improve-1 | 2026-12-02 | 首轮 | 重写压缩提示词；摘要放回对话时加说明文字；离线测试和真实模型事实样本两层验收 | 已验收 |
| improve-2 | 2026-12-02 | 调研压缩请求输出上限后，确认独立调整预算 | 沿用自动压缩的判断规则；发摘要请求时按剩余空间提高总输出上限，最多 64K；保存的摘要仍最多 16K | 已验收 |

## 压缩改进路线

1. **improve-1 · 摘要质量**。完善提示词和摘要说明，用相同预算比较改前改后的事实保留效果。
2. **improve-2 · 摘要请求预算**。压缩触发后才计算可用的输出额度，给高思考档留出空间。方案见 [improve-2 / 02](improve-2/02-optimization-plan-and-change-scope.md)。
3. **improve-3 · 手动压缩附加说明**。这是压缩路线的第三项，方案和验收记录归在[独立议题](../2026-12-02-compact-custom-instructions/README.md)。该议题内部沿用自己的 `improve-1/`。

开轮前曾把草稿区暂称 improve-2，草稿区方案已取消。当前 improve-2 指摘要请求预算。

## 文档地图

| 文档 | 内容 |
|---|---|
| [方向讨论与决定记录](overview-direction-and-decisions.md) | 开轮前的讨论，记录起因、现状和 Q1～Q6 的决定。摘要内容的实施以 improve-1 为准 |
| [参考项目调查](reference-projects.md) | 9 个参考项目的压缩提示词、包装文字、草稿区、附加说明、codex 压缩流程，只记事实和出处 |
| [improve-1 / 00 讨论记录](improve-1/00-discussion.md) | 本轮已确认的决定 |
| [improve-1 / 01 现状与问题](improve-1/01-problem-analysis-and-current-state.md) | 提示词、包装、验收测试的现状与代码锚点 |
| [improve-1 / 02 方案与改动面](improve-1/02-optimization-plan-and-change-scope.md) | 交给实施会话的契约，含关键改动清单 |
| [improve-1 / 03 参考项目](improve-1/03-reference-projects.md) | 本轮借鉴什么、不借鉴什么 |
| [improve-1 / 04 测试与验收](improve-1/04-test-and-acceptance.md) | 验收契约 |
| [improve-1 / 05 实施验收](improve-1/05-implementation-acceptance.md) | 真实模型对照、测试和审查 |
| [improve-2 / 00 讨论记录](improve-2/00-discussion.md) | 用户确认的触发时机、总输出额度和摘要上限 |
| [improve-2 / 01 现状与问题](improve-2/01-problem-analysis-and-current-state.md) | 触发判断、实际请求和保存摘要的预算关系 |
| [improve-2 / 02 方案与改动面](improve-2/02-optimization-plan-and-change-scope.md) | 算法顺序、适用范围和模型输出上限 |
| [improve-2 / 03 参考项目](improve-2/03-reference-projects.md) | DSH、Kimi Code、ZCode、Pi 和 Codex 的预算做法 |
| [improve-2 / 04 测试与验收](improve-2/04-test-and-acceptance.md) | 触发点、实际请求预算、历史保留和摘要上限的验收 |
| [improve-2 / 05 实施验收](improve-2/05-implementation-acceptance.md) | 实际发送额度、实测用量和回退测试 |

## 不在本议题内

- `/compact` 附加说明：独立议题，见下方“相关议题”。
- 草稿区（`<analysis>`）：不做。推理模型的思考过程本身就是在打草稿。
- 后台预压缩、压缩后重读文件、第二次模型调用审查摘要、原样保留用户原话：不做。
- 2026-11-20 那次压缩缓存零命中的排查：属于缓存议题。

## 相关议题

| 议题 | 关系 |
|---|---|
| [/compact 附加说明](../2026-12-02-compact-custom-instructions/README.md) | 压缩路线第三项。把用户的附加说明拼进 improve-1 的新提示词，下游按实际构造的请求一起估算容量 |
| [压缩缓存与工具输出](../2026-10-10-compact-cache-and-tool-output/README.md) | 上一轮压缩议题。定下了摘要复用前缀、16384 正文上限、不加第二次审查、用已知事实样本验收；七节提示词草稿（discussion-notes §4.2）一直没写进代码，本轮补上 |
| [Responses 前缀缓存](../2026-11-26-responses-prefix-cache/README.md) | 压缩请求缓存零命中的排查放在那边 |
