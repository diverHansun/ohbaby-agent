# 4. 测试与验收标准（improve-2：工具参数与空/非法工具名容错、Bash 双上限头尾截断与工具元数据精简）

> 遵循仓库根目录 Vitest 分层约定（`*.unit.test.ts`、`*.contract.test.ts`、`*.integration.test.ts`）与 `docs/core/llm-client/test.md` 包边界约定。

---

## 4.1 测试范围

- **单元测试（`*.unit.test.ts`）**：覆盖 `sliceHeadSafe`/`sliceTailSafe`/`truncateHeadTailSafe`（含 `maxBytes` 双上限）、`sanitizeToolText`、`formatWithLineNumbers` 跨边界代理对、`parseToolCalls` 各种畸形与非对象输入、`sanitizeReplayToolName`、`scheduler.ts` `parseError` 前置短路、前台 `bash` 双上限 30/70 交错流与双独立 `TextDecoder`、异常状态、后台编号、`nextCursor` 和 `mtimeMs` 的实际模型输出。
- **集成与契约测试**覆盖三条协议的坏参数回放，并复用现有用例验证旧会话重开后的覆盖写入、翻页及后台任务查询。

---

## 4.2 关键场景与用例

| ID | 场景 | 类型 | 验证点 | 对应 02 Stage |
|---|---|---|---|---|
| T1 | 代理对边界、双上限切片与控制字符清洗 | unit | 在高/低代理交界处执行 `sliceHeadSafe`/`sliceTailSafe`/`truncateHeadTailSafe`（含 `maxBytes = 65_536`）与 `formatWithLineNumbers`，结果均满足 `isWellFormed() === true` 且 UTF-8 字节 ≤ `maxBytes`；`sanitizeToolText` 剥离 `\x00`、危险 C0 与 `\uFFF9-\uFFFB` 并保留 `\t`/`\n`/`\r`/emoji | Stage 1 |
| T2 | 10 处源头切片不产 `\ud8xx` 且 `string`/`string[]` 双重载严格 ≤ 64 KiB | unit | 对含末尾 emoji 的文本执行 `bash.ts:442`、`result-artifacts`、`skill/tool`、`tavily`、`prompt-sanitizer` 等截断并 `JSON.stringify`，不含 `\ud8` / `\udc` 孤立转义序列；`truncateIfTooLong` 的字符串与 `readonly string[]` 双重载（`glob`/`list`/`web` 30,000 中文路径/文本）含截断标记后总字节严格 ≤ 64 KiB。在已有用例中计入落盘路径提示，按最终工具结果复核字节数 | Stage 1 |
| T3 | 畸形 JSON、空串/BOM & 非对象根类型转 `parseError` | unit | `parseToolCalls` 收到 `"{bad"`、`"[1,2]"`、`"null"`、`'"abc"'`、`"123"` 时不抛 `ToolCallParseError`，输出 `arguments: {}`、`parseError` 与截断至 1,024 字符的 `rawArgumentsExcerpt`；收到 `""`、`"   "` 或带前导 `\uFEFF` 的合法 JSON 时正常解析，且 OpenAI Responses 原生投影通过；带 BOM 的非空对象在下一轮实际请求里仍含原字段并可直接解析 | Stage 2 |
| T4 | Anthropic 首段及增量、Responses 工具名 | integration | Anthropic 无参数增量时分别输入完整 `{"path":"a.txt"}`、`{}`、`[]` 和 `null`：前两项保留原输入，后两项携带解析错误。覆盖先有占位再收到合法对象，以及收齐后仍为坏 JSON；合法非空初始对象与合法增量冲突保留协议错误。Anthropic 和 Responses 的空名或空白名交给工具名校验，非字符串名或缺失原生调用 ID 仍按协议错误处理。 | Stage 2 |
| T5 | 批处理中坏调用跳过规划、审批和执行 | integration | 同批发起参数错误的 `list` 与合法的 `read`。从批量入口验证 `list` 得到参数错误，资源规划、审批和执行次数均为零；`read` 执行一次并返回预期文件内容。 | Stage 2 |
| T6 | 畸形 JSON + 空/非法工具名多轮回放自纠闭环 | integration | 分别测试 `name: ""`、`"   "`、`"functions.read"`、100 字符工具名与 1 合法 + 1 畸形混合调用（覆 Anthropic 含 signed `thinking`、OpenAI Responses 含 `reasoning` 与 OpenAI Compatible）：`commitModelStep` 成功、合法结果与坏调用的错误按各自 ID 落库，第 N+1 轮请求同时包含合法结果和对应调用的错误原因；第 N+1 轮出站经 `sanitizeReplayToolName` 清洗后满足 `^[a-zA-Z0-9_-]{1,64}$`（正常已声明工具名原样不变）、模型修正后成功完成任务。空串和纯空白名共用此案例，再复用现有 Web、TUI、HTML 展示及 SDK 进度用例，核对两者均有可读标题、展示各自 ID 对应的失败原因，且均计作可见进展。原始事件与历史保留原名。 | Stage 2 |
| T7 | `finishReason === "tool_calls"` 但 0 条调用兜底 | unit | 仍按 `tool_parse_failure` 安全收尾，不陷入空循环 | Stage 2 |
| T8 | 前台 Bash 最终工具正文的双上限 | unit | 通过 Bash 工具入口取最终 `output`，用 50,000 英文、50,000 中文字符和 100 KiB 单行检查头尾均保留。路径提示、省略标记、退出状态和换行都计入 `output.length <= 32_000` 和 `Buffer.byteLength(output, "utf8") <= 65_536`，剩余预算约 30/70，略去数量与实际一致。覆盖仅因加上异常状态才越界的输入；短成功输出完整返回。超过 10 MiB 时提示日志文件仅保留开头部分。加上转后台失败原因和清理状态后，再量模型实际收到的完整结果，清理状态只出现一次 | Stage 3 |
| T9 | 长 stdout 后保留 stderr 报错及退出状态 | unit | 输入长中文 stdout、带唯一标记的尾部 stderr，命令以 1 退出。在同一份最终正文中查到开头标记、完整尾部报错、`Exit code: 1` 和实际日志路径，并核对 T8 的双上限。少量交错输出按到达顺序完整保留。 | Stage 3 |
| T10 | 前台 `bash` 双管道穿插跨 chunk UTF-8 与 `\x00` 清洗 | unit | 将 `stdout` 的 3 字节中文 / 4 字节 emoji 拆成半字节 chunk，在中间穿插写入 `stderr` 多字节 chunk 与 `\x00`：双独立 `TextDecoder` 解码零乱码、无 `\uFFFD`，且 `\x00` 被剥离。同一条带 ANSI 颜色的报错分别以完整序列、跨两块序列输入，中间插入另一管道的文字。两次模型正文应保留相同可见文字且无颜色码残片，日志中对应字节仍在；复跑现有 `read` 保留 ESC 的用例 | Stage 3 |
| T11 | 前台转后台不污染 `truncated` | integration | 前台输出 15,000 字符后超时自动转后台：后台快照 `truncated` 按 32 KiB `job.tail` 判断为 `false`，不误报截断 | Stage 3 |
| T12 | 内置工具元数据和旧记录 | unit / contract | 同一旧记录分别进入聊天和摘要。模型能用精确的 `mtimeMs` 覆盖文件、用真实 `nextCursor` 翻页、用后台编号查任务。普通前台 Bash 没有生命周期统计；异常状态、信号、日志提示和必要的独有字段在新旧结果中都只出现一次。任务列表不重复，空投影省略标签。 | Stage 4 |

---

## 4.3 集成边界

- `packages/ohbaby-llm`（`streaming.ts`、`anthropic.ts`、`openai-responses*.ts`、`openai-compatible.ts`、`native-state.ts`、`tool-name.ts`）↔ `packages/ohbaby-agent`（`lifecycle.ts`、`store.ts`、`tool-scheduler`）的 `ParsedToolCall`、`modelState` 与工具名回放契约。
- `shell-jobs/registry.ts` 前台双上限交错缓冲 ↔ `CappedOutputFile`（10 MiB）与后台 32 KiB `job.tail` 的状态隔离。
- 对照内置工具输出、落库 `ToolPart`、聊天和摘要实际得到的内容；文件正文的精确匹配仍然有效。

---

## 4.4 回归清单

- `finishReason === "length"` 与 `"content_filter"` 依然跳过工具执行与 `parseToolCalls`（不被本轮破坏，留待 `agent-loop-hardening` 独立演进）。
- `CappedOutputFile` 10 MiB 留头落盘测试（`shell-jobs/output-file.unit.test.ts`）与后台 `ShellJobReader.log` 增量读取全绿。
- UI 工具卡片和历史恢复继续从 SQLite 读取耗时、状态、`mcpSelection.loaded` 与 `diff`。
- `anthropic-native.integration.test.ts:475-489`、`openai-responses.unit.test.ts:1154`、`completion.unit.test.ts:164-182` 迁移至软容错预期后全绿；`anthropic-native.integration.test.ts:576-592` 合法冲突校验原样全绿。
- 复用投影、摘要、数据库恢复和工具测试。包括空文件时间戳、含小数的毫秒值、没有可用时间戳的返回和原有写入回执。

---

## 4.5 验收标准（发布门）

| 项 | 标准 | 如何验证 |
|---|---|---|
| `ohbaby-llm` 解析、回放与原生状态测试 | 覆盖 T3、T4、T6 全绿 | `pnpm vitest run packages/ohbaby-llm` |
| 截断、Bash/Task/读写工具、调度器、生命周期与上下文测试 | 覆盖 T1、T2、T5–T12 全绿 | `pnpm vitest run packages/ohbaby-agent/src/utils packages/ohbaby-agent/src/shell-jobs packages/ohbaby-agent/src/tools packages/ohbaby-agent/src/core/tool-scheduler packages/ohbaby-agent/src/core/lifecycle packages/ohbaby-agent/src/core/context packages/ohbaby-agent/src/core/message` |
| 空名失败调用的展示与 SDK 进度 | 复用 T6 参数，不新增测试套件 | 运行已有 `tool-card.unit.test.tsx`、`tool-part.unit.test.ts`、`services/session-export/html/render.unit.test.ts` 和调用 SDK 的 `adapters/ui-state/execution-projection.unit.test.ts` |
| 全仓发布门禁 | 格式化、lint、类型检查、全量测试、构建全绿 | `pnpm run preflight` |

---

## 4.6 对抗性审查要点

1. **攻击面：空工具名或非法工具名落盘后，历史消息切换到任意 Provider 回放崩溃或 400**
   - **防御**：`sanitizeReplayToolName` 在三 Provider 出站边界同时覆盖 `nativeOutput.items` 克隆副本和 fallback `toolCalls`，确保出站名恒满足 `^[a-zA-Z0-9_-]{1,64}$`；且 `tool_result` 仅按 `call_id` 配对不带 `name`。
   - **残余风险**：模型在下一轮看到的 `tool_use.name` 为清洗后的名字，但紧跟的 `tool_result` 报错正文仍包含原始错误原因，可作为修正依据。复用真实模型多轮验收，确认对应端点接收带原生推理块的下一轮请求。记录实际端点及回包；本地构造的签名只用于比对投影，未取得真实签名或加密块的情况单独标明。
2. **攻击面：超长 1 MiB 畸形参数 JSON 被塞进 `ValidationError` 正文撑爆上下文**
   - **防御**：`rawArgumentsExcerpt` 在 `packages/ohbaby-llm` 的 `parseToolCalls` 入口即用包内 `sanitize-unicode.ts` 的 `sliceHeadSafe(raw, 1024)` 截断。
   - **残余风险**：无。
3. **攻击面：Bash 输出单行 100 KiB 无换行符压缩堆栈或 50,000 纯中文字符突破 64 KiB**
   - **防御**：退出状态、日志路径和省略标记先占用预算，再裁切头尾。换行对齐限于各自外缘 20% 窗口，最后按模型收到的整段正文验证双上限。
   - **残余风险**：无。
4. **攻击面：前台 `bash` 进程输出 200 MiB 日志导致内存 OOM**
   - **防御**：头缓冲写满约 30% 后停止追加，尾环缓冲固定保持最近约 70% 滑动窗口，内存恒定 O(1)；同时 `maxOutputBytes`（1 GiB）强杀与 `CappedOutputFile`（10 MiB）落盘照常生效。
   - **残余风险**：无。
