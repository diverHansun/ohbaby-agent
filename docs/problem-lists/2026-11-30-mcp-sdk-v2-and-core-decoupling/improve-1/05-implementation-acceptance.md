# 5. 实施验收文档

> 撰写时机：2026-12-01，实施完成后由 `plan-code-improvement` 验收模式对照 `00`、`02`、`04`、`docs/mcp/v2/*` 与真实代码 diff 独立核查产出。本文覆盖本轮（`improve-1`）全部 3 个 Stage 与文档提交。

---

## 5.1 元信息

| 项 | 值 |
| --- | --- |
| 议题 / 轮次 | `2026-11-30-mcp-sdk-v2-and-core-decoupling` / `improve-1` |
| 规划文档版本 | 2026-12-01 定稿（含 Codex 5 条审核修订与终审补漏；规划基线 `codex/dual-workspace-files@5fb4b187`） |
| 实施范围 | `726e1af2..754d86a1`（分支 `codex/mcp-v2-implementation`，共 4 个提交：`4ca22f64` Stage 1、`39a2dd64` Stage 2、`f0cf074e` Stage 3、`754d86a1` 文档，71 个文件变更，`+4287 / -1571`） |
| 验收日期 | 2026-12-01 |
| 结论 | **部分通过** — 核心功能、协议双纪元兼容、`sse` 逐条隔离、包内解耦边界与全仓构建/类型检查全部达标且零阻塞缺陷，但 `04` 验收项存在 5 处明确测试缺口（`T6(c)(d)(e)`、`T7(a)` 漏测，`T11` 未读环境变量覆盖，`T8(b)` 与 `T10` 断言不足）及 3 处低危代码边角问题，补齐后可正式合入。 |

---

## 5.2 实施概况（对照 02）

| 02 条目 | 状态 | 实际实施摘要 | 证据（文件 / commit / 测试） |
| --- | --- | --- | --- |
| Stage 1：移除废弃 `sse` 与跨包契约收口 | 完成 | 移除 `SSEClientTransport`、`McpSseConfigSchema`、`McpSseConfig` 及 4 包的 `"sse"` 传输枚举；全仓无残留。 | `4ca22f64`；`ohbaby-sdk/src/contract/settings.ts`、`ohbaby-server/src/app/openapi.ts`、`ohbaby-agent/src/mcp/core/transport.ts`、`apps/ohbaby-web/src/ui/settings/mcp/mcp-rows.ts` |
| Stage 1：历史 `sse` 逐条隔离与设置 API 不锁死 | 完成（有增强） | 普通条目按文件严格校验，生效的历史 `sse` 条目逐条隔离为 `unsupportedServers`（`disabled` / `failed` + 文件路径 + 条目名 + 迁移提示）；`writer.ts` 容忍未触碰的旧 `sse` 且新增同源 header 继承与 URL 防误填校验；`settings-errors.ts` 按 `reason: "mcp_legacy_sse"` 映射脱敏迁移文案；前端补充只读状态行展示（无旧 SSE 表单）。 | `4ca22f64`；`loaders.ts`、`writer.ts`、`core/manager.ts`、`services/settings/reader.ts`、`settings-errors.ts`、`McpDetails.tsx`、`McpSection.tsx`；`loaders.unit.test.ts`、`writer.integration.test.ts`、`settings-global.integration.test.ts`、`SettingsDialog.integration.test.tsx` |
| Stage 2：切换 SDK v2 依赖与 `protocol` 字段 | 完成 | 生产依赖切为 `@modelcontextprotocol/client@^2.4.0`，测试接入 `@modelcontextprotocol/server@^2.4.0` 与 `@modelcontextprotocol/node@^2.1.2`，彻底移除 `@modelcontextprotocol/sdk`；`protocol` 端到端对齐 `config/mcp`、`writer`、`ohbaby-sdk`、`openapi`。 | `39a2dd64`；`package.json`、`packages/ohbaby-agent/package.json`、`pnpm-lock.yaml`、`create-app.unit.test.ts` |
| Stage 2：双纪元协商、单一总截止时间与 `structuredContent` | 部分（实现到位，测试有漏项） | `client.ts` 用单调时钟 `performance.now()` + `AbortController` 守住单一总截止时间；`probe.timeoutMs` 按 `Math.min(5000, Math.max(1, Math.floor(timeout / 2)))` 分配；HTTP 仅在探测超时重试一次 `legacy`；`listTools` 用 `cacheMode: "refresh"` 并删掉自写分页循环；`listChanged.tools` 配合 `toolsRevision` 防脏写；`structuredContent` 放宽为 `unknown` 且 `tool-adapter.ts` 改 `!== undefined`。但 `T6(c)(d)(e)`、`T7(a)`、`T8(b)` 实测集成缺用例。 | `39a2dd64`；`core/client.ts`、`integration/tool-adapter.ts`、`client.unit.test.ts`、`client.integration.test.ts`、`tool-adapter.unit.test.ts` |
| Stage 3：`src/mcp/core/` 准拆包解耦与串行清理 | 部分（实现到位，1 处小回归 + 1 处测试漏项） | 独立提交 `f0cf074e`；`core/` 仅含 5 个文件且零 `../`、零业务依赖；`defaults.ts` 统一装配并持有唯一静态单例池；9 处直引 `core/` 的调用方全部切回 `mcp/index.js`；额外加固了超时后清理串行化与 dispose 竞态保护。但 `manager.ts:428` 回退为 `in` 检查（小回归），且 `T10` 未显式测 `getGlobalInstance()` 与 `disposeAll()` 共池。 | `f0cf074e`；`core/{types,errors,transport,client,manager}.ts`、`defaults.ts`、`core-import-boundary.unit.test.ts`、`manager.unit.test.ts` |
| 文档同步（`docs/config/mcp/`、`docs/mcp/`、`docs/mcp/v2/`） | 调整 | `docs/config/mcp/` 5 篇文档已清零旧 `sse` 有效传输说明；`754d86a1` 同时回写了几处 `02` / `04` / `v2` 的细节描述（见 §5.3），并放了一篇 27 行简版 `05`（已由本文替代）。 | `754d86a1` |

---

## 5.3 规划 vs 实际差异（基础指标对账）

| 维度 | 规划方案（02 §x） | 实际实施 | 差异原因 | 影响评估 |
| --- | --- | --- | --- | --- |
| 数据结构 | `02` Stage 3 规划用数组 `issues?: readonly McpCoreConfigEntryIssue[]`；`ohbaby-sdk` 仅移除 `"sse"` 并加 `protocol`。 | 改用字典 `unsupportedServers?: Readonly<Record<string, { enabled: boolean; error: string }>>`（来源复用 `origins`）；`ohbaby-sdk` 的 `UiSettingsMcpServer` 新增可选只读字段 `unsupportedTransport?: true`（`UiSettingsMcpProtocolMode` 未导出）。 | 字典按服务器名 O(1) 判重更简洁，且免去与 `origins` 重复存来源；状态响应加 `unsupportedTransport` 让设置页区分普通失败与历史旧 SSE。 | **正面改进**（契约纯增量、只读）；唯 `UiSettingsMcpProtocolMode` 建议补 `export` 以与 `UiSettingsMcpTransport` 对称。 |
| 数据流 | `00`/`02` 早期口径为“先合并全局与项目原始条目再逐条校验”；超时时在 `connect()` 内等待清理完成再抛错。 | 改为“先按文件严格校验非 `sse` 条目，再合并全局与项目配置并仅隔离生效的旧 `sse` 条目”；超时时先同步启动清理并立即向上报失败，由 `pendingCleanup` + `McpManager.failedConnectionCleanups` 保证重连或退出前等待旧连接清理完成。 | 先按文件校验可保留精确的 `sourcePath`，防止坏掉的全局普通配置被项目同名静默吞掉；延迟等待清理能避免卡死子进程拖慢超时返回，同时通过管理器串行化杜绝重连撞车。 | **正面改进**，更贴近生产韧性需求；`00` 与 `04` L87 仍有旧表述残留（仅文档口径微差，不影响实现）。 |
| 协议 / 接口 | `02` §2.4 约定 `apps/ohbaby-web` 只改 `mcp-rows.ts` 移除 `sse` 标签，不增旧 SSE 表单。 | 未增任何旧 SSE 表单或编辑态（符合方案 A 边界），但额外改了 `McpDetails.tsx`、`McpSection.tsx` 和 `SettingsDialog.integration.test.tsx`，使状态响应里 `unsupportedTransport: true` 的历史条目能只读展示 `"Legacy SSE"` 与迁移原因，且不会误显示 `"No MCP servers."`。 | 用户若只有历史旧 SSE 条目，不改空态判断会看到“无 MCP 服务器”，看不到迁移指引。 | **正面改进**，仍严格保持只读、零表单复杂度；`02` §2.4 表未同步列入这 3 个前端文件。 |
| 文件 / 包结构 | 预计只改 `02` §2.4 所列文件。 | 新增测试 `packages/ohbaby-server/src/app/create-app.unit.test.ts` 的 OpenAPI `protocol` 断言；`adapters/settings-refresh.integration.test.ts` 同步加 `protocol: "legacy"`；`config/mcp` 额外导出 `MCP_LEGACY_SSE_MIGRATION` 和 `McpProtocolMode`。 | 守住 OpenAPI 契约、消除 `auto` 探测对既有刷新测试计数的影响、给 `settings-errors.ts` 提供唯一迁移文案常量。 | **正面改进**，无越界副作用。 |
| 错误处理 / 边界行为 | `writer.ts` 放行迁移历史 `sse` 条目；`mergePluginServers()` 阻止插件覆盖手动旧 `sse`。 | `writer.ts` 额外加入 `legacySseMigrationFields()`：只继承合法字段、丢弃脏 header 与未知字段、拒绝复用原 SSE URL（含仅改 `#fragment`）、仅同源 HTTP(S) 才继承旧 header。但在 `f0cf074e` 中 `manager.ts:428` 误将 `!Object.hasOwn(mcpServers, serverName)` 改回了 `!(serverName in mcpServers)`。 | 独立复审驱动了 `writer.ts` 安全加固；Stage 3 重构 `manager.ts` 时手误回退了一行原型链判断。 | `writer.ts` 加固收益高；`manager.ts:428` 为**低危回归**，建议修回 `Object.hasOwn`。 |
| 依赖变更 | 根 `package.json` 删 `@modelcontextprotocol/sdk`、加 `@modelcontextprotocol/server@^2.4.0`；`ohbaby-agent` 按需加 `@modelcontextprotocol/node`。 | 按规划切换了客户端/服务端包，并引入 `@modelcontextprotocol/node@^2.1.2`（devDep）；根 `package.json` 另加 `"zod": "^3.24.1"`（devDep）。 | 卸载根 `@modelcontextprotocol/sdk` 后，根 devDep `@anthropic-ai/sdk` 需要显式解析 `zod@^3.24.1`。 | **合理必要**，全仓锁文件与构建均健康。 |

---

## 5.4 实施理由与注意事项

### 关键取舍与亮点
1. **超时快速返回 + 后台清理串行化**：`McpClient.connect()` 用单调时钟 `performance.now()` 守住总截止时间，到期立即中止并返回失败，把耗时的传输关闭收口进 `pendingCleanup`；`McpManager` 在 `failedConnectionCleanups` 里接管它，并把 `reload()`、`applySettingsVersion()`、`dispose()` 全部串行化到 `invalidationPromise` / `disposalPromise` 上，既不阻塞调用方，又防止新旧子进程重叠。
2. **迁移写回的最小信任原则**：`writer.ts` 的 `legacySseMigrationFields()` 明确假设历史 `sse` 配置里可能混有脏字段或错误 header，迁移到新 URL 时拒绝仅改 hash/复用原地址，跨源迁移自动剥离旧 `Authorization` 等敏感请求头，防止凭证泄漏到新域名。
3. **严格的边界对齐**：经独立越界扫描确认，本轮**零 Out-of-Scope 改动**——未新建 `packages/ohbaby-mcp`，未碰 `metadata.instructions`、`core/system-prompt/`、`select_tools`、`dynamic-tool-menu.ts`、`mcp-tool-search.ts`、`services/reminder/mcp-catalog.ts`，无 OAuth 2.1 / Elicitation / 资源订阅 / Windows Job Object 代码。

### 给后续维护者的注意项
- **不要再绕过 `src/mcp/index.ts`**：唯一的工作区/全局单例池位于 `src/mcp/defaults.ts` 并经 `src/mcp/index.ts` 导出；新代码或测试若直接 import `src/mcp/core/manager.ts`，将拿不到默认代理环境和单例池。
- **降级回滚前提**：旧版 `config/mcp/types.ts` 所有 Schema 均带 `.strict()`；只要磁盘 `settings.json` 保存过 `protocol` 字段，回滚 Stage 2 前必须先删掉该字段或恢复旧文件。
- **前端 `"Legacy SSE"` 标签假设**：`apps/ohbaby-web/src/ui/settings/mcp/McpDetails.tsx:19` 在 `!config` 时写死展示 `"Legacy SSE"`；当前只有旧 SSE 会产出 `unsupportedTransport: true`，若未来新增第二种废弃传输，需改成从接口传具体类型或通用文案。
- **实施会话自测留痕**：实施提交 `754d86a1` 曾记录全仓 9,694 项测试通过（28 项按条件跳过）、内置浏览器实测通过（设置页展示 Modern HTTP / Legacy stdio / 失败与禁用旧 SSE、对话调用 `select_tools` 与 HTTP 工具、动态通知刷新），以及全仓格式检查 13 处均为 `main` 存量问题。

---

## 5.5 实施成果（对照 04）

### 5.5.1 验收项结果

**本验收会话独立执行命令与结果**：
- 定向 MCP / 配置 / 代理 / 设置 / 前端套件（24 个测试文件）：**299 / 299 通过**（6.08s）。
- `pnpm run typecheck`（`tsc -b`）：**通过（0 错误）**。
- `pnpm run build`（6 个工作区包全量构建）：**全部通过**。
- `pnpm run lint`：**0 错误**（改动文件中 `defaults.ts` 4 处、`client.integration.test.ts` 3 处、`manager.unit.test.ts` 1 处有 `explicit-function-return-type` warning）。
- 全仓依赖与废弃符号扫描：`@modelcontextprotocol/sdk`、`SSEClientTransport`、`McpSseConfig` 在 `packages/`、`apps/`、`pnpm-lock.yaml` 均为 **0 处残留**。

| 验收 ID | 结果 | 证据（测试名 / 命令输出 / 缺口说明） |
| --- | --- | --- |
| **T1** | **通过**（微弱缺口） | `validation.unit.test.ts`、`loaders.unit.test.ts`、`manager.unit.test.ts`、`writer.integration.test.ts`、`settings-global.integration.test.ts`、`SettingsDialog.integration.test.tsx` 均通过，覆盖 (a)–(e) 主路径。微弱缺口：未显式测“磁盘留有旧 `sse` 时删除另一条**正常**条目”；`loaders.unit.test.ts` 未对旧 `sse` 断言 `instanceof McpConfigValidationError`。 |
| **T2** | **通过**（微弱缺口） | 4 包契约已收口且 `tsc -b` 全绿；`create-app.unit.test.ts` 验了 OpenAPI `protocol` 枚举。微弱缺口：`create-app.unit.test.ts` 未显式断言 `transport.enum` 不含 `"sse"`。 |
| **T3** | **通过** | `client.integration.test.ts`：`discovers, calls and refreshes modern tools over the real SDK`（`serveStdio` + `legacy: "reject"` + `InMemoryTransport`）与 `handles paginated discovery (looping=false)`（3 页手写 `tools/list`）均通过。 |
| **T4** | **通过** | `client.integration.test.ts`：`discovers, calls and refreshes legacy tools over the real SDK`（`server.connect` + `auto` 回退 `legacy` / `2025-11-25`）通过。 |
| **T5** | **通过** | `client.integration.test.ts`：双纪元均测动态新增工具触发 `onToolsChanged` 与刷新；`keeps SDK output validation after a tool list refresh` 用底层 `Server` 手写 `tools/call` 故意返回不合格 `structuredContent`，成功触发客户端校验报错。 |
| **T6** | **部分通过（漏 3 项）** | (a)(b)(f)(g) 已过（含真实 HTTP 静默挂起 `server/discover` 回退测试与真实退出子进程 stdio 测试）。**缺口**：**(c) `protocol: "2026-07-28"` 连老服务报错不回退、(d) `protocol: "legacy"` 跳过探测、(e) HTTP 探测遇 `SdkHttpError`（如 401）抛 `McpConnectionError` 不重试——三项均无对应测试。** |
| **T7** | **部分通过（漏 1 项）** | (b) 单一总截止时间、超时清理与串行重连/退出均被 `client.unit.test.ts`、`manager.unit.test.ts`、`client.integration.test.ts` 充分覆盖。**缺口**：**(a) `probe.timeoutMs` 公式（`60_000 -> 5_000`、`10_000 -> 5_000`、`2_000 -> 1_000`）无任何单测断言传入 SDK `Client` 的参数。** |
| **T8** | **部分通过（1 项偏弱）** | (a) `isError` 非枚举 `metadata` 与 (c) `[0, false, "", null, ["x"], { value: 1 }]` 标量/对象 `structuredContent` 均已充分覆盖（含现代 `false` 与传统 `{ ok: true }` 真协议集成）。**缺口**：**(b) `AbortSignal` 仅在单测里断言透传给 mock，缺真实 SDK `callTool` 进行中被 `AbortController.abort()` 中止的集成验证。** |
| **T9** | **通过**（微弱注意） | `core-import-boundary.unit.test.ts` 通过，用 `ts.preProcessFile` 拦截静态/动态/类型越界导入。微弱注意：当前 `readdir` 未递归子目录（平铺 5 文件无问题，未来建子目录需改递归）。 |
| **T10** | **部分通过（1 项漏测）** | 代理白名单（`transport.unit.test.ts`、`child-routing.integration.test.ts`）、版本号（`client-version.unit.test.ts`）与默认配置/适配装配均通过。**缺口**：`manager.unit.test.ts:987-998` 只测了 `getInstance` + `disposeAll`，**未断言 `getGlobalInstance()` 与 `getInstance(defaultDirectory)` 共用同一单例池且被 `disposeAll()` 一并清理。** |
| **T11** | **部分通过（缺覆盖口子）** | `tests/smoke/mcp-firecrawl-real.smoke.test.ts` 已走 `src/mcp/index.js`、锁定 `firecrawl-mcp@3.42.0` 并断言 `protocolEra === "legacy"`（本轮无实机 `FIRECRAWL_API_KEY`，未跑实机冒烟）。**缺口**：未读取 `process.env.OHBABY_MCP_FIRECRAWL_PACKAGE` 环境变量覆盖。 |
| **T12** | **通过** | `client.integration.test.ts`：`handles paginated discovery (looping=true)` 跑满 64 页并断言 `SdkErrorCode.ListPaginationExceeded` 与 `status: "failed"`（可顺手补断言 `McpConnectionError` / `McpToolDiscoveryError` 类型）。 |
| **T13** | **通过** | `client.integration.test.ts`：`sends modern HTTP routing headers and receives a tool change over the actual HTTP transport` 用真实回环 `node:http` + `createMcpHandler` 走 `src/mcp/index.js`，验证自定义头、`Mcp-Param-*`、`2026-07-28`、`callTool` 及真实 HTTP `subscriptions/listen` 推送刷新。 |

**回归与对抗性复查结论**：
- **回归清单**：24 个测试文件 299 项全部通过，含 `child-routing.integration.test.ts`（20 项）、`mcp-loaded-tools.integration.test.ts`（4 项）、`workspace-mcp-scope.integration.test.ts`、`default-config-startup.integration.test.ts`（3 项）、`settings-refresh.integration.test.ts`（21 项）、`settings-{global,read}.integration.test.ts`（31 项）、`SettingsDialog.integration.test.tsx`（34 项）。
- **对抗性复查与残余风险**：
  1. SDK 缓存与列表脱节：已通过 `cacheMode: "refresh"` + `toolsRevision` + T5 真实客户端 `outputSchema` 校验关闭。
  2. `auto` 协商超限与僵尸连接：已通过单调时钟 `deadline` + `pendingCleanup` + `failedConnectionCleanups` 关闭；**残余风险**：(a) `McpManager.dispose()` / `reload()` 仍需等待正在进行中的 `connect()` 最多到 `config.timeout`（见 §5.5.2 #3）；(b) 若自定义注入的 `McpSdkClient.connect()` 忽略 `close()` 永不 settle，`closeFailedAttempt()` 中的 `await opening` 可能挂起（真实 SDK 传输无此问题）。
  3. `core/` 代理隔离：已通过 `defaults.ts` + `transport.unit.test.ts` + `child-routing.integration.test.ts` + T9 关闭。
  4. 废弃 `sse` 迁移与脱敏：已通过逐条隔离 + `legacySseMigrationFields()` + `settings-errors.ts` 固定白名单文案关闭。

### 5.5.2 SWE 层面评估（聚焦改动面）

对照 `learn-swe-before-after-implement` 实施后审查与 `swe-architecture-design` 框架 4（超时、幂等、降级、并发、安全校验），本批改动的**工程手艺整体优秀**：

- **做得非常好的地方**：
  - **依赖倒置与信息隐藏到位**：`src/mcp/core/` 5 个文件真正做到零 `../`、零宿主耦合，泛型 `McpManager<TTool>` 把 `ToolScheduler` 干净挡在门外，未来要物理拆出 `ohbaby-mcp` 基本可直接平移。
  - **韧性与并发意识超出预期**：用 `performance.now()` 替代易受校时跳变影响的 `Date.now()`；用 `toolsRevision` 防迟到列表覆盖；把 `dispose()` / `reload()` / 超时清理串行化；`writer.ts` 迁移时做同源检查防 header 跨域名泄露——这些都是实打实的生产级细节，没有过度抽象。
- **扫出的具体改进项（均非阻塞，按优先级排序）**：

| 发现 | 严重性 | SWE / 架构依据 | 建议 |
| --- | --- | --- | --- |
| `04` 验收项漏测：`T6(c)(d)(e)`、`T7(a)` 缺失，`T11` 未读 `OHBABY_MCP_FIRECRAWL_PACKAGE`，`T8(b)` 与 `T10` 断言偏弱 | 中（验收缺口） | 工程实践（测试对准真实风险，避免关键分支裸奔） | 补齐上述 5 处测试与 1 行环境变量读取，确保 `protocol` 显式模式、`401` 不误重试与 `probe.timeoutMs` 预算逻辑都有自动化护栏。 |
| `packages/ohbaby-agent/src/mcp/core/manager.ts:428` 用 `!(serverName in mcpServers)` 替代了 Stage 1 的 `!Object.hasOwn(...)` | 低（小回归） | 安全与语言惯用法（避免命中 `Object.prototype` 如 `toString` / `constructor`） | 改回 `!Object.hasOwn(mcpServers, serverName)`，与下一行 `unsupportedServers` 保持一致。 |
| `packages/ohbaby-agent/src/mcp/core/manager.ts:407-411` 中 `failedConnectionCleanups` 仅在 `.then(() => delete)` 移除 | 低（边界泄漏） | 韧性 / 错误处理一致性（若外部传入的 `onError` 抛异常，会产生未处理 rejection 且集合项永不移除） | 改用 `cleanup.then(remove, remove)` 或 `finally` 保证无论如何从集合移除并吞掉重复错误。 |
| `McpManager.dispose()` / `reload()` 会等正在进行的 `connect()` 完成（最长 `config.timeout`）才断开，未主动中止在途连接 | 低（延迟边角） | 架构框架 4（快速关闭 / 优雅降级） | 当前由单次 `deadline` 封顶且零泄漏，可作为已知弱点接受；若后续需要毫秒级退出/切工作区，可把在途 `openingClients` 登记出来供 `invalidateAfterConfigChange()` 立刻 `disconnect()`。 |
| `packages/ohbaby-sdk/src/contract/settings.ts:90` 的 `UiSettingsMcpProtocolMode` 未 `export`；新增代码引入 8 条 `explicit-function-return-type` lint warning（`defaults.ts` 4 条、测试 4 条） | 轻微（代码工艺） | 接口对称性与代码整洁度 | 导出 `UiSettingsMcpProtocolMode` 并补全 `defaults.ts` 与新增测试里的函数返回类型，消除新增 warning。 |
| 文档微差：`docs/config/mcp/{architecture,data-model}.md` 未补写可选 `protocol` 字段；`00` 与 `04` L87 仍残留“先合并再校验”旧表述 | 轻微（文档一致性） | 文档与代码作为单一真相源 | 在修上述小项时一并补齐即可（不回写 `02` 勾进度）。 |

---

## 5.6 重要文件修改清单

| 文件（相对路径链接） | 修改摘要 | 新增 / 修改 / 删除 |
| --- | --- | --- |
| [package.json](../../../../package.json) & [packages/ohbaby-agent/package.json](../../../../packages/ohbaby-agent/package.json) | 卸载 `@modelcontextprotocol/sdk` v1，切至 `@modelcontextprotocol/client@^2.4.0` + 测试侧 `@modelcontextprotocol/server@^2.4.0` / `@modelcontextprotocol/node@^2.1.2` + 根 `zod@^3.24.1` | 修改 |
| [packages/ohbaby-agent/src/config/mcp/types.ts](../../../../packages/ohbaby-agent/src/config/mcp/types.ts) | 移除 `McpSseConfig*`，新增 `McpProtocolMode` 与带 `reason: "mcp_legacy_sse"` 的结构化迁移错误 | 修改 |
| [packages/ohbaby-agent/src/config/mcp/loaders.ts](../../../../packages/ohbaby-agent/src/config/mcp/loaders.ts) | 新增 `loadMcpConfigForMigration()`：按文件严格校验非 `sse` 条目，合并后逐条隔离生效的旧 `sse` 为 `unsupportedServers` | 修改 |
| [packages/ohbaby-agent/src/config/mcp/writer.ts](../../../../packages/ohbaby-agent/src/config/mcp/writer.ts) | 容忍磁盘残留旧 `sse` 条目不锁死 `GET/PUT/DELETE` 与 `globalMcpOverriddenIn()`；新增 `legacySseMigrationFields()` 同源与 URL 加固；支持读写 `protocol` | 修改 |
| [packages/ohbaby-agent/src/mcp/core/types.ts](../../../../packages/ohbaby-agent/src/mcp/core/types.ts) | 纯协议与连接层类型（含 `McpCoreServerConfig`、`McpCoreConfigWithOrigins`、`McpCoreManagerOptions<TTool>`、`structuredContent?: unknown`） | 新增 |
| [packages/ohbaby-agent/src/mcp/core/errors.ts](../../../../packages/ohbaby-agent/src/mcp/core/errors.ts) | 迁入纯领域错误类（原 `src/mcp/errors.ts` 改为 re-export） | 新增 |
| [packages/ohbaby-agent/src/mcp/core/transport.ts](../../../../packages/ohbaby-agent/src/mcp/core/transport.ts) | 移除 `SSEClientTransport`，切至 `@modelcontextprotocol/client` 路径，`resolveEnv` 改为选项注入 | 修改 |
| [packages/ohbaby-agent/src/mcp/core/client.ts](../../../../packages/ohbaby-agent/src/mcp/core/client.ts) | 接入 SDK v2 双纪元协商、单调时钟总截止时间、探测超时 HTTP 回退、`listChanged.tools` + `toolsRevision`、`cacheMode: "refresh"`、2 参数 `callTool`、去自写分页循环与 `clientInfo` 注入 | 修改 |
| [packages/ohbaby-agent/src/mcp/core/manager.ts](../../../../packages/ohbaby-agent/src/mcp/core/manager.ts) | 改为零业务依赖的泛型 `McpManager<TTool>`，接住 `unsupportedServers`、串行化超时清理/重连/退出与防迟到响应脏写 | 修改 |
| [packages/ohbaby-agent/src/mcp/defaults.ts](../../../../packages/ohbaby-agent/src/mcp/defaults.ts) | 统一默认装配（代理 env、版本号、配置加载、`adaptMcpTool`）并持有唯一工作区/全局静态实例池 | 新增 |
| [packages/ohbaby-agent/src/mcp/integration/tool-adapter.ts](../../../../packages/ohbaby-agent/src/mcp/integration/tool-adapter.ts) | `structuredContent` 真假值判断改为 `!== undefined`，保留 `0`、`false`、`""`、`null` | 修改 |
| [packages/ohbaby-agent/src/services/settings/reader.ts](../../../../packages/ohbaby-agent/src/services/settings/reader.ts) | 改走 `mcp/index.js`，透出 `getUnsupportedServerDetails()` 为带 `unsupportedTransport: true` 的状态项 | 修改 |
| [packages/ohbaby-sdk/src/contract/settings.ts](../../../../packages/ohbaby-sdk/src/contract/settings.ts) & [packages/ohbaby-server/src/app/openapi.ts](../../../../packages/ohbaby-server/src/app/openapi.ts) | 移除 `"sse"` 传输枚举，新增可选 `protocol` 与状态侧只读 `unsupportedTransport?: true` | 修改 |
| [packages/ohbaby-server/src/protocols/web/routes/settings-errors.ts](../../../../packages/ohbaby-server/src/protocols/web/routes/settings-errors.ts) | 按 `reason: "mcp_legacy_sse"` 放行固定脱敏迁移提示 | 修改 |
| [apps/ohbaby-web/src/ui/settings/mcp/mcp-rows.ts](../../../../apps/ohbaby-web/src/ui/settings/mcp/mcp-rows.ts)、[McpDetails.tsx](../../../../apps/ohbaby-web/src/ui/settings/mcp/McpDetails.tsx)、[McpSection.tsx](../../../../apps/ohbaby-web/src/ui/settings/mcp/McpSection.tsx) | 移除 `sse` 传输映射，为 `unsupportedTransport: true` 历史条目补充只读状态行与迁移详情展示（零表单态） | 修改 |
| [packages/ohbaby-agent/src/mcp/__tests__/core-import-boundary.unit.test.ts](../../../../packages/ohbaby-agent/src/mcp/__tests__/core-import-boundary.unit.test.ts) | 静态扫描 `src/mcp/core/*.ts`，强制守卫零 `../` 与零业务反向依赖 | 新增 |
| [packages/ohbaby-agent/src/mcp/client.integration.test.ts](../../../../packages/ohbaby-agent/src/mcp/client.integration.test.ts) | 新增双纪元真协议、分页与死循环、客户端 `outputSchema` 校验、本地真实 Streamable HTTP（T13）、HTTP 静默探测回退与 stdio 早退子进程集成测试 | 修改 |
| [tests/smoke/mcp-firecrawl-real.smoke.test.ts](../../../../tests/smoke/mcp-firecrawl-real.smoke.test.ts) | 改走 `src/mcp/index.js`，锁定 `firecrawl-mcp@3.42.0` 并断言 `protocolEra === "legacy"` | 修改 |
| [docs/config/mcp/architecture.md](../../../config/mcp/architecture.md) 等 5 篇配置文档 | 同步移除废弃 `sse` 有效传输说明，补充逐条隔离与迁移指引 | 修改 |
