# 1. 问题基线与当前实施状态（improve-2）

> 时间口径：分析基于仓库 `main @ 370e5160`（2026-12-01），假定 `improve-1` 已先落地协议层基础。本文只描述当前代码现状与缺陷，不混入目标态设计。

---

## 1.1 问题陈述

1. **畸形工具参数 JSON 与空/非法工具名会直接打断运行或在下一轮永久毒死会话**：
   - `streaming.ts:189-203` 在 `JSON.parse` 失败时直接抛 `ToolCallParseError` 触发 `tool_parse_failure` 终止；`AnthropicNativeAccumulator` 在 `update()`/`finalize()` 提前抛错会被误判为断流；`parseToolCalls` 还漏查了非对象 JSON（`null`/`[]`/原始值）。
   - 对于空工具名（`""`/`"   "`），`anthropic.ts:532`（`!raw.name`）、`openai-responses-stream.ts:127`（`item.name.trim().length > 0`）与 `store.ts:599`（`tool.name.trim() === ""`）会在不同环节硬抛中止整次运行；即便放行到软错误，下一轮回放时 `anthropic.ts:174` / `openai-responses.ts:118` 会抛 `ModelRequestValidationError`，且三 Provider 的 native 与 fallback 路径会把 `"   "`、非法字符（`"functions.read"`、`"bad name!"`）和 > 64 字符工具名原样发往上游触发永久 400。
2. **前台 `bash` 留头去尾、存在双管道编码与字节口径冲突，且缺文本控制字符清洗**：前台命令把 `stdout` 和 `stderr` 分开截头 32,001 字符后拼接再切到 32,000 字符，既会切掉末尾报错堆栈，也会在 `stdout` 打满时挤掉 `stderr`；每块独立 `chunk.toString("utf8")` 会导致跨 chunk 乱码；纯中文 32,000 字符膨胀到 93.75 KiB，与 64 KiB 字节门禁口径打架；且 `bash`/`mcp`/`skill_resource` 未清洗 `\x00` 与危险 C0/interlinear 控制字符。
3. **不同工具的元数据用途不同。** 文件时间戳和翻页游标支持下一次调用。普通 Bash 结果中的生命周期统计，以及任务正文已经列出的任务明细，会占用后续各轮的上下文。
4. **源头存在 10 处不安全的 `.slice()`**：直接按 UTF-16 code unit 截断可能把代理对拦腰切碎，一旦再被 `JSON.stringify` 转成 `\ud8xx` 文本，连出站层 `sanitizeSurrogates()` 都无法修复。

---

## 1.2 已确认的产品/技术分界

依据 [00-discussion.md](./00-discussion.md)：

- **本轮负责**：正常流结束后的畸形工具参数 JSON 与空/非法工具名软容错（含回放清洗）、前台 `bash` 双上限 30% Head + 70% Tail 交错流、精简共享投影并补齐终态与后台编号、源头 10 处 `.slice()` 代理对安全与 `\x00`/控制字符清洗。
- **不在本轮**：`finishReason === "length"` 截断工具调用重发（归 `2026-12-01-agent-loop-hardening` `improve-2`）；MCP 图音跳过与其他资源处理、`structuredContent` 去重和限长、调度器 64 KiB 安全网与工具排序（归 [improve-3](../improve-3/00-discussion.md)）；`write` 服务端文件新鲜度追踪、`edit`/`write` SQLite 与 UI IPC 双份 `diff` 瘦身、`web` Tavily `AbortSignal`（归后续专项）。

---

## 1.3 `core/llm-client`、`core/lifecycle`、`core/tool-scheduler`、`services/providers` 现状（畸形 JSON 与坏工具名链路）

### 1.3.1 goals-duty

- **文档说**：`docs/core/llm-client/architecture.md#L34` 与 `docs/core/lifecycle/architecture.md#L38` 将工具参数 JSON 解析失败视为「协议/解析异常」，不作为普通工具失败交回模型；`docs/core/lifecycle/data-model.md#L27` 将 `tool_parse_failure` 列为终态。
- **代码做**：畸形 JSON 一错即停；空/非法工具名在 3 个 Provider、持久化层和下一轮回放层行为分裂，要么硬失败要么在下一轮 400 毒死会话。
- **Gap**：模型在复杂编辑或长命令中偶发漏转义字符或吐出坏工具名，就会直接打断多步任务甚至卡死整条会话。

### 1.3.2 architecture

当前异常链路有 6 处耦合强约束：

1. **Anthropic 流式前置抛错**：`packages/ohbaby-llm/src/providers/anthropic.ts:530-538,636-654`（`AnthropicNativeAccumulator.update()` 与 `finalize()`）在流未结束或结束时遇 `!raw.name`、非对象 `raw.input` 或畸形/空白 `entry.json` 会直接抛错，落在 `streaming.ts:810-822` 被**误分类为 `ProviderStreamInterruptedError`**；但 `!"   "` 为假，空白工具名反倒穿透到持久化层。
2. **OpenAI Responses 流式空名硬抛**：`packages/ohbaby-llm/src/providers/openai-responses-stream.ts:126-130` 要求 `item.name.trim().length > 0`，遇到 `""` 或 `"   "` 直接中断流。
3. **`parseToolCalls` 漏查非对象根类型**：`packages/ohbaby-llm/src/client/streaming.ts:189-203` 直接 `JSON.parse(call.argumentsJson) as Record<string, unknown>`。模型吐出 `null`/`[]`/`"foo"`/`123` 时会穿透到 `scheduler.ts:347` 与 `packages/ohbaby-agent/src/core/context/file-ops.ts:29,75` 抛出 `TypeError`。
4. **四处 `native.items` 与 `ToolPart` 强一致校验 + `store.ts:599` 空名硬抛**：
   - `packages/ohbaby-llm/src/client/streaming.ts:708-721`（`validateNativeProjection`）
   - `packages/ohbaby-agent/src/core/message/store.ts:596-605`（`prepareModelStep` 校验 `tool.name.trim() === ""` 与 `!isDeepStrictEqual(JSON.parse(tool.argumentsJson), tool.arguments)`，命中后在 `lifecycle.ts:1190-1216` 以 `model_state_persistence_failure` 中止运行）
   - `packages/ohbaby-agent/src/core/message/store.ts:628-639`（校验 `modelState.output`）
   - `packages/ohbaby-llm/src/providers/native-state.ts:185,217-225`（对 OpenAI Responses `function_call.arguments` 调 `JSON.parse`，再比对 `canonicalJson`）
5. **`tool-scheduler` 缺少 `parseError` 短路入口**：`packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts:2049-2106`（`prepareCall`）对无必填参数的工具（`list`/`todo_read`/`glob`/可选参数 MCP）收到 `{}` 会直接放行并执行。
6. **第 N+1 轮工具名回放无清洗，直接触发 400 或校验崩溃**：
   - `anthropic.ts:153-154`（native 快速路径）与 `L169-L184`（非 native 回放：`!name` 抛 `ModelRequestValidationError`，空白/非法字符/> 64 字符原样发出触发 Anthropic 400）。
   - `openai-responses.ts:96-102`（native 快速路径）与 `L112-L121`（`string(call.name, "function name", true)` 对 `""`/`"   "` 抛 `ModelRequestValidationError`，非法字符/> 64 字符触发 400）。
   - `openai-compatible.ts:167-175`（无任何工具名校验，原样发出触发 400）。

### 1.3.3 data-model

- `ParsedToolCall`（`packages/ohbaby-llm/src/client/types.ts:84-93`）目前仅有 `{ callId, name, arguments }`，无 `parseError` / `rawArgumentsExcerpt` 字段。
- `ResolvedToolCall`（`packages/ohbaby-agent/src/core/lifecycle/lifecycle.ts:70-75`）已占用 `rawArguments: string` 字段（由 `JSON.stringify(toolCall.arguments)` 生成并写入 `ToolPart.state.raw`）。
- `ToolState`（`packages/ohbaby-agent/src/core/message/types.ts:147-177`）中只有 `pending` 带 `raw: string`，进入 `error` 状态（`lifecycle.ts:336-342`）后 `raw` 被丢弃，`serializer.ts:175` 回放时执行 `JSON.stringify(part.state.input)`。
- `ToolCallRequest`（`packages/ohbaby-agent/src/core/tool-scheduler/types.ts:165-178`）无 `parseError` 字段。
- SDK 的 `execution.ts:101-109,126-128` 据工具名长度判断重试前是否已有可见进展。同一个带 ID 的错误调用，空串被当成无进展，纯空格却被计入。Web 的 `tool-card.tsx:115`、TUI 的 `tool-part.tsx:46-56`、HTML 导出的 `template.js:239` 都会给这两种调用留下空标题。

### 1.3.4 dfd-interface

- 流式工具调用参数经 Provider delta 汇总为 `accumulatedToolCalls` 字符串，流结束时在 `streaming.ts` 解析，随后按 `commitModelStep`（有 `modelState`）或 `appendToolParts`（无 `modelState`）持久化，再由 `ToolScheduler.prepareCall` 校验并执行。当前只要 `parseToolCalls`、`AnthropicNativeAccumulator` 或 `store.ts:599` 报错，整条数据流在持久化前即硬中断。

### 1.3.5 use-case

- **单工具畸形 JSON**：模型调用 `edit` 时在长代码里漏转义引号 → 当前整个 run 失败，且因 `error.name === "Unknown"`，`failed-history.ts:49-50` 过滤掉了这条失败，模型下次连错在哪都不知道。
- **多工具混合调用**：同一轮里 Call #1 合法、Call #2 畸形 → 当前连 Call #1 也被整步抛弃，且整步有效 token usage 与其他正常调用一并丢失。
- **空/非法工具名**：模型偶发发出 `name: ""`、`"functions.read"` 或超长幻觉名 → 当前要么当轮硬失败，要么下一轮回放直接 400 卡死会话。

---

## 1.4 `shell-jobs` 与 `tools/bash` 现状

### 1.4.1 前台 `bash` 截断、解码与状态回显现状

- **文档说**：`docs/tools/architecture.md#L357` 写 30,000 字符、`docs/tools/data-model.md#L325-L340` 写 32,000 字符（两份权威文档自身不一致）；`docs/tools/test.md#L225-L239` 锁定旧的 `stdout` 在 `stderr` 之前的合并顺序。
- **代码做**：
  - `packages/ohbaby-agent/src/shell-jobs/registry.ts:238-245`：`appendHead()` 分别对 `stdout` 和 `stderr` 只保留前 32,001 字符，后续全部丢弃。
  - `packages/ohbaby-agent/src/shell-jobs/registry.ts:610-611`：`child.stdout.on("data")` 与 `child.stderr.on("data")` 对每个原始 Buffer 直接 `chunk.toString("utf8")`，多字节 UTF-8 跨 chunk 被拆断即乱码。
  - `packages/ohbaby-agent/src/shell-jobs/registry.ts:278-283`：`renderOutput()` 在 `job.background === false` 时把 `stdout` 全部拼在 `stderr` 之前再喂给 `truncateIfTooLong()`（`utils/truncate.ts:6-23`，仅留前 32,000 字符），且**当有输出时，正文完全不显示非 0 `exitCode`、杀死信号 `signal`、硬超时、取消或 `cleanup: unconfirmed`**。
  - `packages/ohbaby-agent/src/tools/bash.ts:419-421`：显式 `run_in_background: true` 只返回 `snapshot.output`（几乎总是 `"Command is still running with no output."`），**正文里完全没有 `jobId`**。
  - `packages/ohbaby-agent/src/utils/truncate.ts:6-23`：仅按 UTF-16 code unit（32,000 字符）限制，纯中文可膨胀至 93.75 KiB，与 64 KiB 字节上限口径不一致。
  - `packages/ohbaby-agent/src/utils/capped-output-file.ts:57-62`：`CappedOutputFile` 保留前 10 MiB 落盘，溢出提示未写明「仅保存了前 10 MiB」。
  - `bash` / `mcp` / `skill_resource` 出口未剥离 `\x00` 与危险 C0/interlinear 控制字符（`[\x01-\x08\x0B\x0C\x0E-\x1F\uFFF9-\uFFFB]`）。

### 1.4.2 既有测试锚点

- `packages/ohbaby-agent/src/tools/bash.unit.test.ts:321-344` 锁死了旧行为 `"keeps foreground stdout before stderr regardless of chunk timing"`。
- `packages/ohbaby-agent/src/tools/bash.unit.test.ts:724-746` 验证 50,000 个 `'x'` 时输出含 `"results truncated"` 且 `metadata.truncated === true`。
- `packages/ohbaby-agent/src/shell-jobs/output-file.unit.test.ts:69-155` 锁死了 `CappedOutputFile` 10 MiB 留头落盘契约（本轮保持落盘行为不变，仅更新诚实提示文案）。

---

## 1.5 `core/context` 与全仓 `<tool_metadata>` 投影现状

位置：`packages/ohbaby-agent/src/core/context/tool-metadata-projection.ts`（全仓仅被 `serializer.ts:217-239` 与 `serialization.ts:64-68` 两处调用；UI 与历史恢复直接读 SQLite 中的原始 `ToolPart.state.metadata`；**全仓所有系统提示词中对 `<tool_metadata>` 的引用为 0**）。

下表区分现有投影候选字段和正文内容。每次实际发送的字段取决于本次执行结果。

| 工具 | 当前 `<tool_metadata>` 投影 | 正文现状与真实缺口 |
|---|---|---|
| `bash`（及已退役 `task_output`/`task_kill`） | 最多 20 个可选 shell 状态字段 | **正文缺口**：非 0 `exitCode`、信号 `signal`、硬超时、取消、`cleanup` 未确认（有输出时全吞掉）；显式 `run_in_background: true` 正文缺 `jobId` |
| `task`（`output` / `stop`） | 23 个字段（20 个 shell 字段 + 3 个 task 字段） | **正文缺口**：`shell-jobs/notice.ts:3-37` 首行已有 `jobId`/`status`/`stopReason`/`cleanup`/`log path`，仅漏了终态 `exitCode` 和 `signal`（而同文件 `L112` 后台完成通知已打印） |
| `task`（`list`） | `taskAction`、`hasMore`、`nextCursor`、`filteredCount`、`pendingStartCount`、`jobs` | **正文缺口**：`tools/task.ts:219` 写了 `"More available; use nextCursor with the same filters."` 却**未打印 `page.nextCursor` 的真实值**，每行也未标 `exitCode` |
| `read` / `write` / `edit` | `path`、`mtimeMs` 等 | 覆盖已有文件需要精确的 `expected_mtime_ms`。共享投影已能提供 `mtimeMs`，空文件同样需要这个值。 |
| `mcp`（`metadata.source === "mcp"`） | 含无上限 `structuredContent` | **正文缺口**：`structuredContent` 目前未进 `output` |
| 其他内置工具 | 依工具及动作而定 | `agent(monitor)` 已跳过重复投影。`agent(list)` 等只移除与正文重复的内容；保留后续操作需要且仅出现在投影中的事实。 |

> 需同步更新的既有测试锚点：
> - 严格流式/解析单测：`packages/ohbaby-llm/src/providers/anthropic-native.integration.test.ts:475-489`、`packages/ohbaby-llm/src/providers/openai-responses.unit.test.ts:1154`、`packages/ohbaby-llm/src/client/completion.unit.test.ts:164-182`（以及保留 `anthropic-native.integration.test.ts:576-592` 的合法冲突校验）。
> - `<tool_metadata>` 与精确输出契约测试：`tool-metadata-projection.unit.test.ts`、`summary-serialization.unit.test.ts:47,57`、`database-store.integration.test.ts:938,1008`、`ui-inprocess.contract.test.ts:589-610,4748,5009,5209`、`tools/read.unit.test.ts`（8 处精确 `toBe` 断言：`L94,L99,L101,L111,L159,L293,L313,L362`）。

---

## 1.6 源头 UTF-16 代理对不安全切片盘点

全仓共定位到 **10 组**流向 LLM 或持久化 JSON 的不安全 `.slice()` 调用点：

1. `packages/ohbaby-agent/src/utils/truncate.ts:23`（`truncateIfTooLong` — `bash`/`web`/`list` 主入口；且 `L26-L38` 的 `readonly string[]` 重载供 `glob.ts:102` 使用，同样仅按 UTF-16 字符计数）
2. `packages/ohbaby-agent/src/utils/format.ts:26`（`formatWithLineNumbers` — 长行按 10,000 字符分段，首尾两端均可能劈开代理对）
3. `packages/ohbaby-agent/src/shell-jobs/registry.ts:242`（`appendHead` — 前台 `bash` 原始输出截头切片）
4. `packages/ohbaby-agent/src/tools/bash.ts:442`（自动转后台回执中 `summary.slice(0, 120)`）
5. `packages/ohbaby-agent/src/tools/utils/ripgrep-search.ts:291` 与 `ripgrep-files.ts:257`（rg stderr 错误切片 8,000 字符）
6. `packages/ohbaby-agent/src/services/search-providers/tavily.ts:283`（`web_fetch` 摘要切片）
7. `packages/ohbaby-agent/src/tools/subagent.ts:131`、`agents/subagents/result-artifacts.ts:30,57`（直接进 `JSON.stringify`，劈开后变成 `\ud8xx`）、`agents/subagents/execution-facts.ts:144,150`
8. `packages/ohbaby-agent/src/goals/tools.ts:61`（目标文本摘要切片）
9. `packages/ohbaby-agent/src/skill/tool.ts:60,62`（拼进 `tools[].description` 发往 LLM）
10. `packages/ohbaby-agent/src/services/session/prompt-sanitizer.ts:79` 与 `title-generator.ts:190`（发往标题生成 LLM）

---

## 1.7 SWE 原则审视摘要

- 同一事实只发一次。Kimi 对正文以外的独有 MCP 结果保留结构化补充。ohbaby 已有聊天与摘要共用的格式化入口，适合在这一处筛选字段。
- **关注点分离（数据真实性 vs 协议出站合法化）**：空/非法工具名不在 SQLite 落库层伪造假名字，而是保持数据库与 `modelState` 原样真实，仅在 Provider 出站边界按 `declaredToolNames` 清洗，一举兼容 `validateNativeProjection` 且覆盖 4 类坏名字。
- **显式错误处理优于静默猜测**：畸形 JSON 不做猜测性 `repairJson`，用显式 `parseError` 信号走 `ValidationError` 交回模型修正，既保安全又防零必填参数误执行。
