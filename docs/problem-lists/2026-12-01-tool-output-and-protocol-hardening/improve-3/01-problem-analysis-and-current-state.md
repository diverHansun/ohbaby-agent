# 1. 问题基线与当前实施状态（improve-3）

> 时间口径：分析基于仓库 `main @ 370e5160`（2026-12-01），假定 `improve-1` 与 `improve-2` 已先落地。本文只描述当前代码现状与缺陷，不混入目标态设计。

---

## 1.1 问题陈述

1. **MCP 媒体输出把原始 base64 当纯文本灌进上下文与 SQLite**：`tool-adapter.ts:65-68` 把 `image`/`audio` 拼成 `![Image](data:...;base64,...)` 和 `[Audio: ...]` 文本，而 `ohbaby-llm` 与模型配置目前完全没有视觉能力元数据与 `role: "tool"` 图片支持，导致一张 Playwright 截图就能往模型和数据库里灌进数百万无意义字符；`mcp_prompt` 也用 `JSON.stringify(result.messages, null, 2)` 裸倒媒体数据；同时 `resource.blob` 与 `resource_link` 元信息被静默丢弃。
2. **两条大体积绕过口子直接击穿输出上限**：`tool-metadata-projection.ts:114-122` 把 `metadata.structuredContent` 原样塞进 `<tool_metadata>`（直接违背既有 `tool-metadata-whitelist.md#L60` 规定）；`McpToolExecutionError` 把整段未截断 `output` 塞进 `error.message`、未截断 `structuredContent` 塞进 `error.metadata`。
3. **非内置工具缺少统一兜底上限，且 `skill` 存在目录遍历与大文件读盘 OOM 隐患**：全量盘点发现，除 `mcp_*` 外，`mcp_resource`、`mcp_prompt`、`skill_resource`、`skill`、`agent`（`list`/`stop`/`close` 内嵌未裁切 `unprocessedMessages[].text`）及扩展工具均无输出大小上限，调度器 `runTool` 不做兜底；更进一步，`skill/loader.ts:243-272` 的 `listHelperFiles` 无深度/条数上限且不跳过 `node_modules`/`.venv`，`readResource`（`L654`）与 `readUtf8File`（`L176`）在 `readFile()` 前无大小上限和二进制拦截，可能在到达调度器安全网之前就 OOM。
4. MCP 当前允许最多 256 字符的本地名。工具发现顺序、并行加载和 Schema 键序都可能随重连变化。真实 MCP 工具发现经 SDK 的 `listTools()` 校验：裸 `{}` 会在发现阶段被拒绝，`{type:"object"}` 可通过，带 `type:"object"` 的 `oneOf` 也可通过。直调 `ohbaby-llm` 是另一条入口。

---

## 1.2 已确认的产品/技术分界

依据 [00-discussion.md](./00-discussion.md)：

- **本轮负责**：三个 MCP 入口按类型跳过图像和音频原件、读取文本资源并保存 PDF 等二进制资源、`structuredContent` 去重并入正文、保留共享投影与旧结果兼容、`ToolScheduler.runTool` 64 KiB 双分支兜底安全网 + `skill/loader.ts` 防 OOM、MCP 64 字符名封顶 + 工具参数 Schema 兼容 + 工具列表确定性排序。
- **不在本轮**：视觉模型 `inputModalities` 配置、多模态 `role: "tool"` 编码与图片压缩引擎；`tool-results/` 豁免 `external_directory_read` 审批（另开审批优化）；`edit`/`write` SQLite 与 UI IPC 双份 `diff` 瘦身（另开专项）；独立 `media/` 或顶级 `FilePart`；动态 `tool_addition` 协议扩展。

---

## 1.3 `mcp` 与 `services/session-storage` 现状

### 1.3.1 goals-duty & architecture

- **文档说**：
  - `docs/mcp/v2/goals-duty.md#L44` 与 `dfd-interface.md#L87` 要求 `transformMcpResult()` 将 MCP 结果投影为标准工具结果；`v2/data-model.md#L142-L151` 要求保留任意 JSON `structuredContent`（含 `0`/`false`/`""`/`null`）。
  - `docs/mcp/v2/architecture.md#L110` 与 `dfd-interface.md#L81` 规定「已加载工具按首次加载顺序追加在 `tools[]` 尾部（固定占位描述 + 原始 `inputSchema`）」。
  - `docs/services/session-storage/backend-implementation.md` 定义 `sessions/<ownerId>/tool-results/` 为会话级工具输出存储目录（权限 `0o700`，随会话删除自动清理，受 `trustedRoots` 管理）。
- **代码做**：
  - `packages/ohbaby-agent/src/mcp/integration/tool-adapter.ts:61-106`：
    - `image` → `` `![Image](data:${block.mimeType};base64,${block.data})` ``，无大小上限。
    - `audio` → `` `[Audio: data:${block.mimeType};base64,${block.data}]` ``，无大小上限。
    - `resource`（`L69-L75`）：只拼 `uri` 和 `text`，**静默丢弃 `block.resource.blob` 与 `mimeType`**。
    - `resource_link`（`L76-L77`）：只拼 `[Resource: ${block.uri}]`，**静默丢弃 `name`、`description`、`mimeType`**。
    - `structuredContent`（`L98-L100`）：原样放入 `metadata.structuredContent`，未写进 `output`。
    - `isError === true`（`L145-L152`）：抛 `McpToolExecutionError`，把完整未截断 `output` 塞进 `error.message`、完整 `metadata`（含 `structuredContent`）挂到 `error.metadata`。
  - `packages/ohbaby-agent/src/mcp/integration/resource-prompt-tools.ts:47-135`：
    - `mcp_resource` 对二进制 `blob` 返回占位文本（不落盘、也未截断大文本资源）。
    - `mcp_prompt` 直接返回 `JSON.stringify(result.messages, null, 2)`，会把内嵌图片/音频/blob base64 全部裸倒进文本。
  - `packages/ohbaby-agent/src/services/session-storage.ts:57-75` & `utils/capped-output-file.ts:108-137`：
    - 现有 `writeToolOutput()` 使用 `CappedOutputFile`（10 MiB 截断并追加 UTF-8 文本标记 `... [output truncated: ...]`），**不能直接用来写PDF 等二进制资源**，因为追加文字会改变原始字节。
    - `session-storage.ts:75` 已有常量 `SESSION_IMAGE_FILE_MAX_BYTES = 10 * 1024 * 1024`，但 `readSessionFile` 仅限 `scratch/`。

### 1.3.2 模型多模态能力现状（为何本期不做视觉透传）

- `packages/ohbaby-llm/src/config/types.ts:83-107`（`ModelJsonModelProfile`）与 `providers/reasoning.ts` 均无 `inputModalities` / `vision` 字段。
- `packages/ohbaby-llm/src/providers/types.ts:157-161` 的 `role: "tool"` 仅允许 `string | readonly ModelTextPart[]`；`anthropic.ts:71-131` 与 `openai-responses.ts:70-87,130-137` 均不支持在 `tool` 消息中发送图片（甚至 `user` 图片也未支持）。
- `packages/ohbaby-agent/src/core/context/token-estimation.ts:63-76` 直接对 `ModelMessage` 做 `JSON.stringify` 按字符估算 token，直接塞 base64 图片会触发严重的误判压缩。

### 1.3.3 现有 MCP 命名、Schema 兼容与工具排序现状

1. **MCP 本地名放行 256 字符导致 400 变砖**：`tool-adapter.ts:29-35` 生成 `mcp_s<len>_<server>_t<len>_<tool>`，`dynamic-tool-menu.ts:24` 定义 `MAX_MCP_TOOL_NAME_CHARS = 256`；而 Anthropic / OpenAI Chat / OpenAI Responses 均硬性限制工具名 `<= 64` 字符，且已加载名持久存在会话历史中（`dynamic-tool-menu.ts:233-260`）。
2. **Schema 经过两个入口。** 真实 MCP 工具发现经 SDK 的 `listTools()` 校验：裸 `{}` 会在发现阶段被拒绝，`{type:"object"}` 可通过，带 `type:"object"` 的 `oneOf` 也可通过。直调 `ohbaby-llm` 是另一条入口。 当前 Anthropic 适配器检查根 `type`；Chat 透传参数，Responses 透传并注明 `strict: false`。
3. **`McpManager.initialize()` 并发连接竞态**：`packages/ohbaby-agent/src/mcp/core/manager.ts:379-419` 用 `Promise.all` 并发连接并在 `await client.connect()` 之后才执行 `this.clients.set(serverName, client)`（`L396-L397`），因此发现层的 `getAllTools()`（`L131-L150`）会反映连接先后，并影响依赖它的工具视图和搜索候选。Runner 直接调用调度器的 `getAvailableTools()`。修复放在发现层，已加载菜单保留首次加载顺序。
4. **并行 `select_tools` 竞态与跨重启乱序**：`createSelectToolsTool`（`dynamic-tool-menu.ts:611`）使用 `independentToolAdmission`，同一步并行调用多次 `select_tools` 时会竞态写入 `loadedByScope` 并落盘非确定性的 `loaded`/`alreadyLoaded`，与重启后 `collectLoadedMcpToolNames()` 按 `orderIndex` 恢复不一致。
5. **`inputSchema` 键序未规范化**：`tool-adapter.ts:127` 与 `dynamic-tool-menu.ts:163-191` 原样透传服务端 JSON 对象，未对键序排序；若服务端（如 Go map）跨重连返回不同键序，会直接打穿前缀缓存。
6. **Catalog 排序比较器分裂**：`services/reminder/mcp-catalog.ts:27` 用默认 `.sort()`（UTF-16 码点序），而 `mcp/system-prompt.ts:19`、`dynamic-tool-menu.ts:308`、`mcp-tool-search.ts:102` 用依赖系统 locale 的 `localeCompare()`。

---

## 1.4 `core/tool-scheduler`、`skill` 与全量工具输出上限现状

### 1.4.1 全量工具盘点

- **已有自带上限或分页的工具（不得误伤）**：
  - `read`（50 KiB + 尾部 `cursor` 分页提示，无 `outputFile`）
  - `grep`（严格 < 51 KiB：`grep.ts:25-26,176-183` 限正文 50,176 字节，无 `outputFile`）
  - `bash`（前台 `min(32,000 字符, 64 KiB 字节)` / 后台 32 KiB + `<jobId>.log` `outputFile`）
  - `glob`、`list`、`web_search`、`web_fetch`（`min(32,000 字符, 64 KiB 字节)` + `persistDisplayedOutput` `outputFile`）
  - `edit`、`write`（diff 上限 32 KiB）
  - `agent(monitor)`（16 KiB 合法 JSON 契约）、`agent(spawn|send)`、`task`、`todo_*`、`select_tools`、`*Goal`（≤ 13–18 KiB）
- **当前完全无上限的 7 处工具/动作（含 `skill` 读盘 OOM 隐患）**：
  1. `mcp_s*` 工具（`tool-adapter.ts`，包括 `output`、`structuredContent`、`McpToolExecutionError`）
  2. `mcp_resource`（`resource-prompt-tools.ts:47-94`）
  3. `mcp_prompt`（`resource-prompt-tools.ts:97-135`）
  4. `skill_resource`（`skill/tool.ts:323-343`，调用 `skill/loader.ts:654` `readFile()` 无大小上限、无二进制拦截）
  5. `skill`（`skill/tool.ts:274-292`，调用 `skill/loader.ts:176,243-272` 无文件大小上限，且 `listHelperFiles` 递归无深度/条数上限、不跳过 `node_modules`/`.venv` 并同时写入 SQLite `metadata.files`）
  6. `agent(list)`（`tools/subagent.ts:266-277` 序列化全部未裁切 `unprocessedMessages[].text`）
  7. `agent(stop|close)`（`tools/subagent.ts:288-307` 同样序列化未裁切 `unprocessedMessages[].text`）
  （以及未来任何 `source: "module"` 扩展工具）

### 1.4.2 `scheduler.ts` 与既有文档的分工冲突

- **文档说**：`docs/tools/dfd-interface.md#L484` 明确在责任边界表中写明 `| 输出截断 | tools | ToolScheduler |`；`docs/core/tool-scheduler/goals-duty.md#L163-L165`（`N1`）与 `dfd-interface.md#L452-L462` 将工具具体逻辑归于各工具模块，均未赋予 `ToolScheduler` 容量兜底职责。
- **代码做**：`packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts:1788-1823`（`runTool`）在 `success` 与 `catch (error)` 两条分支均直接原样传递 `output`、`error.message` 与 `error.details`，没有任何防失控兜底。
- **Gap**：纯靠每个工具自觉截断，只要漏掉一个工具、新增一个扩展或 MCP 返回异常大文本/大 `error.details`，就会直接打爆上下文或 SQLite。

---

## 1.5 `core/context` 与 `services/session-export` 现状

- `packages/ohbaby-agent/src/core/context/tool-metadata-projection.ts:114-122`：
  - `metadata.source === "mcp"` 时，现有投影从元数据读取 `structuredContent`。普通会话和摘要分别通过 `serializer.ts:217-245` 与 `serialization.ts:47-70` 调用同一格式化函数。
  - 旧记录可能只在元数据中保存了这个值。回放需要结合正文判重，字段白名单与数据库中可保存的完整元数据各有自己的用途。
- `packages/ohbaby-agent/src/services/session-export/html/template.js:158-174`：
  - 模板会从 `part.output` 中提取内联图片。用户确认当前没有需迁移的图音历史。本期在 MCP 接入时处理新结果，无需改动导出模板。

---

## 1.6 SWE 原则审视摘要

- **在 MCP 入口区分用途**：当前链路只把文字送给模型。`image`、`audio` 块及 MIME 可识别的图音 `blob` 在原位置用不含路径的简短文字提示代替，应用无需解码。PDF 等二进制资源实际需要交付给用户，继续写入会话目录并返回路径。
- **模型结果的边界**：调度器可将过长的新结果落盘。回放和摘要还会拼入 `<tool_metadata>`；共享投影必须按完整模型结果计量，才能同时覆盖新结果和旧记录。
- **保持 `src/mcp/core/` 零业务依赖**：`McpManager.getAllTools()` 的确定性排序是纯字符串比较，完全遵守 `core-import-boundary.unit.test.ts` 的零 `../` 边界约束。
