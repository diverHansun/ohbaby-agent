# improve-3 讨论记录：MCP 输出、工具结果大小和工具列表

> 2026-12-01 启动讨论，2026-12-02 补充盲区核查定稿。前置轮次为 [improve-1](../improve-1/00-discussion.md)、[improve-2](../improve-2/00-discussion.md)。正式分析与实施契约见同目录 `01`–`04`。

---

## 1. 背景与动机

前两轮处理协议边界、参数和工具名容错、Bash 输出与文本截断。本轮接着处理四类问题。

1. **MCP 媒体与结构化输出裸奔**：
   - `tool-adapter.ts` 把 MCP 返回的 `image`/`audio` 拼成 `![Image](data:...;base64,...)` 硬灌成纯文本，既不是真正传图给视觉模型（`ohbaby-llm` 与模型配置目前完全没有多模态能力元数据），又会一次性把数 MiB 乱码写进 SQLite 和上下文；`mcp_prompt` 直接 `JSON.stringify(result.messages, null, 2)` 同样裸倒 base64；`tool-adapter.ts` 还静默丢弃了 `resource.blob` 与 `resource_link` 元字段。
   - `structuredContent` 目前无上限滞留 SQLite `ToolPart.state.metadata`，模型回放通过共享 `<tool_metadata>` 投影读取这个字段；`McpToolExecutionError` 把整段未截断输出塞进 `error.message`。
2. **缺少统一出口兜底安全网，且 `skill` 存在读盘/递归 OOM 盲区**：除 `mcp_*` 外，`mcp_resource`、`mcp_prompt`、`skill_resource`、`skill` 以及 `agent` 的 `list`/`stop`/`close` 均无输出上限；`skill/loader.ts` 的 `listHelperFiles` 没有深度/条数上限且不跳过 `node_modules`，`readResource` 读盘前不校验文件大小，可能在到达调度器安全网之前直接把进程 OOM。
3. **MCP 命名和工具参数声明。** 旧本地名可长达 256 字符。真实 MCP 工具发现经 SDK 的 `listTools()` 校验：裸 `{}` 会在发现阶段被拒绝，`{type:"object"}` 可通过，带 `type:"object"` 的 `oneOf` 也可通过。直调 `ohbaby-llm` 是另一条入口。
4. **工具列表与 Schema 存在 4 处隐性缓存抖动**：`McpManager.initialize()` 并发连接竞态；并行 `select_tools` 存在竞态与重启乱序；MCP `inputSchema` 键序未规范化；catalog 排序混用了 `.sort()` 与依赖系统 locale 的 `localeCompare()`。

本期聊天、摘要与导出的 MCP 结果均使用文本。用户确认当前没有需迁移的内联图片或音频历史。`tool-results/` 的外部目录读取审批另行讨论。

---

## 2. 已确认：目标与范围

| 决策项 | 结论 |
|---|---|
| 三个 MCP 入口 | `callTool`、`readResource`、`getPrompt` 先按块类型或 MIME 分流。跳过 `image`、`audio` 块和可从 MIME 识别为图片或音频的 `blob`。应用不解码、写盘或计算这些原件的哈希，也不为它们创建附件描述符或扣减解码额度。同次返回的文字和独有的 `structuredContent` 照常处理。在每个图音块原位置给出简短的不可查看或播放提示，提示不含文件路径。 |
| 其余资源的解码预算 | 普通文本直接进入文本输出。需要解码的文本和其他二进制 `blob` 共用单块 10 MiB、每次返回 32 MiB 的额度，在解码前按预期原始字节数检查。文本 `blob` 解为 UTF-8，PDF 等二进制资源落盘并给出路径。超限块原位置提示，后续能放下的继续处理。一个 `getPrompt` 返回的所有消息共享额度，保留角色和顺序。 |
| MCP `structuredContent` 的保存与回放 | 新结果保留 `0`、`false`、`""`、`null`。逐块先比较去掉首尾空白后的完整文本和结构化值的 JSON 序列化文本。两边均不超过 512 KiB（UTF-8）才进一步比较 JSON 结构。忽略对象键序和排版，保留数组顺序、字符串内部空白。数字解析可能损失精度或比较失败时保留两份。任一边超过阈值时仅精确匹配，随后沿用 64 KiB 预览与落盘规则。确认重复的值只输出一次，独有值加入正文，大对象不再复制到 SQLite 元数据。旧结果若只在 `metadata.structuredContent` 中存有该值，普通回放和摘要通过现有共享投影读出；正文已有等价值时不再追加。 |
| 调度器 64 KiB 统一兜底安全网 + `skill` 防 OOM | ① 在 `scheduler.ts` `runTool` 的 **`success` 与 `error` 双分支**建立极薄兜底：核验成功与失败的完整模型结果，正文、投影元数据的 JSON 转义、标签、预览标记与路径提示共用 **64 KiB UTF-8**。超限时复用已有 `outputFile`，没有可用文件时尝试溢写，正文头尾预览至多 32 KiB；`error` 分支合并 `outputFile` 保留原有 `error.metadata`（如 MCP 来源）、复检 `isStopped` 并剥离/封顶 `error.details`；② 在 `skill/loader.ts` 给 `listHelperFiles` 加跳过 `node_modules`/`.venv`/`dist`/`__pycache__`/`.git` 与深度 6 层 / 200 条上限，给 `readResource`/`readUtf8File` 加 2 MiB 读盘前上限与二进制/NUL 拦截 |
| MCP 64 字符名、根 Schema 规范化与确定性排序 | ① MCP 本地名上限收紧为 **64 字符**（超长时取旧完整编码名前 51 个字符，加下划线和该完整旧名的 SHA-256 前 12 位十六进制字符；注册、恢复和回放一致，≤ 64 字符保持向后兼容）；② MCP 只稳定对象键序，数组顺序和参数约束原样保留。直调 `ohbaby-llm` 传入裸 `{}` 时补为 `{type:"object"}`。只有具体端点确实要求时才补 `properties:{}` 或在该适配器做最小兼容。③ 在发现层稳定排列 `McpManager.getAllTools()` 的结果，实际请求菜单保持首次加载顺序；④ `select_tools` 改用调度器原生 per-scope `write` 锁按批序串行执行加载；⑤ catalog 与 BM25 统一码点比较器 |
| 关键改动清单 | **不写**（按用户确认省略 `02` §2.9） |
| 模块级改进文档 | 关联并对齐 `docs/mcp/v2/improve-1/`、`docs/core/tool-scheduler/improve-3/`、`docs/core/context/improve-8/`、`docs/services/providers/improve-1/`；`docs/tools/dfd-interface.md#L484` 轻度同步项记录在 `02` |

---

### 实施审查后确认的三项调整

- **MCP 旧长名**由 Agent 的 MCP 层统一识别。注册、旧会话回放、恢复已加载工具和按旧名选择都用同一个短名。原生工具块只在出站副本中改名，历史记录里的名称和调用 ID 原样保存。
- **公开转换接口** `transformMcpResult(result, context)` 继续同步返回。实际执行工具、读取资源和获取提示时，由原来的异步入口负责保存可留档的二进制资源。
- **已返回的工具结果**在保存大结果期间取消时，调用仍记录为已取消。下一轮可以看到工具已返回的说明、已有的有界结果和可用日志路径。模型据此判断是否还需要再次调用。

---

## 3. 已确认：边界（不做的事）

| 项 | 处理去向 |
|---|---|
| 图片、音频原件和多模态接入 | 图片和音频原件的保存、压缩、展示、播放，以及模型侧多模态协议和跨轮媒体预算，留待后续议题。 |
| 对本会话 `sessions/<ownerId>/tool-results/` 豁免 `external_directory_read` 审批 | 归入后续独立审批优化议题（用户可能在本批次之前或之后单独完成），不纳入本批次 |
| `edit` / `write` 在 SQLite 与 UI IPC 中重复存两份 `diff`（`output` + `metadata.diff`） | 归入后续「存储与 UI 契约瘦身专项」（已登记，不纳入本批次） |
| 引入独立的 `media/` 目录、SQLite blob 表、内容寻址附件库，或在 `core/message/types.ts` / `ohbaby-sdk` 新增顶级 `FilePart` | 明确不做（YAGNI；复用现有 `tool-results/` 与 `ToolPart.state.metadata`） |
| Anthropic `tool_addition` / `DeferredToolPlaceholder` 动态协议扩展 | 明确不做（继续沿用 `select_tools` + 历史加载序） |
| 事后历史剪枝 / Microcompact / 单轮批次总输出配额 | 明确不做 |

---

## 4. 已确认：与关联议题的关系

- 依赖 [improve-2](../improve-2/00-discussion.md) Stage 1 提供的双上限代理对安全头尾截断与 `sanitizeToolText()` 纯函数。旧 MCP 记录的独有结构化值由本轮在现有共享投影中读取。
- 承接 [2026-11-30-mcp-sdk-v2-and-core-decoupling](../../2026-11-30-mcp-sdk-v2-and-core-decoupling/README.md)（严格保留 `structuredContent !== undefined` 的假值，且不改动 `src/mcp/core/` 零业务依赖边界）。
- 承接 [2026-11-09-mcp-loaded-tools-from-history](../../2026-11-09-mcp-loaded-tools-from-history/README.md)（保留历史首次加载序，修复并行 `select_tools` 导致的竞态与重启乱序缺口）。
- 显式修订 `docs/tools/dfd-interface.md#L484` 中将输出截断完全排斥在 `ToolScheduler` 之外的旧分工（并同步更新 `docs/core/tool-scheduler/goals-duty.md#L163-L165` 与 `dfd-interface.md#L452-L462` 补充 64 KiB 兜底职责），同步修订 `docs/core/context/improve-2/tool-metadata-whitelist.md` 中旧 MCP 结构化结果的读取与完整工具结果的预算说明。

---

## 5. 参考项目

本轮比较了参考项目如何处理资源、限制模型请求大小，以及如何组织工具列表。各项目的限制作用在不同阶段，具体见[参考项目](./03-reference-projects.md)。
