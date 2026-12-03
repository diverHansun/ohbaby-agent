# 3. 优秀项目借鉴

> 出处详见压缩摘要质量议题的[参考项目调查](../../2026-12-01-compact-summary-quality/reference-projects.md)第 5 节。路径相对 `/Users/hansun025/Projects/code-cli/`。

## 3.1 借鉴来源

| 项目 | 位置 | 调研范围 |
|---|---|---|
| Claude Code（社区重建版） | `claude-code/src/services/compact/prompt.ts:294-304` | 附加说明的拼接 |
| ZCode | `ZCode/apps/zcode-cli/packages/core/src/compact/prompt.ts:112-117` | 附加说明的拼接、是否保存 |
| kimi-code | `kimi-code/packages/agent-core-v2/src/agent/fullCompaction/compactionInstruction.ts:9-14` | 附加说明的拼接、保存和回放 |
| pi | `pi/packages/coding-agent/src/core/compaction/compaction.ts:715-716` | 附加说明的拼接 |
| opencode、codex、deepseek-harness | 见调查第 5 节 | 不支持附加说明的做法 |

## 3.2 可借鉴点

| 项目 | 做法 | 取舍 |
|---|---|---|
| CC、ZCode | 说明拼在提示词末尾，标题 `Additional Instructions:`，放在结尾“不调用工具”提醒之前 | 采用。位置相同，标题改成一句完整的话，并写明“格式不变” |
| CC、ZCode、kimi-code、pi | 只用于手动压缩，自动压缩不带 | 采用 |
| CC、pi | 不保存说明原文 | 采用 |
| ZCode | 只记录“有没有附加说明” | 采用，另外记长度 |

## 3.3 明确不借鉴

| 项目 | 做法 | 为什么不借鉴 |
|---|---|---|
| CC | 读 CLAUDE.md 里的 `## Compact Instructions` 作为常驻说明；PreCompact 钩子的输出也并进来 | 用户确认不做常驻说明；ohbaby 没有通用钩子 |
| kimi-code | 保存说明原文，界面可回放 | 用户确认不保存原文 |
| opencode | 用插件钩子改写压缩请求 | ohbaby 没有插件钩子，也不需要 |
| codex | 配置项 `compact_prompt` 整体替换提示词 | 整体替换会绕过压缩摘要质量议题定下的规则 |
| deepseek-harness | `/compact` 带参数直接报错 | 正是要解决的问题 |

## 3.4 对 02 方案的影响

02 §2.3 的拼接位置和“只用于手动压缩”“不保存原文”直接来自 3.2。参考项目都没有单独的长度上限，和用户“不单独限制长度”的决定一致。
