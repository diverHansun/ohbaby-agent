# 1. 问题基线与当前实施状态

> 时间口径：规划基线 `main@370e5160`（2026-12-02）。开轮讨论时用的是 `1f2804d5`，两者之间只改了 `tools/bash.unit.test.ts`，压缩相关代码相同。
> 路径除注明外，均相对 `packages/ohbaby-agent/src/`；以 `tests/`、`apps/`、`packages/` 开头的路径相对仓库根目录。行号是基线快照。

## 1.1 问题陈述

1. **提示词要求“简短”，却没告诉模型哪些东西不能丢。** 现在的提示词要求 terse，只有 8 条规则。没有要求区分“验证过”和“没验证”，没有要求写明还不知道的事，没有防止把助手的话当成用户批准，也没有合并旧摘要的具体规则。
2. **摘要放回对话时没有任何说明。** 主模型只看到一个 `<context_summary>` 标签，不知道这是交接材料，不知道后面跟着更新的原文，也不知道哪些事要先核实。上一轮方案里写了“沿用现有包装，说明它是交接材料”，但代码里没有这段说明。
3. **没有一个测试检查摘要内容。** 离线测试只检查提示词里有没有几个标题；真实模型测试只检查一个标记字符串能不能留下来。
4. **上一轮确认过的提示词方向没有落地。** 2026-10 讨论过一份七节草稿，用户确认了方向，但实施时只改了几行。

## 1.2 已确认的分界

见 [00](./00-discussion.md)。本轮只动三处：压缩提示词、摘要的序列化包装、测试。摘要请求的构造、切点、预算、失败保护、提交流程都不动。

```text
压缩请求：  [system + tools + 完整历史] + COMPRESSION_PROMPT      ← 本轮改提示词内容
              │
              ▼
模型输出摘要正文 ──► 宿主附加 <read-files>/<modified-files> ──► 存库（摘要消息）
                                                                  │
下一次普通请求：[system + tools] + 说明文字 + <context_summary>正文</context_summary> + 保留的最近消息
                                     ▲ 本轮新增          ▲ 现有
```

## 1.3 core/context 现状

### 1.3.1 goals-duty

`core/context` 负责压缩的全过程：判断何时压缩、找切点、发摘要请求、校验结果、原子提交、把摘要序列化回对话。职责清楚，本轮不调整。提示词只是这个模块里的一个常量。

### 1.3.2 architecture

| 环节 | 位置 | 现状 |
|---|---|---|
| 压缩提示词 | `core/context/compression-prompt.ts:1-36` | 一个导出常量 `COMPRESSION_PROMPT`，6 节模板加 8 条规则 |
| 摘要请求 | `core/context/context-manager.ts:671-694`，`summaryRequest` | 复用普通请求的 system、tools、settings 和历史，末尾追加一条 user 消息，内容是 `COMPRESSION_PROMPT`；只覆盖输出上限 |
| 输出上限 | `core/context/constants.ts:13`，`SUMMARY_BODY_TOKENS = 16_384` | 开思考时再加思考预算 |
| 生成和校验 | `adapters/ui-runtime/prompt-context.ts:87-164`，`createContextSummaryClient` | 调用工具、没正常结束、正文为空都判失败；思考内容丢弃，只取正文；正文经 `redactPromptSecrets` 处理 |
| 重试 | `core/context/constants.ts:14`，`MAX_SUMMARY_PROVIDER_ATTEMPTS = 2` | 摘要客户端将单步重试设为 0（`adapters/ui-runtime/prompt-context.ts:109`），由摘要层统一控制，含首次最多两次 |
| 附加文件清单 | `core/context/context-manager.ts:737-742`，`candidateText`；`core/context/file-ops.ts:45-58` | 摘要正文后面附上 `<read-files>`、`<modified-files>` |
| 切点 | `core/context/compaction-policy.ts:140-196`，`findCutPoint` | 从末尾往前留约 20K（`KEEP_RECENT_TOKENS`）；至少留最后一组 |
| 放回对话 | `core/context/serializer.ts:67-78` | 摘要消息序列化成一条 user 消息：`<context_summary>\n正文\n</context_summary>`，没有其他文字 |

生成摘要时，`context-manager.ts` 从本次活动历史开始准备请求（`readHistory = sourceHistory`），容量不足时才按组裁剪。切点决定压缩后哪些消息原样留下，同一条近期消息也可能在这次摘要请求里。

模块结构合理，本轮的改动都落在“内容”上：提示词的文字、包装的文字。不需要新增文件或接口。

### 1.3.3 data-model

摘要存成一条带 `origin = "summary"` 的消息（`core/context/summary.ts:4-6`）。存的是正文加文件清单，**不含**包装标签和说明文字；包装在每次序列化时临时加上。所以说明文字的改动不涉及数据迁移，老会话下次请求时自动用上新包装。

旧摘要的处理：下次压缩时，旧摘要会进入被压缩的部分（`context-manager.ts:757`），以序列化后的形式（带包装）出现在摘要请求的输入里。新提示词的合并规则 R11 要能指认它，所以标签里只放正文这一点要保持。

### 1.3.4 dfd-interface

数据流见 §1.2 的图。对外接口不变：`COMPRESSION_PROMPT` 由 `core/context/index.ts:8` 导出，被 `context-manager.ts` 使用。`observability/events.ts:21` 有一个事件名 `llm.context_summary.unused`，只是名字里带这个词，不依赖包装格式。

### 1.3.5 use-case

| 用例 | 现状 |
|---|---|
| 长任务里第一次压缩 | 摘要 800～1400 token，标题齐全；内容质量没有系统验证 |
| 连续多次压缩 | 只有一句“把之前的检查点并进来”，没说过时的怎么处理 |
| 压缩后继续工作 | 主模型不知道摘要的性质和时序，可能把摘要里“还没做”的事重做一遍，或者把助手的建议当成用户批准 |

### 1.3.6 non-functional

| 属性 | 现状 | 本轮影响 |
|---|---|---|
| 缓存 | 摘要请求复用前缀，追加的提示词在最后 | 提示词变长只影响最后一条消息，不影响前缀命中 |
| 成本 | 摘要输出 800～1400 token | 规则变多、去掉 terse 后摘要可能变长，仍受 16384 上限约束 |
| 说明文字的成本 | 无 | 压缩后的请求会多带一小段说明，实际长度随最终措辞和模型分词而定；已压缩的老会话升级后，第一次请求前缀变化，缓存重建一次 |
| 安全 | 正文经 `redactPromptSecrets` 处理；提示词要求不写密钥 | R4 要求保留安全约束原话，与脱敏不冲突：保留的是规则，不是密钥值 |

### 1.3.7 test

| 层 | 现有测试 | 覆盖了什么 | 缺口 |
|---|---|---|---|
| 提示词文本 | `core/context/compression-prompt.test.ts` | 6 个标题存在、没有 `## Risks`、16384、不提摘要 | 不覆盖新结构和新规则 |
| 包装 | 没有专门的单元测试断言包装：`core/context/summary-serialization.unit.test.ts`、`tests/integration/core/context/serializer.integration.test.ts` 都不含 `context_summary`；多个其他测试间接用到包装格式（见 02 §2.9 连带影响面） | 只间接覆盖 | 没有直接断言，没有说明文字 |
| 真实模型，包装 | `core/context/compact.real.test.ts`（`OHBABY_COMPACT_REAL_E2E=1`） | 包装后的摘要请求能被模型接受，一个标记字符串能复述出来 | 不查摘要内容 |
| 真实模型，全流程 | `tests/smoke/compact-token-flow.real.e2e.test.ts`（`OHBABY_RUN_COMPACT_TOKEN_E2E=1`） | 真实压缩、用量下降、重启后仍在、`AMBER-731` 一个事实保留 | 只有一个事实 |
| 上一轮手工样本 | improve-5 验收第 4 节 | Cedar、release 17、E_CHECK_41、job-47、Lin→Mia、投产未批准，人工阅读 | 脚本放在被忽略的目录，没有提交，不能复跑 |

`compact-token-flow` 的会话框架（`tests/smoke/formal-cache-session.ts`、`tests/smoke/compact-token-profiles.ts`）已经能起真实会话、发消息、手动压缩、观察每次请求，第二层验收可以直接复用。

## 1.4 文档与实现对照

| 文档说 | 代码做 | gap |
|---|---|---|
| 上一轮讨论稿 §4.2：七节提示词，每节有详细规则（`../../2026-10-10-compact-cache-and-tool-output/plan/discussion-notes.md`） | 6 节，每节一行占位符，8 条通用规则 | 方向确认后没落地 |
| 上一轮方案 §5.2：压缩后的摘要消息“沿用现有包装，说明它是交接材料、最近的消息会原样保留” | 只有 `<context_summary>` 标签，没有说明 | 包装说明没写 |
| 上一轮方案 §5.2：摘要**请求**不写哪一段会原样保留、不写保留段预算 | 提示词第一句提到“最近的消息”，没写预算和边界 | 一致。本轮新提示词继续不写边界和预算 |
| `docs/core/context/architecture.md:68`：`compression-prompt.ts # summary prompt` | 同 | 一致，不需要同步改 |

## 1.5 跨模块一致性

- `services/reminder/todo.ts`、`services/reminder/skill-usage.ts` 在压缩后重新挂提醒，判断依据是摘要消息的 origin，不依赖包装文字。不受影响。
- `packages/ohbaby-llm/src/client/prompt-cache.unit.test.ts` 用到 `<context_summary>`，说明缓存相关测试对包装格式有假设，改包装时要一起看。

## 1.6 改动影响面

- 生产代码：`core/context/compression-prompt.ts`（重写常量）、`core/context/serializer.ts`（包装加说明）。说明文字的常量放在哪里见 02 §2.2。
- 测试：`compression-prompt.test.ts` 重写；用到包装格式的测试同步；新增 `tests/smoke/compact-quality.real.e2e.test.ts`。
- 不涉及数据迁移、协议、SDK、UI。

## 1.7 SWE 原则审视摘要

- **复杂度**：本轮的改动是“内容”而不是“机制”，偶然复杂度最低。草稿区、后台预压缩、第二次审查这些会引入新机制的做法都已排除。
- **信息隐藏**：包装在序列化时临时加、不存库，这个设计让本轮改包装不需要迁移，保持不变。
- **可验证性**：现在最大的缺口是“改了提示词，无法证明变好了”。所以验收要先跑基线，再对比。
- **可逆性**：提示词和包装都是常量，改坏了可以直接回退。唯一不可逆的代价是老会话的缓存重建一次，可接受。

## 1.8 与既有文档关系

- 上一轮压缩议题的 00～05 是压缩机制的权威文档，本轮不改变其中任何机制决定，只补上它确认了方向但没落地的提示词和包装。
- `docs/core/context/architecture.md` 不需要改。
