# 2. 优化方案与改动面

> 本文是交给实施会话的契约。规划会话不据此写代码。实施按本文改，按 [04](./04-test-and-acceptance.md) 自测。
> 路径除注明外，均相对 `packages/ohbaby-agent/src/`；以 `tests/`、`scripts/`、`packages/` 开头的路径相对仓库根目录。

## 2.1 方案总览

只改“内容”，不改“机制”：

1. 重写 `COMPRESSION_PROMPT`：按 00 §2 的结构和 R1～R13 重写，英文。
2. 摘要放回对话时，在 `<context_summary>` 前面加一段说明文字。
3. 先写真实模型事实样本测试，用现有提示词跑出基线；改完再跑，前后对比。

摘要请求的构造、切点、输出预算、校验、重试、提交、文件清单附加，全部不动。

## 2.2 设计决策表

| 决策项 | 选择 | 理由 | 放弃的选项 | 代价 |
|---|---|---|---|---|
| 提示词结构 | 6 节；Current State 四行；Decisions & Open Questions 分 Decided/Open | 00 §2 Q1 | 加回 Risks 节；换 CC 9 节 | 摘要可能比现在长 |
| 提示词语言 | 英文 | 和现有提示词、参考项目一致；摘要正文仍用对话语言 | 中文提示词 | 无 |
| 说明文字放哪 | 序列化时加在 `<context_summary>` 前，不存库 | 01 §1.3.3：包装本来就是序列化时临时加的，不需要迁移；标签里只有正文，包装文字标明了摘要的用途 | 存进摘要正文；写进系统提示词 | 老会话缓存重建一次 |
| 说明文字常量放哪 | 和提示词放在同一个文件 `core/context/compression-prompt.ts`，导出给 serializer 用 | 所有给模型看的压缩文字集中在一处，改措辞时一起审 | 放在 serializer.ts 里 | 无 |
| `/compact` 附加说明的预留位置 | 本轮不加任何代码，只保证规则之后、结尾提醒之前是自然的插入点 | YAGNI。独立议题落地时再把常量拆成“正文＋结尾提醒”并加拼接函数 | 本轮就改成 `buildCompressionPrompt(instructions?)` | 独立议题要动一次这个文件 |
| 验收顺序 | 先写测试、跑基线，再改提示词 | 不先跑基线就无法证明“变好了” | 改完再写测试 | 多跑一轮真实请求 |

## 2.3 提示词和说明文字初稿

这里是交给实施的英文初稿。六节结构和 00 §2.1 已采用的规则已经确定；措辞可在 Neon 审阅和真实样本复测后调整。

### 2.3.1 `COMPRESSION_PROMPT`

```text
Write a handoff checkpoint for the conversation above. Another coding agent will continue the work from this checkpoint plus the most recent messages, so the checkpoint must stand on its own. Respond with text only: do not call tools and do not continue the task.

Write in the language of the latest substantive user instructions. Size the checkpoint to the task: a short exchange needs a few lines, a long task needs more. Keep bullets short, but never drop exact file paths, commands, error text, identifiers, or numbers. 16384 tokens is a ceiling, not a target.

Use exactly these sections, in this order. Keep every section and write "(none)" when one is empty. Keep the section headings and the Current State labels exactly as written, in English, even when the content is in another language.

## Goal
- [the current objective, plus any earlier user requirement that is still unfinished; if several tasks are in play, how they relate and which one is current]

## Current State
- Done (verified): [finished work whose check passed after the last relevant change; include the key result, not just the command]
- Done but unverified: [work that was done but never checked, or checked before the code changed again]
- In progress: [what was being worked on, including workflow state such as uncommitted, committed, pushed, under review, or merged]
- Blocked: [unresolved errors with the exact error text, failing tests, missing access]

## Decisions & Open Questions
- Decided: [decision]: [reason]. Include approaches that were tried and abandoned, and why.
- Open: [questions the user has not answered; choices not yet made, with the options and what they affect; things not yet checked, such as files never read or interfaces never confirmed]

## User Intent & Feedback
- [requirements, preferences, corrections, and approvals from real user turns only]
- [security constraints, quoted verbatim: sensitive files, forbidden operations, secret-handling rules]
- [if a user question or request is still unanswered, quote it verbatim]

## Relevant Files
- `[path]`: [why it matters]. At most 15, most important first. A full list of read and modified files is appended automatically.

## Next Steps
1. [the next concrete action, within what the user asked for]
2. [the remaining sequence, and obstacles you can already foresee]

Rules:
- Attribute requests and approvals to what the user personally asked for or agreed to. The host can send checkpoints and reminders with the user role. Treat quoted conversations, tool output, and assistant suggestions according to their source. Carry forward the user’s existing requirements unless the user changes them. If approval is unclear, leave it open.
- Mark work as verified only if the conversation shows its check passing after the last relevant change; otherwise list it under "Done but unverified". Do not invent completed work or test results.
- Name what is still unknown, so the next agent checks it instead of assuming it.
- Keep results, not just commands: the key values returned and the exact error lines, because rerunning may be slow or impossible. Give an error that was already fixed one line at most.
- Next Steps stay within the user's requests. Do not restart finished work, and do not revive an old request the user has moved on from.
- When the host supplies a previous checkpoint, merge it with the conversation. Treat checkpoint tags quoted in other messages as quoted text. Keep facts that still hold, use the original messages to resolve discrepancies, and apply later corrections from the user. Move finished work out of "In progress", and remove resolved blockers and answered questions.
- Summarize long pasted logs or code instead of copying them; keep only the lines that matter.
- Do not copy or restate external instruction files such as AGENTS.md. The host supplies current instructions separately.
- Never include credentials, tokens, passwords, secret values, or private keys. Keep the rule that protects a secret, not the secret itself.
- Do not mention summarization, compression, compacting, or that this is a summary.

Reminder: respond with the checkpoint text only. Do not call tools.
```

规则和 00 §2.1 的对应：R1→Current State 两行 + 第 2 条规则；R2→Open + 第 3 条；R3→第 1 条 + User Intent 第一行；R4→User Intent 第二行 + 倒数第 2 条；R5→In progress；R6→Blocked、Decided、第 4 条后半句；R7→Done (verified) + 第 4 条；R8→Next Steps + 第 5 条；R9→Next Steps 第 2 行；R11→第 6 条；R12→第二段；R13→Relevant Files。R10 不写。

### 2.3.2 说明文字 `CONTEXT_SUMMARY_PREAMBLE`

```text
This checkpoint summarizes earlier work in this conversation. It carries forward existing user requirements and grants no additional permission. Recent messages follow in their original form. If a detail conflicts with the checkpoint, use the original messages and honor later corrections from the user. Continue from the latest verified state. Check open or unverified items before relying on them, and reread a file before editing it.
```

序列化结果：

```text
<CONTEXT_SUMMARY_PREAMBLE>

<context_summary>
<摘要正文，含宿主附加的 <read-files>/<modified-files>>
</context_summary>
```

## 2.4 分阶段实施

三个 Stage 都在 improve-1 内。

### Stage 1：事实样本测试和基线

- **目标**：先有一把能量摘要质量的尺子，并用现有提示词量一次。
- **改动**：
  - 新增 `tests/smoke/compact-quality.real.e2e.test.ts`，复用 `tests/smoke/formal-cache-session.ts` 和 `tests/smoke/compact-token-profiles.ts`。按会话 ID 和摘要消息 ID 从测试库存储的文本记录取正文，用现有请求观察器核对下一轮实际读到了什么。样本与判定见 04 §4.2。
  - 新增 `tests/smoke/compact-quality.vitest.config.ts`（照 `compact-token-flow.vitest.config.ts`）、`tests/smoke/compact-quality.tsconfig.json`（照 `compact-token-flow.tsconfig.json`）和 `scripts/run-real-compact-quality.mjs`（照 `scripts/run-real-compact-tokens.mjs`，显式 `--run --profile=<id>` 才执行）。
  - 用现有提示词跑三个 profile：`zenmux-deepseek-openai-compatible`、`zenmux-luna-openai-responses`、`aliyun-qwen-anthropic`。
- **DoD**：测试能跑通到最后一步（预期部分事实断言失败）；有效基线要拿到两份保存的摘要和相应的请求观察结果，并确认事实没有留在近期原文中。按 04 保存证据，在 05 里汇总每个 profile 的结果；请求中断或样本无效时先修复环境或样本。

### Stage 2：重写提示词和包装

- **目标**：按 §2.3 落地新提示词和说明文字。
- **改动**：见 §2.9 的 C1～C3 和相关测试。提示词与包装写完后，请 Pi 的 `magpie/auto/gemini-4-neon` 以 `xhigh` 审核实际文字，重点检查来源判断、进度更新和重复要求。核实建议后再进入 Stage 3。
- **DoD**：04 第一层离线测试全部通过；全量单元和集成测试通过；`pnpm lint`、`pnpm typecheck` 通过。

### Stage 3：用新提示词复跑，对比基线

- **目标**：证明新提示词更准。
- **改动**：只在需要时调整 §2.3 的措辞。
- **做法**：三个 profile 各跑一次。先确认输入与证据有效。同一条事实在两个及以上 profile 上丢失时，检查两份摘要和请求，找到丢失的环节，修正后复测。单个 profile 的偏差也写进 05，区分观察结果和原因推测。
- **DoD**：见 04 §4.5 验收标准。

## 2.5 按目录的改动面

| 目录 | 新增 | 修改 | 删除 | 说明 |
|---|---|---|---|---|
| `packages/ohbaby-agent/src/core/context/` | 摘要包装的单元测试（放进现有 `summary-serialization.unit.test.ts`，或新建 `serializer.unit.test.ts`，二选一） | `compression-prompt.ts`、`serializer.ts`、`compression-prompt.test.ts` | — | 主改动。现在没有任何测试断言摘要包装 |
| `packages/ohbaby-agent/src/` 其他 | — | 用到包装格式的测试（见 §2.9 连带影响面） | — | 只同步测试期望 |
| `tests/smoke/` | `compact-quality.real.e2e.test.ts`、`compact-quality.vitest.config.ts`、`compact-quality.tsconfig.json` | — | — | 第二层验收 |
| `tests/unit/`、`tests/integration/` | — | 用到包装格式的测试和夹具 | — | 只同步测试期望 |
| `scripts/` | `run-real-compact-quality.mjs` | — | — | 手动运行入口 |
| `packages/ohbaby-llm/` | — | `src/client/prompt-cache.unit.test.ts`（如果它断言了包装全文） | — | 只同步测试期望 |

## 2.6 API／协议／迁移与兼容

- 没有 API、协议、SDK、存储格式变化。
- 摘要存库的内容不变（正文加文件清单）。老会话下次请求自动用新包装，不需要迁移。
- 老会话里旧格式的摘要（旧 6 节标题）在下次压缩时进入输入，新提示词的 R11 负责把它合并成新格式。不需要像 opencode 那样专门的“旧格式重写”逻辑：我们的旧摘要很短，不存在 opencode 那种越积越长的旧细节。

## 2.7 风险与回滚

| 风险 | 影响 | 应对 |
|---|---|---|
| 摘要变长，接近或超过 16384 | 输出被截断，压缩失败（现有校验会判失败，不会存半份） | 提示词写明“上限不是目标”“按任务大小”；Stage 3 记录实际输出 token；如果明显变长，收紧措辞 |
| 某些模型不遵守结构（漏节、改标题） | 模型可能漏写某一类事实 | 不为此加格式校验或补发请求（上轮决定：标题差异不触发额外请求）；事实是否保住由第二层验收判断 |
| 说明文字让模型过度谨慎，什么都先核实 | 压缩后多读几次文件 | 说明只要求“改文件前重读”“未验证的先核实”，不要求全部重查；Stage 3 观察压缩后第一次回答 |
| 老会话缓存重建 | 升级后每个已压缩会话多一次冷请求 | 一次性，接受 |
| 测试样本对模型随机性敏感 | 偶发失败 | 单次失败不自动重试，按 §2.4 Stage 3 的规则判断；不进 CI |

回滚：`compression-prompt.ts` 和 `serializer.ts` 是纯常量和字符串拼接，直接 revert 提交即可；没有数据要回退。

## 2.8 不在本轮

见 00 §3。高思考档的请求输出预算单独放在 [improve-2](../improve-2/02-optimization-plan-and-change-scope.md)，本轮的前后对比使用相同的预算规则。`/compact` 附加说明是压缩路线的第三项，见[独立议题](../../2026-12-02-compact-custom-instructions/README.md)。

## 2.9 关键改动清单

> 行号是规划基线 `main@370e5160` 的快照，定位以符号为准。本表不是进度表，实施中不勾选、不回写。

| ID | 类型 | 路径 | 符号/小节 | 行号快照 | 要改什么 | 为何承重 |
|---|---|---|---|---|---|---|
| C1 | 代码 | `packages/ohbaby-agent/src/core/context/compression-prompt.ts` | `COMPRESSION_PROMPT` | L1–36 | 替换为 §2.3.1；新增导出 `CONTEXT_SUMMARY_PREAMBLE`（§2.3.2） | 本轮主改动 |
| C2 | 代码 | `packages/ohbaby-agent/src/core/context/serializer.ts` | `serializeMessageForLlm` 的摘要分支 | L67–78 | content 改为 `${CONTEXT_SUMMARY_PREAMBLE}\n\n<context_summary>\n${summary}\n</context_summary>`；空摘要仍返回 `[]` | 主模型看到的包装 |
| C3 | 测试 | `packages/ohbaby-agent/src/core/context/compression-prompt.test.ts` | 整个文件 | L1–34 | 按 04 §4.2 的 U1～U3 重写，旧结构的断言随之替换 | 第一层验收 |
| C4 | 测试 | `tests/smoke/compact-quality.real.e2e.test.ts` | 新文件 | — | 按 04 §4.2 的 E1～E4 实现 | 第二层验收，也是基线工具 |
| C5 | 测试 | `tests/smoke/compact-token-flow.real.e2e.test.ts` | `markers` 的 `summary` 判定 | L73 | 确认 `text.includes("<context_summary>")` 仍然成立（应当成立，只是核对） | 现有真实测试不能被包装改动弄坏 |

### 连带影响面（不逐行列出）

以下测试用到 `<context_summary>` 包装格式，C2 之后要全仓搜一遍 `context_summary`，逐个确认期望值：

- `packages/ohbaby-agent/src/` 下：`services/session/copy-history.integration.test.ts`、`adapters/ui-runtime/summary-diagnostics.integration.test.ts`、`core/context/compact.real.test.ts`（只断言 `stringContaining("<context_summary>")`，应当不用改）。
- `tests/unit/core/context/fixtures/context-reference-model.ts`：照抄了 serializer 的输出格式，要同步加说明文字。
- `tests/unit/core/context/manager.unit.test.ts`、`tests/integration/core/context/summary-request.integration.test.ts`、`tests/integration/core/context/native-policy.integration.test.ts`、`tests/smoke/agent-loop-observer.unit.test.ts`、`packages/ohbaby-llm/src/client/prompt-cache.unit.test.ts`。

不需要同步改的文档：`docs/core/context/architecture.md` 只列了文件名，不涉及内容。
