# 讨论记录与已确认要点（improve-2：工具参数与空/非法工具名容错、Bash 双上限头尾截断与工具元数据精简）

> 2026-12-01 启动讨论，2026-12-02 补充盲区核查定稿。前置轮次为 [improve-1](../improve-1/00-discussion.md)。正式分析与实施契约见同目录 `01`–`04`。

---

## 1. 背景与动机

本轮处理工具调用容错、Bash 输出、模型可见的元数据和文本截断。

1. **畸形工具参数 JSON 与空/非法工具名直接中断主循环或在下一轮毒死会话**：模型偶尔在长代码字符串里漏转义引号、吐出非对象 JSON，或者吐出空工具名（`""`/`"   "`）、非法字符名（如 `"functions.read"`）、超 64 字符幻觉名。目前要么在流式解析/原子落盘阶段直接终止整次运行，要么在下一轮回放时因违反 Anthropic / OpenAI 工具名约束（`^[a-zA-Z0-9_-]{1,64}$`）触发持久性 400。
2. **前台 `bash` 留头去尾、切掉末尾报错且存在多处编码/容量隐患**：当前前台 `bash` 只留前 32,000 字符且把 `stdout` 拼在 `stderr` 前面，既切掉末尾报错又在 `stdout` 打满时挤掉 `stderr`；单块解码会造成跨 chunk UTF-8 乱码；纯中文 32,000 字符膨胀到 93.75 KiB 还会与 `improve-3` 64 KiB 安全网口径打架；且输出缺少 `\x00` 与危险控制字符清洗。
3. 工具结果里有些信息值得单独保留。例如覆盖文件需要精确的 `mtimeMs`。另一些信息反复出现，例如普通前台命令的计时字段，以及 `task(list)` 已在正文列出的任务。
4. **源头截断可能切碎 UTF-16 代理对**：`utils/truncate.ts`、`utils/format.ts`、`tools/bash.ts:442` 等 10 处直接使用 `string.slice()`（含 `truncateIfTooLong` 的 `readonly string[]` 数组重载），一旦切碎 emoji 后再经过 `JSON.stringify` 会变成 6 字符文本 `\ud8xx`，绕过发送层的 UTF-16 清洗。

---

## 2. 已确认：目标与范围

| 决策项 | 结论 |
|---|---|
| 畸形工具参数 JSON 策略 | 2026-12-02 确认：能确定归属的调用，等正常收流后判断参数。空或纯空白的参数文本沿用 `{}` 约定，带 BOM 的合法对象正常解析。畸形 JSON 或非对象根值只让该调用报错，保留 `parseError` 和最多 1,024 字符的原文摘录。该项跳过资源规划、审批和执行，同批合法调用正常完成。调用与结果配对落库，下一轮模型收到错误原因并自行纠正。 |
| 空工具名与非法/超长工具名策略 | ① **第 N 轮**：非字符串 `name` 仍报协议错误。Anthropic 和 Responses 缺少必需的原生 ID 也报协议错误；Chat Compatible 对归属唯一的调用沿用 improve-1 的补 ID 规则；只要 `typeof name === "string"` 且有合法 `call_id`（含 `""`、`"   "`、非法字符、> 64 字符），放宽 `anthropic.ts:532`、`openai-responses-stream.ts:127`、`store.ts:599` 的非空硬抛，落盘后交调度器走既有软错误（空/空白走 `ValidationError`，其余走 `ToolNotFoundError`），下一轮带 `isError: true` 让模型自纠；② **第 N+1 轮**：在 `ohbaby-llm` 三 Provider 出站层（`validateNativeProjection` 校验之后）对不在 `declaredToolNames` 内的工具名统一跑 `sanitizeReplayToolName()`（空/空白 → `"_invalid_tool_name"`，非法字符替 `_` 并截断至 64 字符），同时作用于 `nativeOutput.items` 克隆副本与 fallback `toolCalls`。SQLite、生命周期事件保留原名；Web、TUI 和 HTML 对空串与纯空白名显示同一个可读标题，按调用 ID 展示各自的错误。SDK 将这类已显示的失败调用计作可见进展 |
| 前台 `bash` 截断与解码 | 2026-12-02 确认：按模型最终收到的正文计量，同时满足 32,000 个 UTF-16 单元和 64 KiB UTF-8 字节。stdout、stderr 分别解码，按到达顺序合流。短输出连同必要状态行能放下时完整返回；需截断时先为实际退出状态、省略标记、日志路径提示及分隔符留足空间，剩余额度约 30% 给开头、70% 给末尾。日志超过 10 MiB 时注明文件仅保存了开头部分。 |
| `bash` 非 0 退出码语义 | 保持 `ToolPart.state.status = "completed"`，**不给 Anthropic 设 `is_error: true`**（与 `improve-1` 一致） |
| 模型可见的 `<tool_metadata>` | 2026-12-02 确认保留聊天与摘要共用的投影。`read`、`write`、`edit` 有真实 `mtimeMs` 时保留原值；`task(list)` 有下一页时保留真实 `nextCursor`。普通前台 Bash 省去内部统计，异常结束、显式后台编号、截断日志路径随正文返回。正文已给出的事实只出现一次。重开旧会话时可从原有 metadata 补回缺失事实；SQLite 无需迁移。 |
| 源头代理对安全与控制字符清洗 | 切片保护代理对并计入字符和字节上限；指定的工具出口清理 NUL、危险控制字符及 `\uFFF9–\uFFFB`。2026-12-02 确认：Bash 给模型的正文先移除完整 ANSI 序列，再截断。stdout、stderr 各自处理跨块序列，现有 10 MiB 日志按原始字节写入，`read` 保留文件原文。 |
| 关键改动清单 | **不写**（按用户确认省略 `02` §2.9） |
| 模块级改进文档 | 关联并对齐 `docs/services/providers/improve-1/`、`docs/core/llm-client/improve-4/`、`docs/core/lifecycle/improve-5/`、`docs/core/context/improve-8/`、`docs/core/tool-scheduler/improve-3/`；`docs/tools/` 轻度受影响，在 `02` 中标注同步项 |

---

## 3. 已确认：边界（不做的事）

| 项 | 处理去向 |
|---|---|
| `finishReason === "length"` 导致的输出截断工具调用重发 | 归属 `2026-12-01-agent-loop-hardening` `improve-2`，本轮只保证 `ParsedToolCall` 形态正交兼容 |
| MCP 图音跳过与其他资源处理、MCP `structuredContent` 去重和限长、调度器 64 KiB 安全网、MCP 64 字符名与工具排序 | 归入 [improve-3](../improve-3/00-discussion.md) |
| 服务端自动跟踪文件新鲜度 | 后续单独讨论。本期继续通过 `mtimeMs` 给 `write.expected_mtime_ms` 提供实值。 |
| `edit` / `write` 在 SQLite 与 UI IPC 中重复存两份 `diff`（`output` + `metadata.diff`） | 归入后续「存储与 UI 契约瘦身专项」（已登记，不纳入本批次） |
| `web_search` / `web_fetch` 向 Tavily 透传 `AbortSignal` | 归入后续取消/超时专项 |
| 修改 `CappedOutputFile` 10 MiB 留头落盘行为或 `ShellJobReader.log` 增量读取协议 | 不做（仅改诚实提示文案） |
| 改动后台 `bash` 32 KiB 尾部缓冲上限与 `task(output)` 持久化快照协议 | 不做 |
| 事后剪枝 / 动态 Mask / 批次输出配额 | 明确不做 |

---

## 4. 已确认：与关联议题的关系

- 依赖 [improve-1](../improve-1/00-discussion.md) 先打通 `ModelMessage.isError`、空工具结果兜底、Anthropic `parseToolInputForReplay` 兜底与发送层 `sanitizeSurrogates()`。
- 显式修订 [2026-11-18-llm-step-retry](../../2026-11-18-llm-step-retry/README.md) D2 中「工具参数解析失败一律终结整次运行」的旧边界（正常流结束时的单条畸形参数与空/非法工具名降级为可自纠工具错误；`finishReason === "tool_calls"` 且解析出 0 条调用仍保留 `tool_parse_failure`）。
- 沿用 `docs/core/context/improve-2/tool-metadata-whitelist.md` 的共享投影，在该处调整模型需要的字段。
- 与 `2026-12-01-agent-loop-hardening` `improve-2` 保持接口正交。

---

## 5. 参考项目

本轮重点对照 `opencode`、`pi`、`kimi-code`、`ZCode`、`dsh` 在畸形参数与空/非法工具名容错、Bash 截断、NUL/控制字符清洗、以及模型可见的补充信息 上的做法，详见 [03-reference-projects.md](./03-reference-projects.md)。
