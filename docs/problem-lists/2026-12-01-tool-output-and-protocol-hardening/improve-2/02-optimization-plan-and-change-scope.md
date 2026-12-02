# 2. 优化方案与改动面（improve-2：工具参数与空/非法工具名容错、Bash 双上限头尾截断与工具元数据精简）

> 本文是交给后续实施会话的规划契约（本规划会话不写代码）。前置依赖：[improve-1](../improve-1/02-optimization-plan-and-change-scope.md)。按用户要求省略 §2.9 关键改动清单。

---

## 2.1 方案总览

本轮打通四条高频实用改进，分别落在源头编码/控制字符安全、畸形 JSON 与空/非法工具名容错、前台 `bash` 双上限交错流塑造、以及精简内置工具的模型投影 四个清晰边界内：

```text
1. 源头文本与代理对安全：
   utils/truncate.ts: sliceHeadSafe / sliceTailSafe / truncateHeadTailSafe（min(chars, bytes) 双上限）
                      + sanitizeToolText（清理 NUL 等控制字符，保留 \t/\n/\r）；Bash 模型正文另在截断前移除完整 ANSI 序列
   替换全仓 10 处不安全 .slice()；ohbaby-llm/src/providers/sanitize-unicode.ts 内置 6 行本地 sliceHeadSafe

2. 畸形 JSON + 空/非法工具名全链路容错：
   [Turn N 接收/落盘/调度]
     Provider stream: 容忍 typeof name === "string"（含 ""/"   "/非法字符/>64）与坏 JSON/非对象 raw.input
                      （非字符串 name 报错；Anthropic / Responses 缺原生 ID 报错，Chat 唯一归属时补 ID）
     streaming.ts: 剥离前导 BOM；""/"   " -> {}；坏 JSON/非对象 -> parseError + rawArgumentsExcerpt(<=1024)
                   统一克隆对齐 nativeOutput.items（空/坏 JSON -> {} / "{}"）
     store.ts: 移除 tool.name.trim() === "" 硬抛，保住 commitModelStep 与 thinking/reasoning
     tool-scheduler：批量规划先跳过带 parseError 的项，prepareCall 返回该项的工具错误。
       - request.parseError -> validateBasicRequest 后经 makeImmediateErrorResult 直接返回 ValidationError
       - 空/空白工具名 -> 既有 ValidationError；非法/未知工具名 -> 既有 ToolNotFoundError
       - 落为 ToolPart(status: "error") -> 下一轮带 isError: true 交回 LLM 自纠
   [Turn N+1 出站回放清洗]
     ohbaby-llm 三 Provider（validateNativeProjection 校验之后）:
       对 nativeOutput.items 克隆副本 + fallback toolCalls 统一跑 sanitizeReplayToolName(name, declaredTools)
       declaredTools 命中 -> 原样；空/空白 -> "_invalid_tool_name"；其余替换 [^a-zA-Z0-9_-]->_ 并截断 <=64

3. 前台 bash 交错流 30% Head + 70% Tail（双上限）：
   stdout / stderr 输入：原始字节写日志；模型正文按流分别解码和去 ANSI，再按到达顺序合并
     ├─> <jobId>.log (10 MiB CappedOutputFile，不变；超 10 MiB 提示诚实注明仅存前 10 MiB)
     ├─> job.tail (32 KiB，后台任务/自动转后台契约，不变)
     └─> 前台最终正文 ≤ 32,000 个 UTF-16 单元且 ≤ 64 KiB UTF-8；先计入必要提示和分隔符，剩余空间按 30/70 留头尾

4. 精简内置工具的模型投影
   - bash: exit 0 零尾行；异常前台补纯文本尾行（Exit code / Killed by signal / timed out / cancelled / cleanup）
           显式 run_in_background: true 返回带 job_id 的纯文本回执
   - task(output|stop): shellJobStatusLine() 补终态 exitCode 与 signal
   - task(list): 有下一页时通过现有投影提供实际 nextCursor，列表正文只发一份
   - read/write/edit: 通过现有投影传真实的 mtimeMs，保留原精度
   - 聊天与摘要共用 formatToolResultContentForModel；有独有字段才输出标签
   - 历史行缺少正文事实时从已有 metadata 补全；MCP 大结果在 improve-3 封顶
```

---

## 2.2 设计决策表

| 决策项 | 选择 | 理由 | 放弃的选项 | 代价 |
|---|---|---|---|---|
| 畸形 JSON 是直接报错还是 `repairJson` | **不做静默修补**：先剥离可选前导 BOM `\uFEFF`，仅 `""`（含纯空白）视为 `{}`；其余语法错误或非 plain object（`null`/`[]`/原始值）标记 `parseError` | 遵循 `opencode` / `kimi-code` 原则，防止猜测性修补把 `edit`/`bash` 的代码参数悄悄改错；把错误原因与前 1,024 字符原始摘录返给模型最安全 | 像 `pi` 一样自动 `repairJson` | 模型偶发少个引号时会多消耗 1 轮自纠，但零静默误操作风险 |
| `modelState` / `native.items` 在含空串或畸形调用的步骤如何处理 | **同步占位 `{}`**：由 `streaming.ts` 统一归口，在 `ModelStateSchema.parse` / `validateNativeProjection` 之前将所有空串、纯空白、畸形或非对象项在 `nativeOutput.items` 与 `ToolPart.state.input` 同步落为 `{}` / `"{}"` | 既保住同一步里的 Anthropic `thinking` 签名和 Responses `reasoning` `encrypted_content`，又避免空串 `""` 炸穿 `native-state.ts:185`（`JSON.parse("")`）与 `store.ts:596-605` | 仅对 `parseError` 规整（会漏掉 `""`/`"   "` 触发断流）或整步丢弃 `modelState` | Responses 的 `native.items` 中该项由空串/坏串变为 `"{}"`（在 `store: false` 无状态回放模式下完全合法） |
| 空工具名与非法/超长工具名的回放方案 | **数据库原样存 + Provider 出站按 `declaredToolNames` 清洗**（`sanitizeReplayToolName`，在 `validateNativeProjection` 之后作用于 `nativeOutput.items` 克隆副本和 fallback `toolCalls`） | 一次兜住空串 `""`、纯空白 `"   "`、非法字符（`"functions.read"`）和 > 64 字符四类坏工具名；零 DB 迁移、零 `providerToolName` 元数据污染、不撞 `validateNativeProjection`；且 3 条协议工具结果只按 `call_id` 配对不带 `name` | 像 `ZCode` 在落库层改写成 `"empty_tool_name"` + `metadata.providerToolName`（撞 `validateNativeProjection` 且防不住非法字符/>64 字符） | 需同步放宽流式与 `store.ts:599` 非空硬抛（非字符串 `name` 仍报错；缺 ID 按协议区分，Chat 沿用 improve-1） |
| 前台 `bash` 头尾比例与双上限 | stdout、stderr 独立解码后按到达顺序合流。对最终工具正文同时限制 UTF-16 长度与 UTF-8 字节数；超限时先为必要提示留出预算，再按约 30/70 分给头尾 | 既保留开头上下文和尾部报错，也避免长中文日志加上退出码和路径后超过 64 KiB | 仅对命令正文截断后再追加提示 | 更新前台 Bash 顺序与最终返回值的测试 |
| Bash 的 ANSI 与控制字符 | 给模型的 Bash 正文先移除完整 ANSI 序列，再清理 NUL 等危险控制字符，保留制表符、换行和回车。按流处理，清洗后再计量和截断 | 模型能读到原始报错文字，转义序列也不会占正文预算 | 把 ESC 当普通控制字符直接删除，留下可见的颜色码残片 | 在每根输出管道末尾短暂保留有界的未完成序列；日志写原始字节，`read` 继续遵循文件读取契约 |
| `<tool_metadata>` | 保留聊天与摘要共用的投影，按工具剔除重复字段 | 旧会话和新会话都能拿到继续操作的事实 | 取消标签后为每个工具重写正文和历史兼容逻辑 | 精简字段后，旧历史生成的请求前缀可能变化 |
| `mtimeMs` | 保留有值的原始数值，模型可直接填写 `expected_mtime_ms` | 空文件、越界读取和小数毫秒都要支持 | 给每份文件正文加时间戳尾行 | 沿用现有覆盖写入契约 |

---

## 2.3 分阶段实施

> 以下 Stage 均属 `improve-2` 同一轮内纵切，实施完成后统一汇总写入 `improve-2/05-implementation-acceptance.md`。

### Stage 1：源头 UTF-16 代理对安全双上限截断、`\x00`/控制字符清洗与 10 处修复

- **目标**：先打通底层代理对安全 + 字符/字节双上限切片函数与文本控制字符清洗，供 `ohbaby-agent` 各工具与 Stage 3（`bash`）复用，同时在 `packages/ohbaby-llm` 内提供零上游依赖切片助手供 Stage 2 使用。
- **改动文件清单**：
  - `packages/ohbaby-llm/src/providers/sanitize-unicode.ts`：新增约 6 行本地纯函数 `sliceHeadSafe(text: string, maxUnits: number): string`（保持 `packages/ohbaby-llm` 零 workspace 依赖，不反向导入 `ohbaby-agent`）。
  - `packages/ohbaby-agent/src/utils/truncate.ts`：
    - `sanitizeToolText(text)` 在指定工具出口清理 NUL、危险 C0 控制字符及 `\uFFF9–\uFFFB`，保留 `\t`、`\n`、`\r`。Bash 模型正文先处理完整转义序列，再调用此函数；文件读取与磁盘日志走各自原有路径。
    - 新增并导出 `sliceHeadSafe(text: string, maxUnits: number, maxBytes?: number): string`、`sliceTailSafe(text: string, maxUnits: number, maxBytes?: number): string`、`truncateHeadTailSafe(text: string, limits: { maxUnits: number; maxBytes?: number }, options?: { headRatio?: number; lineSnapMarginRatio?: number; marker?: (omittedChars: number) => string }): { text: string; truncated: boolean }`。
    - 边界规则：头部切片若末位落在高代理 `0xD800–0xDBFF` 退回 1 位；尾部切片若首位落在低代理 `0xDC00–0xDFFF` 前进 1 位；若传入 `maxBytes`，**必须在总预算内先扣减截断/省略标记的字节与字符数**再按 30/70 分配头尾，确保最终输出（含标记）严格满足 `<= maxUnits` 且 `<= maxBytes` 且不劈开代理对；换行对齐仅在头尾各外缘 `20%` 窗口内寻找换行，找不到直接按代理对安全硬切；`omittedChars` 按实际裁切后的 `totalChars - keptHead.length - keptTail.length` 计算；对既有孤立代理字符用 `toWellFormed()` 归正。
    - 更新 `truncateIfTooLong()` 的**字符串重载（`L14-L24`）与 `readonly string[]` 数组重载（`L26-L38`，供 `glob.ts:102` 使用）**：保留原有 `maxChars` 正文长度契约，省略标记不占这个参数；新增的 65,536 UTF-8 字节上限包含正文、标记及分隔符（数组重载须计入 `"\n"` 分隔符与 `\n\n... [results truncated]` 后缀字节，字符串重载亦须先扣减后缀字节再调用 `sliceHeadSafe`），`persistDisplayedOutput` 拼接路径和提示后仍按 64 KiB 验收，已知提示先预留空间，保证 `glob`/`list`/`web` 的完整输出严格 ≤ 64 KiB，不会意外触发 `improve-3` 调度器二次截断。
  - 修复其余不安全 `.slice()` 调用点：
    - `packages/ohbaby-agent/src/utils/format.ts`（`formatWithLineNumbers` 分段时若末位落在高代理则该段少取 1 位，把完整代理对留到下一段开头）。
    - `packages/ohbaby-agent/src/tools/bash.ts:442`（自动转后台回执中 `summary.slice(0, 120)` 换用 `sliceHeadSafe`）。
    - `packages/ohbaby-agent/src/tools/utils/ripgrep-search.ts`、`ripgrep-files.ts`。
    - `packages/ohbaby-agent/src/services/search-providers/tavily.ts`。
    - `packages/ohbaby-agent/src/tools/subagent.ts`、`agents/subagents/result-artifacts.ts`、`agents/subagents/execution-facts.ts`。
    - `packages/ohbaby-agent/src/goals/tools.ts`、`skill/tool.ts`。
    - `packages/ohbaby-agent/src/services/session/prompt-sanitizer.ts`、`title-generator.ts`。
- **完成定义（DoD）**：
  - emoji（`😀`、`👨‍👩‍👧‍👦`）及扩展汉字落在切分边界前/中/后的单测全绿，所有输出 `isWellFormed() === true` 且含截断标记后总字节严格 `<= maxBytes`。
  - `truncateIfTooLong` 字符串与 `string[]` 数组双重载在 30,000 中文路径/文本下返回值均严格 ≤ 64 KiB。
  - `formatWithLineNumbers` 切分跨边界代理对后拼接还原与原文一致，不丢字符、不生乱码。
  - 控制字符清洗保留制表符、换行、回车、中文及 emoji。Bash 分段 ANSI 和原始日志的行为在 Stage 3 从工具入口验收。

### Stage 2：畸形工具参数 JSON 与空/非法工具名全链路软容错

- **目标**：让正常流结束时的畸形参数 JSON、非对象根类型、以及空/空白/非法字符/超 64 字符工具名全部走可自纠的软错误闭环，且下一轮回放绝不触发客户端校验错或上游 HTTP 400。
- **改动文件清单**：
  - `packages/ohbaby-llm/src/client/types.ts`：`ParsedToolCall` 新增可选字段 `readonly parseError?: string` 与 `readonly rawArgumentsExcerpt?: string`（仅参数解析失败时存在，命名显式避开 `lifecycle.ts` `ResolvedToolCall.rawArguments`）。
  - `packages/ohbaby-llm/src/providers/tool-name.ts`（或并入 `tool-call-id.ts` 同层）：
    - 导出 `sanitizeReplayToolName(name: string, declaredToolNames: ReadonlySet<string>): string`：
      - 若 `declaredToolNames.has(name)` → 原样返回（零缓存扰动）。
      - 否则若 `name.trim() === ""` → 返回 `"_invalid_tool_name"`；否则执行 `name.replace(/[^a-zA-Z0-9_-]/g, "_").slice(0, 64) || "_invalid_tool_name"`。
  - `packages/ohbaby-llm/src/providers/anthropic.ts`：
    - Anthropic 收到首段时保留初始 `raw.input` 或它的错误信息，等参数收齐再判断。工具名要求为字符串，允许以空串进入既有工具名校验；继续要求非空调用 ID。
    - 若没有后续参数片段，使用首段输入：合法对象（含 `{}`）原样交付，数组、字符串、数字或 `null` 标记为该调用的参数错误。若有参数片段，收齐后解析；合法对象可补全初始占位，畸形 JSON 或非对象标记为参数错误。合法的非空初始对象与合法增量对象冲突时，保留原协议错误。仅在明确判定坏参数后才为原生回放使用 `{}` 占位；调度器须同时收到错误标记。
    - `improve-3` 接入旧 MCP 长名后，已识别的旧 MCP 调用在通用截取前使用与注册一致的短名规则；原生回放和普通回放都要覆盖。
    - Turn N+1 回放（`L153-L184`，在 `nativeOutputForMessage` / `validateNativeProjection` **之后**）：对克隆的 `output.items` 中 `tool_use.name` 与 fallback 路径的 `call.name`（移除 `L174` `if (!name) throw`）统一执行 `sanitizeReplayToolName(name, declaredToolNames)`。
  - `packages/ohbaby-llm/src/providers/openai-responses-stream.ts`（`L126-L130`）：将 `item.name.trim().length > 0` 放宽为 `typeof item.name === "string"`（继续要求非空 `call_id`）。
  - `packages/ohbaby-llm/src/providers/openai-responses.ts`（`L96-L121`）：在 `nativeOutputForMessage` 之后，对克隆的 `native.items` 中 `function_call.name` 与 fallback 路径 `string(call.name, "function name", false)` 统一执行 `sanitizeReplayToolName(name, declaredToolNames)`。
  - `packages/ohbaby-llm/src/providers/openai-compatible.ts`（`L167-L175`）：出站 `function.name` 执行 `sanitizeReplayToolName(call.name, declaredToolNames)`。
  - `packages/ohbaby-llm/src/providers/native-state.ts`：加固 `nativeProjection`（`L185`）与 `validateNativeProjection`（`L217`），对历史脏数据中的空串/坏 JSON `arguments` 安全降级为 `{}`；将 `canonicalJson`（`L196`）中的 `a.localeCompare(b)` 改为码点比较。
  - `packages/ohbaby-llm/src/client/streaming.ts`（流结束规整唯一归口）：
    - 改造 `parseToolCalls()`：先剥离可选前导 BOM `\uFEFF`；空串或纯空白映射为 `{}`；`JSON.parse` 失败或结果非 plain object 时不抛 `ToolCallParseError`，产出 `{ callId, name, arguments: {}, parseError, rawArgumentsExcerpt: sliceHeadSafe(raw, 1024) }`（调用包内 `sanitize-unicode.ts` 的 `sliceHeadSafe`），严禁 `repairJson`。Responses 原生调用副本同步使用去掉前导 BOM 的合法参数文本。
    - 在 `ModelStateSchema.parse` 与 `validateNativeProjection` 之前，凡任一条调用的原始 `argumentsJson` 被规整为空对象（含 `""`、纯空白、畸形、非对象），克隆 `nativeOutput.items` 并将对应的 Responses `function_call.arguments` 同步规整为 `"{}"`（Anthropic 已在 `finalize()` 落 `{}`），避免空参数引发投影校验异常。若合法非空对象仅带前导 BOM，原生副本保存剥去 BOM 的原参数文本，下一轮仍能读到完整参数。
    - 保留 `ToolCallParseError` 类导出向后兼容；保持 `finishReason === "length"` / `"content_filter"` 跳过 `parseToolCalls`。
  - `packages/ohbaby-agent/src/core/message/store.ts`（`L596-L605`）：移除 `prepareModelStep` 中的 `tool.name.trim() === ""` 硬抛（保留 `tool.callId.trim() === ""` 与 JSON 等价校验），避免空/空白工具名触发 `model_state_persistence_failure`。
  - `packages/ohbaby-agent/src/core/tool-scheduler/types.ts` & `scheduler.ts`：
    - `ToolCallRequest` 新增可选 `readonly parseError?: string` 与 `readonly rawArgumentsExcerpt?: string`。
    - 批量入口 `executeBatch()` 为每项并行调用 `prepareCall()` 和资源规划。带 `parseError` 的调用直接返回现有 `ValidationError` 工具结果，附原因及有界原文摘录；批量规划分支同时跳过该项的工具查找、资源规划和锁申请，在该槽位记下 `{ tool: undefined, resources: [] }`。空列表表示无资源访问，避免被当作作用范围未知的调用而阻塞同批后项。该项不进审批或执行，同批合法项按原流程运行。空名、未知工具名继续走既有的名称校验。
  - `packages/ohbaby-agent/src/core/lifecycle/lifecycle.ts`：
    - 将 `ParsedToolCall.parseError` 和 `rawArgumentsExcerpt` 传给 `ToolCallRequest`，保留现有 `ResolvedToolCall.rawArguments` 与 `ToolPart.state.raw`。空名或纯空白名走现有名称校验并返回失败，核对 `beforeToolCall` 对该路径的行为。
  - SQLite 和实时事件保留原名与调用 ID。Web 卡片、TUI、HTML 导出遇到空名或纯空白名时显示同一个可读标题，失败状态和原因跟随原调用 ID。SDK 在计算重试进度时把这条已经显示的失败调用计为可见输出。`_invalid_tool_name` 仅用于发给模型的工具名。
    - `terminalReason: "tool_parse_failure"` 仅保留用于 `shouldExecuteTools && parsedToolCalls.length === 0` 等协议空壳场景。
  - 同步迁移 3 处断言旧严格抛错行为的既有单测：`packages/ohbaby-llm/src/providers/anthropic-native.integration.test.ts:475-489`、`packages/ohbaby-llm/src/providers/openai-responses.unit.test.ts:1154`、`packages/ohbaby-llm/src/client/completion.unit.test.ts:164-182`（保持 `anthropic-native.integration.test.ts:576-592` 原样全绿）。
- **完成定义（DoD）**：
  - 三种协议均在正常收流后判断参数。空或纯空白的参数文本沿用 `{}`，带 BOM 的合法对象正常解析，再按工具自身的参数要求校验。畸形 JSON 或非对象只让该项落为工具错误，下一轮模型收到错误原因。空/空白/非法或过长的工具名按既定名称规则回放，保留原生合法参数冲突校验。
  - 非字符串 `name`（`undefined`/`null`/数字）仍报协议错误；Anthropic / Responses 缺少原生 ID 同样报错，Chat 对归属唯一的调用沿用 improve-1。
  - 对归属明确的坏调用，即使工具没有必填参数，资源规划、审批和执行次数也均为零。
  - 同一轮 1 合法 + 1 畸形/空名混合调用时，合法项正常执行、`commitModelStep` 与同源 `thinking`/`reasoning` 签名完好无损。

### Stage 3：前台 `bash` 双上限单一交错流 30% Head + 70% Tail 截断

- **目标**：让前台 `bash` 同时保住开头上下文与末尾报错堆栈，消灭 `stdout` 挤掉 `stderr`、双管道跨 chunk UTF-8 乱码、中文 3 倍字节膨胀口径冲突与 `\x00`/控制字符污染。
- **改动文件清单**：
  - `packages/ohbaby-agent/src/shell-jobs/registry.ts`：
    - 前台任务不再维护分离的 `stdout` / `stderr` 字符串和每块独立 `chunk.toString("utf8")`。
    - stdout、stderr 各自流式解码，兼容字节块与已有测试的字符串块，结束时刷新解码器。两根管道分别处理 ANSI：在同一管道的下一个块到达时续接未完序列，只保留有界的尾部状态。完整移除转义序列后，再清理危险控制字符、按到达顺序写入头尾缓冲。磁盘日志直接接收原始块，沿用 10 MiB 上限。
      - 在前台 Bash 组装最终工具正文的位置统一结算双上限：`output.length <= 32_000` 且 `Buffer.byteLength(output, "utf8") <= 65_536`。短输出连同必要状态行能放下时完整返回，不加省略标记或日志提示。
      - 需要截断时，先按实际文本为退出状态、省略标记（含实际略去的 UTF-16 单元数）、日志位置或不可用提示及换行留足两种预算。剩余额度约 30% 留头、70% 留尾，沿用换行对齐与代理对安全切片。最终结果保留尾部报错、异常状态和日志提示；这些信息只拼一次，全部计入上限。转后台失败时，Bash 最后添加的停止原因和清理状态也参与预算；超长的动态错误说明可缩短。
    - 后台分支（含自动转后台）保持 32 KiB `job.tail`，其 `truncated` 仅依据 `job.outputBytes > job.tail.length` 判断，不被前台头缓冲状态污染，且输出亦经 `sanitizeToolText()` 清洗。
  - `packages/ohbaby-agent/src/utils/capped-output-file.ts`：`CappedOutputFile` 10 MiB 留头落盘行为不变，将 `outputFileNotice` 在 `reason === "size-limit"` 时的提示文案改诚实（明确注明 *"only the first 10 MiB were saved; output beyond 10 MiB is not in this file"*）。
  - `packages/ohbaby-agent/src/tools/bash.unit.test.ts`：更新 `L321-L344` 旧顺序测试为验证时间交错输出，并补齐 30/70 头尾保留、双上限纯中文严格 ≤ 64 KiB、大 `stdout` + 尾 `stderr`、双管道穿插跨 chunk UTF-8、100 KiB 单行不退化、`\x00` 剥离与 10 MiB `size-limit` 诚实提示单测。
- **完成定义（DoD）**：
  - 对 50,000 英文、50,000 中文字符和超长单行，直接检查最终返回的 `output`：头尾标记和实际省略数正确，含路径、状态和分隔符后仍满足两种上限。若磁盘日志也被截断，提示说明 10 MiB 文件上限及保留范围。
  - 40,000 字符 `stdout` 后紧跟 200 字符 `stderr` 报错时，末尾 `stderr` 报错完整保留。
  - `stdout` 与 `stderr` 穿插拆字节写入 3 字节中文 / 4 字节 emoji 时零乱码，且 `string` chunk 测试零报错；`\x00` 与 `\uFFF9-\uFFFB` 被剥离。

### Stage 4 精简模型看到的工具元数据

聊天和摘要沿用 `formatToolResultContentForModel()`。正文放执行结果，紧凑的 `<tool_metadata>` 补充模型下一步真正用得到的字段。没有字段时省去标签。
- **改动文件清单**：
  - `packages/ohbaby-agent/src/tools/bash.ts` & `packages/ohbaby-agent/src/shell-jobs/registry.ts`：
    - 前台正常 `exitCode === 0`（未超时、未取消、`cleanup === "confirmed"`）：零额外状态尾行（空输出维持 `"Command completed with no output."`）。
    - 前台异常结束时保留相应的纯文本状态尾行（见下列文案）。这些行使用 Stage 3 最终正文预留的预算，每项只出现一次。
      - 非 0 退出码：`Exit code: <N>`
      - 信号终止：`Killed by signal: <SIG>`
      - 硬超时：`Command timed out.`
      - 取消：`Command was cancelled.`
      - 清理未确认/进行中：`Process cleanup: <unconfirmed|in-progress>.`
    - 显式 `run_in_background: true`（`bash.ts:419-421`）：改为与自动转后台一致的纯文本回执，明确包含 `job_id`、状态、截止时间说明及已捕获输出（若有），例如：`Shell job <jobId> started in the background. Status <status>. <Hard deadline ... | No hard deadline.> Use task(action="output", job_id="<jobId>") to inspect it.`。
  - `packages/ohbaby-agent/src/shell-jobs/notice.ts`（`L3-L37`）& `packages/ohbaby-agent/src/tools/task.ts`（`L135-L179,L210-L226`）：
    - `shellJobStatusLine()` 补齐终态 `exitCode` 与 `signal`（与同文件 `renderShellJobNotice` `L112` 一致），使 `task(output)` / `task(stop)` 纯文本完全自包含。
    - `task(list)` 使用现有投影提供真实 `nextCursor`。模型已经能从列表正文读取的任务明细省去重复投影，独有且影响下一步的退出信息应保留。
  - 文件读写继续复用 `mtimeMs` 投影。空文件、越界读取等只要拿到了真实时间戳就传原值；没有时间戳时省略，避免把缺值写成零。
  - `packages/ohbaby-agent/src/core/context/tool-metadata-projection.ts`：
    - 普通前台 Bash 省去内部计时与计数；`agent(list)` 等按动作去掉正文已有的重复数据，保留操作所需的独有信息。`agent(monitor)` 延续原有行为。
    - 旧记录和新记录走同一入口。旧正文如果缺后台编号、异常终态、日志路径或分页信息，优先从已有 metadata 补齐；只读历史记录。MCP 的独有结构化内容在 improve-3 统一去重并受最终字节预算约束。
  - 在现有投影、摘要和恢复测试里校验最终内容。文件正文及原有精确输出断言继续适用。
- **完成定义（DoD）**：
  - 聊天与摘要都能读到下一步所需的时间戳、游标、后台编号与异常状态。检查新调用和重开的旧记录，逐项确认没有重复列表、空标签或普通 Bash 的生命周期统计。
  - UI 工具卡片与历史恢复仍从 SQLite `ToolPart.state.metadata` 正常读取完整元数据。
  - MCP `structuredContent` 在本轮独立合入时保持零回归。

---

## 2.4 按包/目录的改动面

| 包/目录 | 新增 | 修改 | 删除 | 说明 |
|---|---|---|---|---|
| `packages/ohbaby-llm/src/client/` | 无 | `types.ts`、`streaming.ts` | 无 | `ParsedToolCall` 增加 `parseError`/`rawArgumentsExcerpt`，统一规整空串/BOM/非对象/畸形 JSON 并对齐 `nativeOutput.items` |
| `packages/ohbaby-llm/src/providers/` | `tool-name.ts`（或并入 `tool-call-id.ts`） | `anthropic.ts`、`openai-responses-stream.ts`、`openai-responses.ts`、`openai-compatible.ts`、`native-state.ts`、`sanitize-unicode.ts` | 无 | 空/非法工具名放宽接入与出站 `sanitizeReplayToolName` 清洗；加固 `AnthropicNativeAccumulator` 与 `native-state`；包内新增 `sliceHeadSafe` |
| `packages/ohbaby-agent/src/utils/` | 无 | `truncate.ts`、`format.ts`、`capped-output-file.ts` | 无 | 双上限代理对安全截断、`sanitizeToolText`（剥 `\x00`/控制字符）、10 MiB 诚实提示文案 |
| `packages/ohbaby-agent/src/shell-jobs/` | 无 | `registry.ts`、`notice.ts` | 无 | 前台双上限 30/70 交错流 + 双独立 `TextDecoder`；`shellJobStatusLine` 补 `exitCode`/`signal` |
| `packages/ohbaby-agent/src/tools/` | 无 | `bash.ts`、`task.ts` 及涉及源头切片的工具 | 无 | 异常 Bash 状态、显式后台回执、文本切片 |
| `packages/ohbaby-agent/src/core/message/` | 无 | `store.ts` | 无 | 移除 `prepareModelStep` 对 `tool.name.trim() === ""` 的硬抛 |
| `packages/ohbaby-agent/src/core/tool-scheduler/` | 无 | `types.ts`、`scheduler.ts` | 无 | `ToolCallRequest.parseError` 在 `prepareCall` 经 `makeImmediateErrorResult` 短路返回 `ValidationError` |
| `packages/ohbaby-agent/src/core/lifecycle/` | 无 | `lifecycle.ts` | 无 | 透传 `parseError`/`rawArgumentsExcerpt`，收窄 `tool_parse_failure`，核对空名钩子边界 |
| `packages/ohbaby-agent/src/core/context/` | 无 | `tool-metadata-projection.ts` 与现有测试 | 无 | 精简字段，聊天和摘要都可从旧记录读出必要事实 |
| SDK、Web、TUI、HTML 导出 | 无 | `execution.ts`、`tool-card.tsx`、`tool-part.tsx`、HTML 的 `template.js` | 无 | 空名失败调用有可读标题、错误按 ID 配对，SDK 正确显示当前进度 |
| 其他源头 `.slice()` 调用点 | 无 | `services/search-providers/tavily.ts`、`agents/subagents/{result-artifacts,execution-facts}.ts`、`goals/tools.ts`、`skill/tool.ts`、`services/session/{prompt-sanitizer,title-generator}.ts` | 无 | 全部换用 `sliceHeadSafe` |

### 关联模块级改进文档（双向链接）与同步文档

- Providers：[docs/services/providers/improve-1/02-change-spec.md](../../../services/providers/improve-1/02-change-spec.md)
- LLM Client：[docs/core/llm-client/improve-4/02-change-spec.md](../../../core/llm-client/improve-4/02-change-spec.md)
- Lifecycle：[docs/core/lifecycle/improve-5/02-change-spec.md](../../../core/lifecycle/improve-5/02-change-spec.md)
- Context：[docs/core/context/improve-8/02-change-spec.md](../../../core/context/improve-8/02-change-spec.md)
- Tool Scheduler：[docs/core/tool-scheduler/improve-3/02-change-spec.md](../../../core/tool-scheduler/improve-3/02-change-spec.md)
- 轻度影响文档（实施后顺手同步，不另建模块目录）：`docs/tools/architecture.md#L357`、`docs/tools/data-model.md#L325-L340`、`docs/tools/test.md#L225-L239`（统一为 `min(32,000 chars, 64 KiB bytes)` 交错流 30/70 与异常纯文本尾行，移除旧的 `stdout`-before-`stderr` 与自相矛盾的 30,000 描述）。

---

## 2.5 API / 协议 / 迁移与兼容

- SQLite 继续保留供 UI 和历史恢复使用的 `ToolPart.state.metadata`。
- 重开旧会话后，精简过的历史可能改变请求前缀。固定历史输入在聊天和摘要中都应产生稳定的工具内容。
- **向后兼容**：`ParsedToolCall.parseError`、`ToolCallRequest.parseError` 均为可选字段；`ToolCallParseError` 类继续保留导出；`sanitizeReplayToolName` 对合法已声明工具名原样零改动。

---

## 2.6 风险与回滚

| 风险 | 影响 | 缓解措施 | 回滚方式 |
|---|---|---|---|
| `prepareCall` 短路漏掉零必填参数工具 | 误调用 `list`/`todo_read` 或无参 MCP 工具 | `prepareCall` 在 `validateBasicRequest` 之后、`lookupTool`/`createCall` 之前最先检查 `request.parseError` 并经 `makeImmediateErrorResult` 强制返回 `ValidationError`，加专门红队单测锁死 | 回退 Stage 2 提交即可恢复旧行为 |
| 同源原生回放清洗空名或非法工具名后，端点可能拒绝下一轮 | 下一轮可能返回 400 | 本地比对签名、redacted 或加密推理块的内容、顺序和原生轮次边界。真实端点收到下一轮请求并正常响应，才记录该端点验收通过 | 记录实际请求中变动的字段和端点响应，保留原始历史，再定位出站差异 |
| 精简字段时遗漏后续调用所需信息 | 覆盖文件、翻页或查询后台任务失败 | 从新旧工具结果实际取值，验证 `write`、`task(list)` 和 `task(output)` 的下一步调用 | 可单独回退 Stage 4 |
| 前台 `bash` 自动转后台时 `truncated` 标志错误继承前台头截断 | 后台快照误报 `truncated: true` | 后台分支严格按 `outputBytes > tail.length` 判定，与前台头截断标志解耦 | Stage 3 独立提交，可单独回退 |

---

## 2.7 与 00 边界对齐检查

- 00 确认的全部四块目标（畸形 JSON 与空/非法工具名全链路软容错、前台 `bash` 双上限 30/70 交错流、精简共享投影并保留后续操作所需事实、源头代理对安全与 `\x00`/控制字符清洗）在 Stage 1–4 均有明确落点与 DoD。
- 未碰 `finishReason === "length"` 续跑、未碰 MCP 媒体与工具排序、未改 `CappedOutputFile` 10 MiB 落盘策略。

---

## 2.8 不在本轮

以下事项不在本轮实施，已登记供后续跟进：

- **服务端追踪文件新鲜度**留待后续专项。本期保留 `expected_mtime_ms`。
- **`edit` / `write` 在 SQLite 与 UI IPC 中重复存储两份 `diff`（`output` + `metadata.diff`）**：归入后续独立的「存储与 UI 契约瘦身专项」，不纳入本批次。
- **`web_search` / `web_fetch` 向 Tavily 透传 `AbortSignal`**：归入后续取消/超时专项。
- MCP 图音跳过与其他资源处理、`structuredContent` 去重和限长、调度器 64 KiB 安全网、MCP 64 字符名与根 Schema 规范化、工具列表排序 → 见 [improve-3](../improve-3/02-optimization-plan-and-change-scope.md)。
- `finishReason === "length"` 截断工具重发 → 见 `2026-12-01-agent-loop-hardening`。
