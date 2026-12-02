# 2. 优化方案与改动面（improve-3：MCP 工具输出、容量限制、Schema 兼容与工具排序）

> 本文是交给后续实施会话的规划契约（本规划会话不写代码）。前置依赖：[improve-1](../improve-1/02-optimization-plan-and-change-scope.md)、[improve-2](../improve-2/02-optimization-plan-and-change-scope.md)。按用户要求省略 §2.9 关键改动清单。

---

## 2.1 方案总览

本轮处理 MCP 纯文本输出、单次调用的解码预算、最终工具结果的 64 KiB 上限，以及工具命名与排序。

```text
MCP callTool / readResource / getPrompt
  ├─ 普通文字、资源链接和独有的 structuredContent → 保留为模型可见的文字
  ├─ image、audio 和按 MIME 识别的图音 blob → 原位置给出简短文字提示
  └─ 其余 blob → 检查每块 10 MiB、每次返回 32 MiB 的解码额度
       ├─ 文本资源 → UTF-8 正文
       └─ PDF 等其他二进制资源 → 按原字节写入会话 tool-results/，正文提示路径
共享投影（普通回放与摘要）从旧 MCP 记录的 metadata 读取独有结构化值
                                                                                ▼
skill/loader.ts (防 OOM 前置护栏: listHelperFiles 跳 node_modules/深6层/200条；readResource <= 2 MiB + 二进制拦截)
                                                                                ▼
ToolScheduler.runTool (success + error 双分支统一兜底安全网)
  ├─ 完整模型结果（正文、转义后的元数据、标签和提示）≤ 64 KiB UTF-8 → 原样返回
  └─ 超限 → 复用已有 outputFile，或尝试写盘；预览 ≤ 32 KiB，连同标签与提示复核总量
                      （error 分支同步 merge error.metadata、剥离/封顶 error.details、await 后复检 isStopped）

工具命名、Schema 兼容与确定性排序：
  localToolName() -> 超过 64 字符时按确定性前缀 + 12 位 SHA-256 hex 截断封顶（<= 64 字符向后兼容）
  McpManager.getAllTools() -> 码点序 (serverName, toolName)
  MCP 工具定义按对象键排序；ohbaby-llm 直调裸 {} 时补对象根；端点特例由对应适配器处理
  select_tools -> 复用调度器原生 per-scope write 锁按批序串行执行加载（5 行代码，零侵入 lifecycle）
  mcp-catalog / system-prompt / dynamic-tool-menu / bm25 -> 统一码点比较器
```

---

## 2.2 设计决策表

| 决策项 | 选择 | 理由 | 放弃的选项 | 代价 |
|---|---|---|---|---|
| 跳过图片和音频 | 根据 MCP 块类型或资源声明的 MIME 在应用解码前省略原件，在原位置解释当前无法查看或播放 | 当前模型只处理文字，附件也没有留档需求 | 先解码、哈希、存盘再决定是否发送 | 后续如需原件，须重新调用 MCP |
| MCP 单次解码预算 | 三个入口分别对每次完整返回计量。文本及其他需解码的 `blob` 每块最多 10 MiB，累计最多 32 MiB。跳过的图音不计入。某块放不下时提示原因，继续处理后面的块 | 同时覆盖多资源、多消息和失败结果 | 按文件大小累计、按消息重置 | 预算从 SDK 交付结果开始生效 |
| MCP `structuredContent` 的输出与兼容 | 新调用对正文做有界 JSON 去重（双方均 ≤ 512 KiB UTF-8 时可比较结构，任一超限只精确匹配），独有内容进入 `output`；只在旧记录的字段有独有值时由共享投影补出 | 成功和失败结果都保留独有值，包括 `0`、`false`、`""`、`null` | 在正文和元数据中重复保存大对象 | `transformMcpResult(result, context)` 保留同步接口，正式执行入口异步保存其他二进制资源 |
| 调度器兜底安全网与 `skill` 防 OOM | ① 设在 `scheduler.ts` `runTool` 的 `success` + `error` 双分支，触发阈值 **64 KiB UTF-8 字节**，按正文、元数据 JSON 转义、标签与路径合计；超限时复用已有 `metadata.outputFile`，其余结果尝试溢写至 `tool-results/` 并返回**按 UTF-8 字节封顶（≤ 32 KiB）** 的代理对安全头尾预览 + 路径提示；`error` 分支合并 `outputFile` 进 `error.metadata`、复检 `isStopped` 并剥离/封顶 `error.details`；② 在 `skill/loader.ts` 前置拦截目录爆炸（跳 `node_modules`/`.venv`/`dist`/`__pycache__`/`.git`、深 6 层、200 条）和大文件读盘（`stat <= 2 MiB` + 二进制检测） | 64 KiB 严格高于 `read` / `grep` 的 50 KiB（零误伤分页游标）且与 `improve-2` 内置工具 64 KiB 双上限同口径；`skill/loader.ts` 前置护栏防止 500 MiB 文件在到达调度器前就 OOM | 仅靠调度器事后截断（救不了读盘时 OOM）或预览按 32,000 字符封顶（纯中文会超 64 KiB） | 需显式修订 `docs/tools/dfd-interface.md#L484` 并在 `docs/core/tool-scheduler/goals-duty.md` 补充防失控兜底职责 |
| MCP 64 字符名、根 Schema 兜底与确定性排序 | ① `localToolName()` 超 64 字符时按确定性前缀 + 12 位 SHA-256 hex 截断封顶（≤ 64 字符保持向后兼容），`MAX_MCP_TOOL_NAME_CHARS = 64`；② MCP 只稳定对象键序，数组顺序和参数约束原样保留。直调 `ohbaby-llm` 传入裸 `{}` 时补为 `{type:"object"}`。只有具体端点确实要求时才补 `properties:{}` 或在该适配器做最小兼容。③ `getAllTools` 码点序 + `select_tools` 原生 per-scope `write` 锁 + catalog/BM25 统一码点比较器 | 保住长名历史和参数约束，减少发现顺序与键序变化 | 维持 256 字符上限或在 `lifecycle` 写复杂 `orderIndex` 归并钩子 | 超 64 字符的 MCP 工具名会带确定性 12 位 hex 后缀（对已有 ≤ 64 字符工具名零变更） |

---

## 2.3 分阶段实施

> 以下 Stage 均属 `improve-3` 同一轮内纵切，实施完成后统一汇总写入 `improve-3/05-implementation-acceptance.md`。

### Stage 1：MCP 图音跳过、资源处理与结果去重

- **目标**：保留模型能用的文字、结构化结果和可恢复的其他资源。新 MCP 图片和音频只产生文字提示；旧会话沿用已有的只读投影。
- **改动文件清单**：
  - `packages/ohbaby-agent/src/services/session-storage.ts`：
    - `writeToolBinaryOutput()` 仅处理预算检查后需要保留的其他二进制资源，例如 PDF。复用现有会话目录，保存成功才返回路径。
      1. MCP 集成层在每次完整返回时设置一次剩余额度。按合法 base64 的长度及结尾填充计算解码字节数，先比较单块和剩余额度。超限时保留剩余额度；开始解码时扣除，即使随后保存失败也已计入。
      2. 二进制资源按字节写入，使用受支持的安全扩展名或 `.bin`，不能直接把服务端给的 MIME 拼成文件名。
      3. 检查 `prepareToolOutputDirectory(environment)` 后以 `wx`、`0o600` 创建文件。写入失败时提供简短说明并清除残留。
  - `packages/ohbaby-agent/src/mcp/integration/tool-adapter.ts`：
    - `transformMcpResult`、正式工具执行和 `resource-prompt-tools` 复用分块处理。正式执行入口拿到会话环境后异步保存资源，已有同步接口只返回文本转换结果。先判断块类型（资源按声明的 MIME），再决定是否需要应用解码。图像、音频在原位置给出简短文字提示；无需新增格式探测器。
      - `text`：保留原文（经 `sanitizeToolText()`）。
      - `image` / `audio` 和 `image/*`、`audio/*` 的 `resource.blob`：跳过原件。应用不解码、不哈希、不写文件，不把数据或附件路径交给 UI、导出、摘要或下一轮模型。
      - `resource`：普通 `text` 按文本规则返回。需要解码的其他 `blob` 共用本次返回的额度，文本 MIME 转成 UTF-8 正文，PDF 等二进制资源写入文件并返回真实路径。
      - `resource_link`：补齐 `name`、`description`、`mimeType`（不再只输出 URI）。
      - `structuredContent`：保留 `result.structuredContent !== undefined` 判定（确保 `0`/`false`/`""`/`null` 不丢）；用 `try/catch` 安全序列化 `serializedStructured`；逐块先比较去掉首尾空白后的完整文本和结构化值的 JSON 序列化文本。两边均不超过 512 KiB（UTF-8）才进一步比较 JSON 结构。忽略对象键序和排版，保留数组顺序、字符串内部空白。数字解析可能损失精度或比较失败时保留两份。任一边超过阈值时仅精确匹配，随后沿用 64 KiB 预览与落盘规则。若无重复（或 `content` 为空），将 `Structured content:\n${serializedStructured}` 追加进 `output`。
      - 新结果只在正文保留独有结构化值，不再向 SQLite 的 `metadata.structuredContent` 复制大对象。
  - `packages/ohbaby-agent/src/mcp/integration/resource-prompt-tools.ts`：
    - `mcp_resource` 对整组 `contents` 共用额度，`mcp_prompt` 对整组 `messages` 共用额度。遍历时保留原顺序和消息角色；仅被省略的块替换为原因。普通文本按已有的 64 KiB 最终输出规则处理。
  - **普通回放和摘要沿用共享投影**：
    - 复用 `core/context/tool-metadata-projection.ts` 和现有测试。内置工具沿用现有投影字段，MCP 的旧结构化结果按下述方式回放。
    - 旧记录里只有 `metadata.structuredContent` 带有的独有值要展示一次，包括 `0`、`false`、`""` 与 `null`。正文中已有等价值时省去重复字段，保留独立的摘要文本。
    - `serializer.ts` 和 `serialization.ts` 继续共用 `formatToolResultContentForModel()`，均按拼接完成后的结果检查 64 KiB。旧会话直接回放，无需改写 SQLite。历史结果超限时先缩短过大的结构化值，再按剩余额度截取正文。为后续操作所需的时间戳、游标、任务编号和完整标签预留空间。
- **完成定义（DoD）**：
  - 截图、音频及对应资源块只出现文字提示。同一工具返回的文字、非重复结构化结果和其他资源仍可用。PDF 样例写入 `sessions/<ownerId>/tool-results/`，按字节比对并核对文件权限。
  - 文本及其他需处理的二进制 `blob` 共用解码额度。跳过的图片、音频及超限块均不扣除额度。
  - 文本 MIME 的 `blob` 与二进制附件都受两项限制。额度刚好用完时允许当前块；放不下的块跳过后仍继续处理后续块。
  - `structuredContent`（含 `0`/`false`/`""`/`null` 及 `isError: true` 场景）非重复时出现在 `output`，与 `content` 等价时不重复，且不再落无上限对象进 SQLite `metadata`。
  - 普通回放和摘要均覆盖新旧 MCP 结果的成功与失败场景。完整模型结果只展示一次独有值或它的有界预览，元数据标签保持完整。

### Stage 2：`ToolScheduler.runTool` 64 KiB 双分支统一兜底安全网与 `skill` 防 OOM

- **目标**：用一处极薄出口兜底同时罩住 `mcp_*`、`McpToolExecutionError`、`mcp_resource`、`mcp_prompt`、`skill`、`skill_resource`、`agent(list/stop/close)` 与未来所有扩展工具，同时在 `skill/loader.ts` 前置堵住目录遍历与大文件读盘 OOM。
- **改动文件清单**：
  - `packages/ohbaby-agent/src/skill/loader.ts`：
    - `findSkillFiles()` 继续发现嵌套技能，跳过已知的依赖、构建和版本控制目录。每个技能内的 `listHelperFiles()` 同样跳过这些目录，最多列 6 层、200 个辅助文件。`filesTruncated` 记录是否因上限省略过条目，工具正文另外提示列表未列全。路径数组只存真实文件。明确指定的资源仍可在原有权限与大小限制内读取。
    - `readResource()`（`L650-L654`，直接复核既有的 `handleStats.size`，无需重复 `stat`）与 `readUtf8File()`（`L176`，读盘前 `stat`）：限制单文件大小 **≤ 2 MiB**（超限返回清晰错误引导使用 `read` 分页读取），并检测 NUL/二进制文件，读出文本经 `sanitizeToolText()` 清洗。
  - `packages/ohbaby-agent/src/core/tool-scheduler/scheduler.ts`（可抽出纯助手 `output-guard.ts`）：
    - 定义 `SCHEDULER_OUTPUT_MAX_BYTES = 64 * 1024`（64 KiB UTF-8）、`SCHEDULER_OUTPUT_PREVIEW_MAX_BYTES = 32 * 1024`（32 KiB UTF-8 字节上限）。
    - 对成功正文和错误文本使用同一套预算规则，复用共享投影的计量口径：
      - 以 `Buffer.byteLength(完整模型结果, "utf8")` 判断是否超限，正文、分隔符、JSON 转义后的元数据、标签、截断标记与路径提示全部计入。只有状态为 `full`、`partial` 或 `in-progress` 且带路径时才复用已有文件。若只有 `unavailable`，按没有可用文件处理。
      - 超限时优先复用结果已有的文件，否则尝试 `writeToolOutput()`（10 MiB 存储上限）。写盘失败仅返回预览，避免提供无效路径。头尾预览按 UTF-8 字节最多取 32 KiB，并为路径和标签留出空间。元数据也要按剩余空间缩减，保持 JSON 和标签完整，最终结果最多 64 KiB。
    - 挂点 1（`runTool` `success` 分支，`L1788-L1796`）：在 `if (isStopped(call, controller))` 之后、`transition(call, "success")` 之前执行；若触发了 `await writeToolOutput()`，完成后再次检查 `isStopped(call, controller)` 防止取消竞态。
    - 挂点 2（`runTool` `catch (error)` 分支，`L1810-L1823`）：根据完整错误结果决定是否溢写或缩短预览，复用 `toolResultBaseContent` 的失败封包格式计算 UTF-8 字节数（含 `status`、`output`、`error.details` 与 JSON 转义），再计入共享投影，使用与成功结果相同的 64 KiB 总预算；在转为错误终态前完成写盘并复查 `isStopped(call, controller)`，已取消的调用走取消分支；将落盘产出的 `outputFile` **合并**进原有 `error.metadata`（保留 `source: "mcp"`、`uiToolSource` 等字段，不覆盖）；同时在触发溢写或 `details` 序列化超限时剥离/封顶 `createError("ExecutionError", message, details)` 中的 `details`，彻底堵死自定义 Error 枚举属性绕过截断的通道。
    - 工具已经返回成功或失败，在保存大结果时取消，仍以取消结束。保留已取得的有界结果和可用日志路径，注明工具已返回。执行结果尚未取得时沿用现有的取消行为。
- **完成定义（DoD）**：
  - `read`（50 KiB + cursor）、`grep`（严格 < 51 KiB）、`agent(monitor)`（16 KiB JSON）在完整投影未超限时保留原分页游标与 JSON 结构。
  - `bash`/`glob`/`list`/`web` 已落盘结果不发生二次落盘，若拼入元数据或路径后超限，仍须缩减模型结果。
  - `skill` 遇到含 `node_modules` 或 10 MiB 资源文件时安全截断/拦截不 OOM。
  - 200 KiB 英文/纯中文的 `mcp_*`、`McpToolExecutionError`（含大 `error.details` 和既有来源元数据）、`mcp_resource`、`mcp_prompt`、`skill_resource`、`agent(list/stop/close)` 均被压回严格 ≤ 64 KiB UTF-8 字节，且 已有来源元数据完整保留。

### Stage 3：MCP 64 字符名封顶、工具参数 Schema 兼容与工具列表确定性排序

> 已确认长名恢复和 Schema 兼容边界。各项目在 MCP 注册和 Provider 出站阶段的做法见 [03 参考对照](./03-reference-projects.md)。

- **目标**：恢复旧长名对应的工具，稳定工具及对象键的顺序，确保模型看到与工具声明一致的参数规则。
- **改动文件清单**：
  - 新增 `packages/ohbaby-agent/src/mcp/core/ordering.ts`（零 `../` 导入，严守 `core-import-boundary.unit.test.ts`）：
    - `compareCodeUnits(a: string, b: string): number`（`a < b ? -1 : a > b ? 1 : 0`，完全与 OS locale 无关）。
    - `canonicalizeJsonSchema<T>(value: T): T`：递归按 `compareCodeUnits` 排序普通对象键；使用 `Object.defineProperty` / `Object.fromEntries` 安全处理 `"__proto__"` 键；跳过 `value === undefined` 属性；保留数组与 `enum`/`anyOf`/`required` 原序；内置最大深度保护（`MAX_MCP_TOOL_SCHEMA_DEPTH = 64`）与祖先路径 `Set`（回溯时 `delete`）防超深栈溢出与循环引用同时兼容 DAG 共享子 schema。对象中原有的 `$schema`、组合条件、引用、校验关键字和注解均保留。
  - `packages/ohbaby-agent/src/mcp/integration/tool-adapter.ts`（`L29-L35`）& `dynamic-tool-menu.ts`（`L24`）：
    - 将 `MAX_MCP_TOOL_NAME_CHARS` 从 `256` 收紧至 **`64`**。
    - 公开名沿用旧版完整编码。长度 ≤ 64 时原样返回；更长时取前 51 个字符，加下划线和完整旧名的 SHA-256 摘要前 12 位十六进制字符。注册工具、从 `mcpSelection.loaded` 恢复和向模型回放旧调用共用同一缩短规则。服务端接收原始工具名和原调用参数。
    - 重开会话时，按历史首次加载顺序转换、去重。即使先读到历史、稍后才连上服务，已加载的工具也能回到原顺序。菜单只列当前可用且已准入的短名。
  - Agent 的 MCP 层拥有旧名称的识别和缩短规则。注册、恢复历史和 `select_tools` 按名称选择均接受已识别的旧长名。组装下一轮时，先校验原有投影，再更新副本中的调用名以及对应原生工具块中的名称，保留原生推理内容及配对 ID。
  - `packages/ohbaby-llm/src/providers/`（新增小型 `tool-schema.ts` 或在 `anthropic.ts`、`openai-compatible.ts`、`openai-responses.ts` 出站工具转换前统一调用）：
    - MCP 只稳定对象键序，数组顺序和参数约束原样保留。直调 `ohbaby-llm` 传入裸 `{}` 时补为 `{type:"object"}`。只有具体端点确实要求时才补 `properties:{}` 或在该适配器做最小兼容。显式声明其他根类型沿用原校验。具体端点兼容需有请求和拒绝证据，不改服务端的原声明。
  - `packages/ohbaby-agent/src/mcp/core/manager.ts`：
    - `getAllTools()` 先按 `compareCodeUnits` 排序 `serverName`，同一 server 内按 `compareCodeUnits` 排序 `tool.name` 后返回（不再依赖 `this.clients` 并发完成顺序）。
  - `packages/ohbaby-agent/src/mcp/integration/dynamic-tool-menu.ts`、`mcp/system-prompt.ts`、`mcp/integration/mcp-tool-search.ts`、`services/reminder/mcp-catalog.ts`：
    - 全部改用 `compareCodeUnits`（替换裸 `localeCompare()` 与 `.sort()` 混用）。
    - `admitMcpToolUnchecked()` 在调用 `schemaJson()` 与 `scanPromptLikeContent()` **之前**先对 `inputSchema` 执行 `canonicalizeJsonSchema()`，确保安全扫描与挂载的 `parametersJsonSchema` 为同一规范化对象。
    - 将 `createSelectToolsTool()`（`dynamic-tool-menu.ts:611`）的 `independentToolAdmission` 替换为 per-scope `ToolAdmission.plan` 写锁：仅当 `Array.isArray(params.tools) || params.load === true`（写加载模式）时返回 `[{ kind: "scope", key: "mcp-menu:" + sessionId + "\0" + (contextScopeId ?? ""), mode: "write" }]`，其余纯查询模式（包括 `load: false` 及 `query` 省略 `load`）返回 `[]`。由 `ToolScheduler` 原生按批序（`orderIndex`）串行化多个写模式 `select_tools`，与所有文件/网络/命令工具继续并行，**零改动 `lifecycle.ts`**。
- **完成定义（DoD）**：
  - 两个旧名的前 64 字符相同时，验收样例仍得到不同短名。当前工具声明、回放和恢复加载用同一个短名。模型按旧长名选择时也能找到当前工具。原有 ≤ 64 字符的名称逐字不变。
  - 复用 MCP 发现用例，用 SDK 验证裸 `{}` 被拒、`{type:"object"}` 和带 `oneOf` 的对象通过。另在直调 `ohbaby-llm` 的既有请求用例中确认裸 `{}` 得到对象根；“路径和 ID 二选一”的约束及 `uniqueItems` 等字段随实际请求保留。真实模型 E2E 再核对请求和端点响应。
  - 模拟两个 MCP server 反向延迟连接，`getAllTools()`、BM25 候选排序、`<mcp_tool_catalog>` 文本与哈希逐字节一致。
  - 同一 MCP 工具跨重连返回键序反转、含 `"__proto__"` 或 DAG 共享子对象的 `inputSchema`，`request.tools` 序列化结果逐字节相等且数组顺序不变。
  - 同一步并行调用两次重叠的 `select_tools`（如 `[A, B]` 与 `[B, C]`），按调用顺序串行执行，内存 `loadedNames()`、落库 `alreadyLoaded` 与重启后历史重建顺序 100% 一致。

### 未来多模态支持

待 `ohbaby-llm` 支持多模态输入后，再决定如何接收、保存和发送图片与音频。本期没有图音原件可从数据库或文件恢复。
> `sessions/<ownerId>/tool-results/` 的只读审批沿用现有约定。只有实际保存的资源或长文本输出才可返回真实文件路径。

---

## 2.4 按包/目录的改动面

| 包/目录 | 新增 | 修改 | 删除 | 说明 |
|---|---|---|---|---|
| `packages/ohbaby-llm/src/providers/` | 按需 | `tool-name.ts` 及三种协议的工具出站转换 | 无 | 为直调的空声明补对象根，保留有效 Schema；按实际端点要求适配 |
| `packages/ohbaby-agent/src/services/` | 无 | `session-storage.ts`、`reminder/mcp-catalog.ts` | 无 | 保存 PDF 等其他二进制资源；catalog 稳定排序 |
| `packages/ohbaby-agent/src/mcp/core/` | `ordering.ts` | `manager.ts` | 无 | `compareCodeUnits`、`canonicalizeJsonSchema`、`getAllTools` 确定性排序（零 `../` 依赖） |
| `packages/ohbaby-agent/src/mcp/integration/` | 无 | `tool-adapter.ts`、`resource-prompt-tools.ts`、`dynamic-tool-menu.ts`、`mcp-tool-search.ts` | 无 | MCP 图音跳过、其他资源处理、`structuredContent` 去重并入 `output` 并停止落大对象进 `metadata`、64 字符名封顶、`inputSchema` 规范化、`select_tools` `scope` 写锁 |
| `packages/ohbaby-agent/src/mcp/` | 无 | `system-prompt.ts` | 无 | 统一码点比较器 |
| `packages/ohbaby-agent/src/skill/` | 无 | `loader.ts` | 无 | `listHelperFiles` 跳过无关目录 + 深度/条数上限；`readResource`/`readUtf8File` 2 MiB 上限与二进制拦截 |
| `packages/ohbaby-agent/src/core/tool-scheduler/` | `output-guard.ts`（可选） | `scheduler.ts` | 无 | `runTool` 成功与失败双分支 64 KiB 兜底安全网（32 KiB 字节预览 + `error.metadata` 合并 + `error.details` 封顶） |
| `packages/ohbaby-agent/src/core/context/` | 无 | `tool-metadata-projection.ts` 及现有测试，核查 `serializer.ts`、`serialization.ts` | 无 | 普通回放和摘要复用现有投影，读取旧 MCP 独有结构化值，按整条结果计量 |

### 关联模块级改进文档（双向链接）与同步文档

- Providers：[docs/services/providers/improve-1/02-change-spec.md](../../../services/providers/improve-1/02-change-spec.md)
- MCP v2：[docs/mcp/v2/improve-1/02-change-spec.md](../../../mcp/v2/improve-1/02-change-spec.md)
- Tool Scheduler：[docs/core/tool-scheduler/improve-3/02-change-spec.md](../../../core/tool-scheduler/improve-3/02-change-spec.md)
- Context：[docs/core/context/improve-8/02-change-spec.md](../../../core/context/improve-8/02-change-spec.md)
- 轻度影响文档（实施后顺手同步）：
  - `docs/tools/dfd-interface.md#L484`（明确领域截断归 `tools`、新结果落盘归 `ToolScheduler`，普通与摘要回放在共享投影中复核 64 KiB 总预算）。
  - `docs/services/session-export/architecture.md#L126`（注明新 MCP 工具结果只展示文字，导出也不嵌入图片或音频）。

---

## 2.5 API / 协议 / 迁移与兼容

- **公开接口兼容**。保留 `transformMcpResult(result, context)` 的两个参数和同步返回。非图音二进制资源由正式工具执行、资源和提示入口落盘。
- **数据库兼容**：使用现有工具结果结构，不迁移历史记录。
- **媒体展示与历史范围**。按用户确认，当前没有需要处理的历史正文内联图片或音频，本期无需扫描或迁移旧会话。MCP 返回的图片和音频暂不展示或播放，聊天和摘要只接收文字；同次返回的普通文本和独有结构化结果照常保留。把媒体交给模型处理留到 `ohbaby-llm` 支持多模态以后。新 MCP 结果在界面及 HTML 导出中也只显示文字。
- **本地留档**：本期直接跳过 MCP 图片与音频原件，包括工具、资源及提示消息中的图音块。同次返回里的其他内容照常处理。
- **历史会话兼容**：回放旧 MCP 记录时，独有的 `metadata.structuredContent` 在总预算内展示一次。新结果将独有值写入正文，大对象不再重复保存。既有 ≤ 64 字符的 MCP 名保持不变。读取已加载工具和回放历史调用时，均从完整旧名计算当前短名。历史行及调用 ID 原样保存，菜单仅注册当前名称。
- 旧 MCP 长名须符合现有编码结构，两个长度字段与对应片段相符。普通超长坏名走原有规则。缩短规则归 Agent 的 MCP 层。底层 LLM 包继续处理通用协议名称。
- **模块边界兼容**：`src/mcp/core/` 仍保持零 `../` 导入，通过 `core-import-boundary.unit.test.ts` 检查。

---

## 2.6 风险与回滚

| 风险 | 影响 | 缓解措施 | 回滚方式 |
|---|---|---|---|
| 64 KiB 安全网意外截断某个依赖完整 JSON 结构的工具（如 `agent(monitor)`）或 `read`/`grep` 分页输出 | 破坏工具契约 | 阈值严格大于 `read`/`grep`（< 51 KiB）与 `agent(monitor)`（16 KiB），；验证常规分页结果保留游标，已有文件复用路径，并核验加上元数据后的总字节数 | `output-guard.ts` 独立挂点，单点可关闭/回退 |
| 超大 legit `SKILL.md`（> 64 KiB）被截断 | 技能指令不完整 | 常规 `SKILL.md` 在 5–30 KiB，远低于 64 KiB；即便触发也会把完整路径写进预览供 `read` 分页查看，不丢内容 | 调整技能输出分页或预览，保留统一模型结果上限 |
| 多个需处理的文本或二进制 `blob` 引起大量额外解码 | 内存和磁盘消耗 | 三个入口都在应用解码前按单块和整次返回检查，覆盖 `getPrompt` 的多条消息 | Stage 1 独立可回退 |
| `inputSchema` 递归排序误排了 `enum` / `anyOf` / `required` 等数组顺序或被 `"__proto__"` 触发原型污染 | 改变 JSON Schema 语义或静默丢键 | `canonicalizeJsonSchema` 明确**只排普通对象键序、用 `Object.defineProperty` 写键、跳 `undefined`、原样保留所有数组顺序** | 独立纯函数，易回退 |

---

## 2.7 与 00 边界对齐检查

- Stage 1–3 分别覆盖 MCP 结果处理、容量限制和工具定义稳定性。图音跳过规则与三个入口的验收见同目录 04。
- 00 排除项（本期视觉透传、`inputModalities`、WASM 压缩、顶级 `FilePart`、`tool-results/` 审批豁免、`edit`/`write` 双份 `diff` 瘦身、动态 `tool_addition`、事后剪枝）均未引入。

---

## 2.8 不在本轮

以下事项不在本轮实施，已明确登记：

- **多模态模型支持**留待后续专项。届时需要的图片和音频由对应 MCP 工具重新取得。
- **本会话 `sessions/<ownerId>/tool-results/` 豁免 `external_directory_read` 审批**：归入后续独立的「审批体验优化」专项（用户可能在本批次之前或之后单独完成），不纳入本批次。
- **`edit` / `write` 在 SQLite 与 UI IPC 中重复存储两份 `diff`（`output` + `metadata.diff`）**：归入后续独立的「存储与 UI 契约瘦身专项」，不纳入本批次。
- **动态工具协议扩展与缓存保活**：不做 `tool_addition` / `DeferredToolPlaceholder` 与 `CacheWarmer`。
- **事后剪枝 / Microcompact / 批次配额**：明确不做。
