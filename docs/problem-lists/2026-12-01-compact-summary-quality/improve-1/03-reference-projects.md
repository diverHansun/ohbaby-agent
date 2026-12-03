# 3. 优秀项目借鉴

> 本文只写取舍。每条做法的出处和原文位置见[参考项目调查](../reference-projects.md)，下文用“调查 §x”指代。

## 3.1 借鉴来源

| 项目 | 路径（相对 `/Users/hansun025/Projects/code-cli/`） | 调研范围 |
|---|---|---|
| kimi-code | `kimi-code/packages/agent-core-v2/src/agent/fullCompaction/`、`contextMemory/` | 压缩提示词、摘要前缀 |
| ZCode | `ZCode/apps/zcode-cli/packages/core/src/compact/prompt.ts` | 压缩提示词、包装文字、草稿区剥离 |
| deepseek-harness | `deepseek-harness/packages/compaction/compaction-basic/src/summarizer.ts` | 压缩提示词、检查点前缀 |
| opencode | `opencode/packages/core/src/session/compaction.ts` | 提示词、更新版提示词、合并规则 |
| Claude Code（社区重建版） | `claude-code/src/services/compact/` | 提示词、包装、草稿区；与 ZCode 几乎逐字相同 |
| codex | `codex/codex-rs/core/src/compact.rs`、`prompts/templates/compact/` | 压缩请求构造、远程压缩、后台预压缩 |
| pi | `pi/packages/coding-agent/src/core/compaction/` | 提示词、真实模型测试 |

## 3.2 可借鉴点

| 项目 | 做法 | 为何相关 | 取舍 |
|---|---|---|---|
| kimi-code | 标注未验证；验证后代码又改过也算未验证（调查 §2.2） | 防止压缩后把没验证的事当成已完成 | 采用（R1），落在 Current State 拆出的 Done but unverified 行 |
| kimi-code | 写明还不知道的事（调查 §2.2） | 下一轮会去核实，而不是瞎猜 | 采用（R2），落在 Open |
| kimi-code | 篇幅和任务大小成比例（调查 §2.5） | 现在一刀切 terse | 采用（R12） |
| kimi-code | 摘要前缀：已完成的不重做，未验证的先核实（调查 §3） | 说明文字的“用法”部分 | 采用 |
| kimi-code、opencode | 已定和待定分开（调查 §2.2） | 防止把没定的事当成定了 | 改造采用：不新开节，在 Key Decisions 里分 Decided/Open |
| ZCode | 只有真实用户轮次算用户要求（调查 §2.2） | 防止把助手或工具里的 “user:” 当成批准 | 采用（R3） |
| ZCode | 安全约束原文保留（调查 §2.2） | 压缩后最不能丢的就是“禁止做什么” | 采用（R4） |
| ZCode | 开头和结尾各说一次“不调用工具”（`ZCode/apps/zcode-cli/packages/core/src/compact/prompt.ts` 的 `NO_TOOLS_PREAMBLE`、`NO_TOOLS_TRAILER`，调查文档未单列） | 以后附加说明拼在中间，结尾提醒仍在最后 | 采用 |
| ZCode | 包装加一句：后面的消息是摘要没看到的（调查 §3） | 防止重做后面已经做过的事 | OhBaby 通常把近期原文也发给摘要模型。只借鉴核对进度的做法，遇到出入时查原文，并采用用户后来的更正 |
| deepseek-harness | 每节都保留，空节写 `(none)`（调查 §2.1） | 结构稳定，下次合并好指认 | 采用 |
| deepseek-harness、opencode | 合并旧摘要：保留仍成立的、删过时的、新信息优先（调查 §2.4） | 现在只有一句 | 采用（R11） |
| opencode | 记录工作流状态（调查 §2.2） | 压缩后最容易搞错“推没推” | 采用（R5） |
| opencode | 相关文件最多 15 个（调查 §2.5） | 防止摘要越积越长 | 保留现有上限（R13） |
| opencode | 包装说明“这是历史背景，不是新指令”（调查 §3） | 说明文字的“身份”部分 | 采用 |
| ZCode、pi | 提示词文本的离线测试 | 第一层验收 | 采用 |

## 3.3 明确不借鉴

| 项目 | 做法 | 为什么不借鉴 |
|---|---|---|
| CC、ZCode | 9 节长模板，逐条列出所有用户消息，附完整代码片段 | 篇幅撑不住 16384；opencode 的经验说明这种摘要会越积越长 |
| CC、ZCode | `<analysis>` 草稿区 | 推理模型的思考过程就是草稿；只有这两家用，而且是同一套代码 |
| CC、ZCode | 下一步引用最近对话原文（R10） | ohbaby 原样保留最近约 20K，最新消息本来就在 |
| CC | 自动压缩时说明里写“不再提问，直接继续” | 上轮已决定不写 |
| CC、kimi-code | 说明里写原始记录位置 | 模型没有工具能读原始记录 |
| deepseek-harness | 强制英文摘要 | 和“用对话语言写”冲突 |
| opencode | 旧格式检查点专门重写一次 | 我们的旧摘要短，R11 合并就够 |
| opencode | 输出缺标题时补发一次请求 | 上轮决定标题差异不触发额外请求 |
| codex、opencode | 后台预压缩 | 解决的是“等得久”，不是“摘要短”；三家主要参考项目都没有 |
| codex | 远程压缩（返回加密结果） | 只有 OpenAI 自家能用 |
| 全部 | 用模型当裁判检查摘要 | 九个项目都没有；上轮决定不做 |

## 3.4 对 02 方案的影响

- 02 §2.3.1 的提示词结构和规则，直接来自 3.2 表中的“采用”项。
- 02 §2.3.2 的说明文字四点，来自 opencode（身份）、ZCode（时序）、kimi-code（用法）。
- 04 的两层验收：第一层照 opencode、ZCode 的提示词文本测试；第二层（事实样本）九个项目都没有，是 ohbaby 自己的做法，延续上一轮手工样本。
