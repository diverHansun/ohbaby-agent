# 3. 优秀项目借鉴（improve-2：工具参数与空/非法工具名容错、Bash 双上限头尾截断与工具元数据精简）

---

## 3.1 借鉴来源

| 项目 | 本地路径 | 调研范围 |
|---|---|---|
| `opencode` | `/Users/hansun025/Projects/code-cli/opencode` | `packages/ai/src/protocols/{shared,utils/tool-stream}.ts`、`packages/core/src/session/runner/{publish-llm-event,to-llm-message}.ts`、`packages/core/src/shell/result.ts`、`packages/core/src/tool/plugin/shell.ts` |
| `deepseek-harness`（`dsh`） | `/Users/hansun025/Projects/code-cli/deepseek-harness` | `packages/core/tools/src/{batch,schema,contracts}.ts`、`packages/util/output-retention/src/index.ts`、`packages/shell/tool-bash/src/render.ts`、`packages/fs/fs-observation-policy/src/index.ts` |
| `kimi-code` | `/Users/hansun025/Projects/code-cli/kimi-code` | `packages/core/src/tool/{args,tool-executor}.ts`、`packages/agent-core-v2/src/agent/toolResultTruncation/toolResultTruncationService.ts`、`packages/agent-core-v2/src/agent/contextMemory/toolResultRender.ts` |
| `ZCode` | `/Users/hansun025/Projects/code-cli/ZCode` | `apps/zcode-cli/packages/adapters/src/model/{tool-input-normalization,tool-call-validation,transform}.ts`、`docs/model-tool-call-validation.md`、`apps/zcode-cli/packages/core/src/tool/result-persistence-format.ts`、`apps/zcode-cli/packages/core/src/tool/handlers/bash-model-content.ts` |
| `pi` | `/Users/hansun025/Projects/code-cli/pi` | `packages/ai/src/utils/{json-parse,validation}.ts`、`packages/coding-agent/src/core/tools/{truncate,bash,output-accumulator,render-utils}.ts`、`packages/chord/src/output.ts` |

---

## 3.2 可借鉴点

| 项目 | 做法 | 为何相关 | `ohbaby-agent` 取舍 |
|---|---|---|---|
| `opencode` / `kimi-code` / `ZCode` | **严格解析不静默修补 + 剥离 BOM**：`opencode` 仅允许 `"" -> "{}"`，解析失败落为失败工具结果并附原始输入摘录；`ZCode` 剥离前导 `\uFEFF` BOM 并把空工具名（有 `call_id`）列为同级软错误、非字符串或无 `call_id` 仍硬失败 | 解决 `ohbaby` 畸形 JSON 与空工具名直接中断主循环的脆性，同时杜绝猜测性修补导致误编辑 | **Adopt**：剥离前导 BOM + 严格 `JSON.parse` + plain object 校验 + 1,024 字符原始摘录；有 `call_id` 的空/非法字符串工具名走软错误 |
| `opencode` | **出站协议层清洗未声明工具名（`flattenToolName`）**：`packages/ai/src/protocols/shared.ts:376-409` 在数据库原样存真工具名，仅在 wire 转换层把不在 `declaredTools` 中的名字清洗为合法标识符 | 直接解决 `ohbaby` 把空/空白/非法字符/> 64 字符工具名转软错误后，第 N+1 轮回放炸 Anthropic / OpenAI 400 且不破坏 `validateNativeProjection` 的难题 | **Adopt + Adapt**：吸收 `flattenToolName` 并补齐 64 字符截断与 `"_invalid_tool_name"` 空串兜底，在三 Provider `validateNativeProjection` 之后同时覆盖 native 与 fallback 路径 |
| `pi` | `validateToolArguments` 先检查 `toolCall.argumentsError` 再做 schema 校验，防止降级成 `{}` 后触发无必填参数工具执行 | 直接堵住 `ohbaby` 畸形 JSON 降级为 `{}` 时的零必填参数误执行隐患 | **Adopt**：在 `ToolCallRequest` 显式携带 `parseError` 并在 `scheduler.ts` `prepareCall` 最前置经 `makeImmediateErrorResult` 短路 |
| `dsh` / `ZCode` / `kimi-code` / `pi` | 参考项目在截断时处理字符边界。Pi 的 Bash 执行器用 `splitIncompleteAnsiSuffix` 暂存跨块的半截转义序列，再用 `stripAnsi` 清理正文（`packages/coding-agent/src/core/bash-executor.ts:75–105`） | 逐块删除 ESC 会留下颜色码残片 | Bash 的 stdout、stderr 各自处理跨块序列，清洗后的正文再计量和截断 |
| `ZCode` / `dsh` / `opencode` / `pi` | **Bash 保留尾部错误 + 单一交错流**：`opencode`/`dsh`/`pi` 均合并或保留尾部；`ZCode` 在 Bash 失败时用头+尾中间省略同时保留开头上下文和末尾堆栈，并设换行对齐退化比例 | 解决 `ohbaby` 前台 `bash` 留头去尾、`stdout` 挤掉 `stderr` 与 100 KiB 单行退化顽疾 | **Adapt**：采用**单一时间交错流 + 30% Head / 70% Tail + `min(32,000 chars, 64 KiB bytes)` 双上限** + 双独立 `TextDecoder` + 外缘 20% 换行对齐 |
| `kimi-code` | `packages/agent-core-v2/src/agent/mcp/output.ts` 在独有结构化值或筛选后的 `_meta` 需要补充时生成 `<mcp-result-extras>` | 有些结果只有结构化形式，正文外的短补充有实际用途 | 保留 ohbaby 现有共享投影，按工具去掉重复字段 |

---

## 3.3 明确不借鉴

- **`pi` 的 `repairJson` 自动修补坏 JSON**：一旦修补偏差（尤其是 `edit` 字符串或 `bash` 脚本），会在用户无感知情况下执行错误改动；宁可多花 1 轮让模型自己改对。
- **`ZCode` 落库层改写 `"empty_tool_name"` + `metadata.providerToolName`**：在 `ohbaby-agent` 中会与 `validateNativeProjection` 强等值校验冲突，且防不住非法字符和 > 64 字符幻觉工具名；不如 `opencode` 出站层清洗简洁彻底。
- **把 Bash 的清洗推广到文件内容**：ohbaby 的 `read` 有保留 ESC 的原文契约。Bash 的磁盘日志同样保留原始字节，便于对照模型看到的纯文本。
- `dsh` 自身追踪文件观测状态。ohbaby 已通过 `mtimeMs` 支持覆盖写入，本期沿用这个契约。
- **`ZCode` 对 Bash `grep`/`diff`/`test` exit code 1 的命令白名单豁免**：`ohbaby` 本来就不把正常结束的非 0 退出码标成 `is_error: true`，无需维护易碎白名单。

---

## 3.4 对 02 方案的影响

- `02` Stage 1 的双上限代理对安全切片与 `sanitizeToolText()` 综合了 4 家代理对保护与 `pi` 的 `\x00`/`\uFFF9-\uFFFB` 防护。
- `02` Stage 2 的「禁 `repairJson` + `parseError` 前置短路 + 空/非法工具名出站 `sanitizeReplayToolName`」综合了 `opencode`、`pi` 与 `ZCode` 的各自长处并完美贴合 `ohbaby` 的 `validateNativeProjection`。
- `02` Stage 3 的前台 `bash` 双上限 30/70 交错流吸收了 `ZCode` 中间省略与换行对齐退化阈值思路，以及 `opencode`/`pi` 的时间交错流。
- Stage 4 沿用 ohbaby 的共享投影；Kimi 的 MCP 输出提供了保留独有补充信息的实例。
