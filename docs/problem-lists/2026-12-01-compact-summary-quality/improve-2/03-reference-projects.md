# 同类项目的压缩输出预算

2026-12-02 核对本地 `code-cli/` 项目。下表的路径均从对应项目根目录开始。更广的提示词与压缩机制调查见[参考项目调查](../reference-projects.md)。

| 项目 | 压缩请求的输出额度 | 源码位置 |
|---|---|---|
| DSH | 默认 65,536 token，包含供应商计入的思考。可全局或按模型覆盖。默认取为压缩预留的空间，历史提交 `ec7030afd36` 将旧默认 8,192 改为跟随预留。 | `packages/compaction/compaction-basic/src/config.ts` 的 `resolveConfig`，以及同包 `src/summarizer.ts` |
| Kimi Code | 优先用已解析的模型输出限制，缺省取上下文窗口与 131,072 中较小的值。实际发出前还会受剩余窗口和协议约束。沿用会话思考档。 | `packages/agent-core-v2/src/agent/fullCompaction/fullCompactionService.ts` 的 `compactionRound`，以及 `packages/core/src/llm/protocol/rules/model.ts` 的 `legalOutputCap` |
| ZCode | 取模型输出上限与 20,000 中较小的值。正文及提示词要求生成的 `<analysis>` 草稿共用这笔输出额度，保存前会抽取摘要。 | `apps/zcode-cli/packages/core/src/runtime/methods/compact-active.ts` 的 `capCompactSummaryMaxOutputTokens`，以及同包的 `src/compact/prompt.ts` |
| Pi | 压缩层沿用模型的输出能力，由适配器按实际请求的剩余窗口收紧。历史提交 `6fcb48670` 记录过旧的约 13K 总额度被高档思考用尽，随后去掉了压缩专用固定上限。 | `packages/coding-agent/src/core/compaction/compaction.ts` 的 `createSummarizationOptions`，以及 `packages/ai/src/api/simple-options.ts` 的 `clampMaxTokensToContext` |
| Codex | 本地摘要和远程 V2 的客户端请求体不传 `max_output_tokens`。服务端上限无法从这里得出。 | `codex-rs/codex-api/src/common.rs` 的 `ResponsesApiRequest`，以及 `codex-rs/core/src/compact_remote_v2_attempt.rs` |

## 在 OhBaby 里的取舍

借鉴 Pi 和 Kimi Code 按实际请求计算可用额度的办法。OhBaby 继续用原来的预算判断何时开始压缩，发请求时才使用剩余空间，且总额度最多 64K。DSH 的 65,536 是总生成额度的一个先例，OhBaby 仍按实际保存的正文和附加内容限制在 16K。 [本轮方案](02-optimization-plan-and-change-scope.md)
