# improve-3 测试与验收：MCP 输出、容量限制和工具列表

> 遵循仓库根目录 Vitest 分层约定（`*.unit.test.ts`、`*.contract.test.ts`、`*.integration.test.ts`）与 `docs/mcp/v2/test.md`、`docs/core/tool-scheduler/test.md` 边界约定。

---

## 4.1 测试范围

- **单元测试**覆盖 MCP 图音分流、其他资源的解码预算、二进制文件权限、结构化内容去重，以及调度器输出上限、技能目录遍历、工具命名与 Schema。复用各模块现有测试。
- **集成与契约测试（`*.integration.test.ts` / `*.contract.test.ts`）**：覆盖 `core-import-boundary.unit.test.ts`（确保 `src/mcp/core/` 零 `../` 违规）、`McpManager` 乱序连接确定性、并行 `select_tools` `scope` 写锁串行与重启历史恢复一致性、`session-storage` 会话删除联动清理、普通会话与摘要使用同一 `<tool_metadata>` 投影的新旧 MCP 记录回归、新 MCP 媒体只呈现文字。

---

## 4.2 关键场景与用例

| ID | 场景 | 类型 | 验证点 | 对应 02 Stage |
|---|---|---|---|---|
| T1 | 三个入口跳过图音原件 | unit / integration | 工具返回 `image` / `audio`，资源返回 MIME 为 `image/*` / `audio/*` 的 `blob`，多消息提示包含同类块。验证应用解码、文件写入、原件哈希计算均未发生，无文件、路径或附件描述符。相同 MIME 声明下的 `resource.text` 可正常读取，例如 SVG 源码。在原位置给无路径的简短图音提示，保留相邻文字与结构化内容。 | Stage 1 |
| T2 | 真实资源的单块和累计额度 | unit | 对需解码的文本和非图音二进制 `blob`，验证单块 10 MiB 与合计 32 MiB 的边界（恰好等于、多一字节）。按 9、9、9、8、2 MiB 返回时只跳过 8 MiB 块，合计处理 29 MiB；中途插入大图片或音频不会改变结果。超限块不解码，畸形 base64 或保存失败给出提示。 | Stage 1 |
| T3 | 资源与多消息提示 | unit / integration | 同一 `readResource` 的资源列表或 `getPrompt` 的多条消息共享一次额度，下次调用重新计数。验证文本 `blob` 解为 UTF-8、PDF 文件原始字节与返回路径一致、资源链接保留元信息，提示中的角色和顺序保持原样。 | Stage 1 |
| T4 | MCP `structuredContent` 新旧记录、成功与失败 | unit / contract | 新结果中，等价正文和结构化值只出现一次，摘要文本与独有结构化值均保留，原始大对象不重复写 metadata。旧记录若仅在 metadata 有值，普通回放与摘要各展示一次。历史 MCP 失败的 SDK 错误前缀保留，正文中已有的结构化值不会再次追加。用 `0`、`false`、`""`、`null` 验证有值与缺字段的区别，覆盖小对象换序可去重、数组换序和字符串内部空格不能去重，以及舍入后才相等的大整数。任一边超过 512 KiB 时，仅完整文本精确相同才去重，格式不同允许保留两份。 | Stage 1 |
| T5 | 调度器 64 KiB 安全网覆盖无上限工具 + `skill` 防 OOM | unit / integration | ① 200 KiB 英文与 200 KiB 纯中文的 `mcp_*` 成功结果、`McpToolExecutionError`（含大 `error.details` 与 MCP 来源元数据）、`mcp_resource`、`mcp_prompt`、`skill_resource`、`agent(list/stop/close)` 均溢写至 `tool-results/` 且返回结果按模型实际收到的完整内容（含元数据 JSON 转义、首尾标签、路径和标记）严格 **≤ 64 KiB UTF-8 字节**（预览 ≤ 32 KiB 字节），必要的 MCP 来源元数据合并保留且大 `error.details` 不再穿透；② 先放置一个含 200 个以上辅助文件的技能，确认后面的其他技能和嵌套技能仍可发现。仅该技能的辅助列表有上限，明确路径仍可读取。③ 依赖和构建目录中的 `SKILL.md` 不注册。辅助目录有 10 层或 500 个文件时仅截断列表，5 MiB 资源拒绝读取 | Stage 2 |
| T6 | 自带分页、已有文件与元数据转义 | unit / integration | 常规 `read`、`grep` 保留分页游标，`agent(monitor)` 保持合法 JSON。超长成功和错误结果带有效文件时复用原路径，仅有 `status: "unavailable"` 时仍尝试溢写，源内容已经截断时将补存的文件标为部分结果；用含大量引号和反斜杠的错误令裸消息低于阈值但实际 `state.error` 封包超限，或用长路径令最终投影超限，验证无二次落盘、标签完整，普通和摘要回放的单条工具结果均 ≤ 64 KiB。 | Stage 2 |
| T7 | 工具返回后，在保存大结果时取消 | unit / contract | 工具返回成功或失败后触发写盘，在 `await` 期间取消。仍保存为 `aborted`，下一轮保留已取得的有界结果，并注明工具已返回。有可用日志时路径仍可用。 | Stage 2 |
| T8 | `McpManager.getAllTools()` 抗并发连接竞态 | unit / integration | 两个 MCP server 分别以 `(delay 50ms, 5ms)` 与 `(5ms, 50ms)` 连接，两次 `getAllTools()` 顺序完全一致（码点升序） | Stage 3 |
| T9 | MCP 64 字符名封顶 & `inputSchema` 规范化/跨 Provider 根兜底 | unit / integration | ① 超 64 字符 MCP 工具名确定性截断至 ≤ 64 字符且样例中前 64 字符相同的两个旧名得到不同短名，≤ 64 字符名称向后兼容不变；② 复用 MCP 发现用例，用 SDK 验证裸 `{}` 被拒、`{type:"object"}` 和带 `oneOf` 的对象通过。另在直调 `ohbaby-llm` 的既有请求用例中确认裸 `{}` 得到对象根；“路径和 ID 二选一”的约束及 `uniqueItems` 等字段随实际请求保留。真实模型 E2E 再核对请求和端点响应。③ 键序反转、`enum: ["z", "a"]`、`"__proto__"`、`undefined` 及 DAG 共享子对象规范化后逐字节一致且保数组顺序 | Stage 3 |
| T10 | 并行 `select_tools` 经 `scope` 写锁按批序串行且重启一致 | integration | 同一步并行发起重叠的 `select_tools(["A", "B"])` 与 `select_tools(["B", "C"])`（以及纯查询 `load: false` 不受阻塞），写模式调用按批序依次执行，内存 `loadedNames()`、落库 `alreadyLoaded` 与重启后 `collectLoadedMcpToolNames()` 顺序 100% 一致 | Stage 3 |
| T11 | Catalog 排序跨 locale 一致性与 `src/mcp/core/` 边界 | unit | `mcp-catalog.ts`、`system-prompt.ts`、`dynamic-tool-menu.ts`、`mcp-tool-search.ts` 对大小写混合名称产出一致码点序；`core-import-boundary.unit.test.ts` 全绿 | Stage 3 |
| T12 | 图音结果的模型、聊天与导出表现 | contract | 纯图音或混合结果均在图音原位置保留无路径的简短提示，混合结果的其余文字和顺序保持原样。复用现有用例检查工具卡、HTML 导出、普通回放和摘要，均无原件 base64 或媒体块，不为旧图音历史新增迁移用例。 | Stage 1 |

---

## 4.3 集成边界

- `mcp/integration` 先区分可跳过的图音块与待解码资源。`services/session-storage` 将 PDF 等二进制资源写到会话的 `tool-results/`，沿用 trusted root、文件权限和会话清理约定。
- `core/tool-scheduler` ↔ `services/session-storage`（64 KiB 安全网依赖 `writeToolOutput`）与 `utils/truncate.ts`（按 UTF-8 截取头尾）。共享投影复核模型最终收到的单条工具结果。
- `mcp/core/` 零 `../` 导入边界（严格守住 `2026-11-30-mcp-sdk-v2-and-core-decoupling` 成果）。
- `dynamic-tool-menu.ts` ↔ `core/tool-scheduler`（`select_tools` 复用调度器原生 per-scope `write` 锁，零耦合 `lifecycle`）。

---

## 4.4 回归清单

- `2026-11-30-mcp-sdk-v2-and-core-decoupling` 的 MCP SDK v2 全部测试（含 `core-import-boundary.unit.test.ts`；验证现有 `transformMcpResult` 同步调用，另通过 `adaptMcpTool.execute`、`mcp_resource`、`mcp_prompt` 检查非图音二进制资源落盘及正文提示）。
- 核对三个 Provider 的请求构造。已有 `{type:"object"}` 可原样发出；`properties:{}` 只在具有明确要求的端点补齐。
- 复用现有历史恢复和重连用例：旧会话按顺序加载两个前 64 字符相同的工具，重开时 MCP 暂时离线。重连后两把工具按原顺序各出现一次；混有已保存短名时也能去重。检查下一轮请求中的工具声明及历史调用名与当前短名一致，调用和结果仍按原 ID 配对。模型仍可拿旧菜单正文中的全名选择工具。核对 MCP 服务收到对应的原始名称和参数。原生历史仅更新出站副本的工具名，原始记录和原生推理内容逐字保留。
- `tools/session-storage.scheduler.integration.test.ts` 的 `tool-results/` 读写权限与外部目录审批提示边界全绿。
- `services/session-export/html/render.unit.test.ts` 全绿。

---

## 4.5 验收标准（发布门）

| 项 | 标准 | 如何验证 |
|---|---|---|
| MCP 核心与集成测试 | 覆盖 T1–T4、T8–T11 全绿 | `pnpm vitest run packages/ohbaby-agent/src/mcp packages/ohbaby-agent/src/services/reminder` |
| 存储、调度器、技能、上下文与导出测试 | 覆盖 T1、T2、T5–T7、T12 全绿 | `pnpm vitest run packages/ohbaby-agent/src/services/session-storage* packages/ohbaby-agent/src/core/tool-scheduler packages/ohbaby-agent/src/skill packages/ohbaby-agent/src/core/context packages/ohbaby-agent/src/services/session-export packages/ohbaby-llm/src/providers` |
| 全仓发布门禁 | 格式化、lint、类型检查、全量测试、构建全绿 | `pnpm run preflight` |

---

## 4.6 对抗性审查要点

1. **资源的 MIME 包含不能用作文件名的字符**
   - 对按类型或 MIME 确认的图音直接跳过；保存其他二进制资源时从安全扩展名映射取值，不把服务端 MIME 拼进路径。检查生成文件权限和会话目录边界。
2. **一次返回含许多图片及一个超限 JSON `blob`**
   - 图片不进入解码流程，也不消耗 32 MiB 额度。对 JSON `blob` 在解码前检查单块和累计额度，保留同次返回中仍可处理的资源及普通文字。
   - SDK 接收响应后，应用才执行上述检查。验收分别核对应用额外解码和 SDK 自身的传输限制。
3. **攻击面：MCP 返回 `isError: true` 且同时带 5 MiB 文本、5 MiB `structuredContent` 与大 `error.details`**
   - **防御**：Stage 1 将 `structuredContent` 去重并入 `output`，新调用不重复写入 `metadata.structuredContent`，旧记录的独有值由共享投影读取；Stage 2 `runTool` `error` 分支 64 KiB 安全网溢写并按 ≤ 32 KiB UTF-8 字节截断 `error.message`，同时剥离/封顶 `error.details` 并保留必要的 MCP 来源元数据。
   - **残余风险**：无。
4. **攻击面：64 KiB 安全网把 200 KiB 纯中文文本按字符截成 96 KiB 或切出孤立代理字符**
   - **防御**：安全网预览按 UTF-8 字节（≤ 32 KiB）与代理对双安全边界裁切，加上元数据 JSON 转义、标签、预览标记与真实文件路径后复核，保证最终输出严格 ≤ 64 KiB 且 `isWellFormed() === true`。
   - **残余风险**：无。
