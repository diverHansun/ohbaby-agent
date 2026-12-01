# 4. 测试与验收标准

> 本文档定义本轮改造的验证边界与发布门。仓库当前未设立独立的 `test-blueprint` 规则文档，本文遵循项目既有的 Vitest 分层约定（`*.unit.test.ts`、`*.integration.test.ts`、`tests/smoke/*.smoke.test.ts`）与 `pnpm run preflight` 门禁。

---

## 4.1 测试范围

| 层次 | 覆盖内容 | 执行方式 |
| --- | --- | --- |
| 单元测试（`*.unit.test.ts`） | 配置校验（拒绝 `sse` 与迁移提示、可选 `protocol` 校验）、`McpClient` 双纪元选项与错误回退、`McpManager` 注入与生命周期、`src/mcp/core/` 导入边界守卫 | Vitest，无外部网络，毫秒级 |
| 真实协议集成测试（`client.integration.test.ts`） | 从 `@modelcontextprotocol/client` / `@modelcontextprotocol/server` 导入 `InMemoryTransport` 与 `McpServer`（`serveStdio` 从 `@modelcontextprotocol/server/stdio` 子路径导入），分别通过 `serveStdio(() => server, { transport })` 验证 Modern Era（`2026-07-28`）和 `server.connect(transport)` 验证 Legacy Era（`2025-11-25`）连接、分页、工具调用与变更通知；另加本地回环 `node:http` + `createMcpHandler` 真实现代 Streamable HTTP 用例（走 `ohbaby` 默认入口，验证请求头、协商、调用与变更订阅） | Vitest，内存 + 本地回环，离线确定 |
| 跨模块回归测试 | `network-proxy` 子进程代理路由、`adapters/ui-runtime` 动态工具菜单/历史重建/设置刷新、`ohbaby-server` 全局与工作区 MCP 设置 API、`apps/ohbaby-web` 设置映射 | Vitest，覆盖工作区契约边界 |
| 真实服务冒烟测试（手工/环境变量触发） | 真实拉起锁定版本的 `npx -y firecrawl-mcp@3.42.0`（支持 `OHBABY_MCP_FIRECRAWL_PACKAGE` 覆盖），验证 `auto` 模式下回退并显式断言 `protocolEra === "legacy"` 后执行 `firecrawl_search` | `OHBABY_RUN_REAL_MCP_FIRECRAWL_SMOKE=1` + `FIRECRAWL_API_KEY` |

---

## 4.2 关键场景与用例

| ID | 场景 | 类型 | 验证点 | 对应 02 Stage |
| --- | --- | --- | --- | --- |
| T1 | 配置包含废弃的 `type: "sse"`（逐条隔离、状态透出与设置 API 不锁死） | 单元 + 集成 | (a) `validateMcpConfig` 抛出 `McpConfigValidationError`，提示明确引导换成服务商提供的 Streamable HTTP 地址；(b) `loadMcpConfigWithOrigins` + `McpManager` + `/v1/settings/mcp/status` 遇到全局含 1 个旧 `sse` + 1 个正常 `stdio` 时，正常 `stdio` 照常连接，启用旧 `sse` 仅该条在 `getServerDetails()` / `/v1/settings/mcp/status` 中呈 `failed` 且错误含文件路径与条目名，`enabled: false` 的旧 `sse` 呈 `disabled` 不报错，且同名插件不会覆盖被隔离的手动旧 `sse` 条目；(c) 项目配置用同名合法条目覆盖全局旧 `sse` 时直接生效不报错；(d) 全局设置 API 在磁盘残留 1 条或多条旧 `sse` 时，`GET` 返回其余有效条目不报 400，`PUT` 可覆盖迁移旧条目或修改同文件**另一条正常条目**且不丢弃未触碰的残留条目，`DELETE` 可直接删除旧条目或正常条目（不因另一条残留旧 `sse` 触发整文件校验锁死），`globalMcpOverriddenIn()` 在项目文件含无关旧 `sse` 时仍准确报告覆盖；(e) `PUT` 提交 `transport: "sse"` 返回 400 且携带清晰迁移文案（不被 `settings-errors.ts` 洗成 `"Is not valid"` 或泛泛枚举错误） | Stage 1 |
| T2 | 跨包传输契约一致性 | 契约 / 类型 | `ohbaby-sdk`、`ohbaby-agent`、`ohbaby-server`（OpenAPI）、`apps/ohbaby-web` 均仅接受 `stdio`、`http`、`http_streamable`，`tsc -b` 全仓无类型错误 | Stage 1 |
| T3 | Modern Era（`2026-07-28`）真实连通与调用 | 集成 | 通过 SDK v2 `InMemoryTransport` + `serveStdio(() => server, { transport })` 连接现代模式测试 Server：`mode: "auto"` 协商出 `protocolEra === "modern"`、`protocolVersion === "2026-07-28"`，成功完成 `listTools`（服务端分 3 页返回时一次拿到全部工具；`McpServer` 不会自己分页，这一项要用底层 `Server` 手写 `tools/list` 处理函数返回 `nextCursor`）、`callTool`、`listResources` / `readResource`、`listPrompts` / `getPrompt` | Stage 2 |
| T4 | Legacy Era（`2025-11-25`）真实回退与调用 | 集成 | 通过 `server.connect(transport)` 连接仅支持传统 `initialize` 握手的测试 Server：`mode: "auto"` 自动回退到 `protocolEra === "legacy"`，成功发现并调用工具 | Stage 2 |
| T5 | 双纪元工具列表动态变更通知 | 集成 | 分别在 Modern Era（`subscriptions/listen`）与 Legacy Era（`notifications/tools/list_changed`）下服务端动态新增工具，验证 `McpClient.onToolsChanged` 触发、再次 `listTools()` 拿到最新列表，且对声明了 `outputSchema` 的新工具，返回不符合格式时 `callTool` 仍会在客户端报错（证明 SDK 缓存已写入）。注意 `McpServer` 会在服务端先校验输出，不符时直接回 `InvalidParams`，测不出客户端缓存；这一项要用底层 `Server` 手写 `tools/call` 处理函数，故意返回不合格的 `structuredContent`，再断言错误来自客户端 | Stage 2 |
| T6 | 协议模式控制与 `auto` 探测超时兜底 | 单元 + 集成 | (a) HTTP 传输在 `auto` **探测期**抛 `SdkError(RequestTimeout, "Version negotiation probe timed out ...")` 且未超总预算时，自动以 `legacy` 重试成功（含真实 SDK 2.4.0 静默挂起服务端断言，若 SDK 改文案测试可即刻发现）；(b)【集成，会真实起子进程】使用 SDK 原生 `StdioClientTransport` 连接一个手写脚本：收到 `server/discover` 就退出（v2 的 `McpServer` 只会回 `-32601`，不会退出，不能直接拿来用），`auto` 模式无需我们兜底即可连上，且 `protocolEra === "legacy"`；(c) 显式 `protocol: "2026-07-28"` 固定模式连接老服务时明确报错不回退；(d) 显式 `protocol: "legacy"` 跳过探测直接握手；(e) HTTP 探测期收到 `SdkHttpError`（如 401）时直接抛 `McpConnectionError`，不发起 legacy 重试；(f) legacy 重试使用新建的 `Client` 与 transport，失败的旧连接已关闭；(g) HTTP 已进入 `initialize` 后发生 `SdkError(RequestTimeout, "Request timed out")` 时，**不**触发二次 `legacy` 重试 | Stage 2 |
| T7 | 单一总截止时间与 `probe.timeoutMs` 预算分配 | 单元 + 集成 | (a) 当 `config.timeout` 为 `60_000` 时 `probe.timeoutMs` 为 `5_000`；当 `config.timeout` 为 `10_000` 时为 `5_000`；当 `config.timeout` 为 `2_000` 时为 `1_000`（`Math.min(5_000, Math.max(1, Math.floor(timeout / 2)))`）；(b) 当慢速/卡死服务端经历探测 + 回退（HTTP 或 stdio）时，连接及首次工具发现共用单一截止时间；到期结束本次调用，清理最终完成，迟到的 SDK 结果不发布连接状态 | Stage 2 |
| T8 | `isError` 工具错误、`structuredContent` 任意 JSON 与取消信号透传 | 单元 + 集成 | (a) 工具返回 `isError: true` 时仍抛出带非枚举 `metadata` 的 `McpToolExecutionError`；(b) `AbortSignal` 取消时请求及时中止；(c) `tool-adapter` 与双纪元集成测试验证：旧协议对象结果（`{ ... }`）与新协议标量/假值/数组 `structuredContent`（`0`、`false`、`""`、`null`、`[...]`）均完整保留在 `metadata.structuredContent` 中不被吞掉 | Stage 2 |
| T9 | `src/mcp/core/` 导入边界守卫 | 单元 | 静态扫描 `packages/ohbaby-agent/src/mcp/core/*.ts`，严格只允许相对 `./`、`node:` 与 `@modelcontextprotocol/client*` 导入；出现任何 `../` 越界或 `ohbaby-*` 导入时测试变红 | Stage 3 |
| T10 | 解耦后默认装配与单一单例池等价 | 单元 / 集成 | 通过 `src/mcp/index.ts` 默认导出的 `createTransport`、`McpClient`、`McpManager` 仍自动注入代理白名单 env、真实 `ohbaby-agent` 版本号、全局+项目配置加载与 `adaptMcpTool`，不泄露父进程无关 secret，且 `getInstance` / `getGlobalInstance` / `disposeAll` 共享唯一实例池 | Stage 3 |
| T11 | 真实 `firecrawl-mcp` 冒烟（锁定 Legacy 版本） | 冒烟（可选实机） | 默认锁定 `npx -y firecrawl-mcp@3.42.0`（支持 `OHBABY_MCP_FIRECRAWL_PACKAGE` 覆盖），经 `src/mcp/index.js` 在默认 `auto` 模式下完成连接，显式断言 `client.getServerMetadata().protocolEra === "legacy"` 并成功执行 `firecrawl_search` | Stage 2 / 3 |
| T12 | 服务端分页死循环 | 集成 | 用底层 `Server` 手写 `tools/list` 处理函数，在两个 `cursor` 之间来回返回时，`listTools()` 最终抛出 `McpToolDiscoveryError`（`cause` 为 `SdkError(ListPaginationExceeded)`），连接状态置为 `failed`，不会无限请求 | Stage 2 |
| T13 | 本地真实 Streamable HTTP 现代链路（`ohbaby` 默认入口） | 集成 | 用 `node:http` + `@modelcontextprotocol/server` 现代 HTTP 入口（`createMcpHandler`）起本地回环服务，经 `src/mcp/index.js` 默认入口以 `type: "http"` 与自定义 `headers`（如 `Authorization`）连接：验证服务端收到静态自定义请求头，`x-mcp-header` 参数也生成匹配的 `Mcp-Param-*` 请求头；默认 `auto` 协商出 `protocolEra === "modern"` 与 `protocolVersion === "2026-07-28"`、`listTools` + `callTool` 成功，且服务端动态新增工具并通过 HTTP `subscriptions/listen` 推送通知后 `onToolsChanged` 触发、刷新拿到新工具 | Stage 2 / 3 |

---

## 4.3 集成边界

1. **`ohbaby-agent` ↔ `@modelcontextprotocol/client@^2.4.0`**：唯一接触点收敛在 `src/mcp/core/transport.ts` 与 `src/mcp/core/client.ts`；验证 ESM 子路径导入（`@modelcontextprotocol/client`、`@modelcontextprotocol/client/stdio`）在 `tsup` 打包与 Node 24 原生 ESM 运行下均正常解析。
2. **`src/mcp/core/` ↔ `src/mcp/integration/` & `adapters/ui-runtime/composition.ts`**：验证 `McpManager.onChange()` 驱动的串行 latest-wins 刷新、`admitMcpTools()`、BM25 语料重建与 `select_tools` 历史加载不出现状态分叉。
3. **`ohbaby-agent` ↔ `ohbaby-server` & `ohbaby-sdk` & `apps/ohbaby-web`**：验证全局 MCP 设置读写（`GET/PUT/DELETE /v1/settings/mcp/servers`）、状态查询与重连（`GET /v1/settings/mcp/status`、`POST /v1/settings/mcp/reconnect`）与 OpenAPI 契约完全同步。
4. **`mcp/core/transport.ts` ↔ `utils/network-proxy`**：验证解耦注入后，真实 stdio 子进程仍严格继承代理白名单且不泄漏宿主机无关环境变量。

---

## 4.4 回归清单（改造不能破坏的既有行为）

- 现有 `stdio` 与 `http` / `http_streamable` 配置的加载、合并（项目覆盖全局、手动覆盖插件）与脱敏写回。
- MCP 渐进披露链路：`services/reminder/mcp-catalog.ts` 的 `<mcp_tool_catalog>` 尾部提醒、Prompt Cache 前缀稳定性、`select_tools` 精确加载与 BM25 检索、以及跨重启/压缩的历史重建。
- 安全边界：工具准入扫描（`scanPromptLikeContent`）、原始 `description` 不泄露给模型、`trust: false` 强制 `requireExplicitApproval: true`、`mcp_resource`/`mcp_prompt` 强制显式确认。
- 子进程网络代理路由：`tests/integration/network-proxy/child-routing.integration.test.ts` 全绿。
- 守护进程退出清理：`ohbaby-server` 调用 `McpManager.disposeAll()` 正常关闭所有 MCP 连接。

---

## 4.5 验收标准（发布门）

| 项 | 标准 | 如何验证 |
| --- | --- | --- |
| 依赖清理 | 工作区无直接 `@modelcontextprotocol/sdk` v1 依赖；`ohbaby-agent` 仅在生产依赖 `@modelcontextprotocol/client@^2.4.0` | 检查 `package.json`、`packages/ohbaby-agent/package.json` 与 `pnpm-lock.yaml` |
| 废弃 SSE 清理与逐条隔离 | 生产源代码与公开契约无 `SSEClientTransport` / `McpSseConfig*`，MCP 传输契约不含 `"sse"`，历史旧 `sse` 逐条隔离、状态透出且全局设置 API 不锁死、迁移文案保留 | 全仓检索 + 跑 `packages/ohbaby-agent/src/config/mcp/`、`packages/ohbaby-agent/src/mcp/` 与 `packages/ohbaby-server/src/app/settings-{global,read}.integration.test.ts`（覆盖 T1、T2） |
| MCP 核心与集成测试（Stage 1、2 的 PR） | T1–T8、T12 与 T13 全部通过 | `pnpm exec vitest run packages/ohbaby-agent/src/mcp packages/ohbaby-agent/src/config/mcp tests/integration/adapters/ui-runtime/mcp-loaded-tools.integration.test.ts tests/integration/network-proxy/child-routing.integration.test.ts` |
| MCP 核心与集成测试（Stage 3 的 PR） | T1–T10、T12 与 T13 全部通过（T9、T10 为本 PR 新增，其余回归；T13 与 T11 同步走 `src/mcp/index.js` 默认入口） | 同上一行命令 |
| 跨包设置与前端回归 | `ohbaby-server`、`ohbaby-agent` adapters 与 `apps/ohbaby-web` 的 MCP 设置测试全绿 | `pnpm exec vitest run packages/ohbaby-server/src/app/settings-global.integration.test.ts packages/ohbaby-server/src/app/settings-read.integration.test.ts packages/ohbaby-agent/src/adapters/workspace-mcp-scope.integration.test.ts packages/ohbaby-agent/src/adapters/default-config-startup.integration.test.ts packages/ohbaby-agent/src/adapters/settings-refresh.integration.test.ts apps/ohbaby-web/src/ui/settings/SettingsDialog.integration.test.tsx apps/ohbaby-web/src/ui/settings/settings-forms.unit.test.ts` |
| 全仓工程门禁 | 格式化、lint、全仓 typecheck、全量测试与全包 build 全部通过 | `pnpm run preflight` |
| 实机兼容抽检（有 Key 时） | 锁定版本 `firecrawl-mcp@3.42.0` 在默认 `auto` 下回退并断言 `protocolEra === "legacy"`，搜索成功 | `OHBABY_RUN_REAL_MCP_FIRECRAWL_SMOKE=1 FIRECRAWL_API_KEY=... pnpm exec vitest run tests/smoke/mcp-firecrawl-real.smoke.test.ts` |

---

## 4.6 对抗性审查要点（红队视角）

1. **攻击面：SDK v2 缓存与工具列表脱节**
   - **风险**：若误用 `cacheMode: "bypass"`，SDK 缓存不写入，`callTool` 的 `outputSchema` 校验静默失效，`2026-07-28` HTTP 连接的请求头镜像要先失败再重试；若服务端返回了缓存提示 `ttlMs` 而又用默认 `use`，刷新时可能读到旧列表。
   - **防御**：在 `client.ts` 的 `listTools` 固定传 `cacheMode: "refresh"`，并在 T5 用真实 `InMemoryTransport` 测试同时验证动态新增工具可见与 `outputSchema` 校验仍生效。
   - **残余风险**：若未来扩展缓存 `listResources`/`listPrompts`，需遵循相同原则。
2. **攻击面：`auto` 协商对慢速/怪异老 Server 造成连接雪崩或僵尸进程**
   - **风险**：老式 stdio 服务收到 `server/discover` 后既不回包也不退出，探测进程没被收掉，造成孤儿子进程泄漏或耗尽整个连接超时；HTTP 的 legacy 重试如果漏关前一次创建的 transport，也会留下悬空连接。
   - **防御**：整次 `connect()` 外层套统一总截止时间（严格不超过 `config.timeout`）；`probe.timeoutMs` 钳制在 `Math.min(5_000, Math.max(1, Math.floor(config.timeout / 2)))`；HTTP 的额外 `legacy` 重试严格限定在探测阶段超时且 `remaining > 0`（排除 `initialize` 超时）；重试前等待旧连接关闭。到期时立即开始清理，管理器在重连或退出前等待余下清理；T6 与 T7 专项覆盖。
   - **残余风险**：若某 stdio 服务冷启动超过 5 秒（如首次 `npx` 下载），探测超时会被 SDK 判为 legacy，仍能连上，只是用不上新协议；若服务启动时有副作用（占固定端口、锁文件、开浏览器），临时探测进程可能与正式进程冲突，用户可配置 `protocol: "legacy"` 跳过探测。
3. **攻击面：`core/` 解耦时丢失默认代理环境注入或破坏 secret 隔离**
   - **风险**：把 `mergeChildProxyEnvironment` 从 `core/transport.ts` 抽离为注入项后，若某个调用路径绕过默认装配直接调用裸 `createTransport`，会导致 stdio MCP 不走公司/本地代理，或误把整份 `process.env` 传给子进程。
   - **防御**：`core/transport.ts` 默认只转发白名单 `config.env`（绝不 spread `process.env`）；`src/mcp/index.ts` 默认导出绑定代理注入版本；T10 与 `child-routing.integration.test.ts` 双向守卫。
   - **残余风险**：未来若有人直接 import 内部路径 `src/mcp/core/transport.ts`，需自行传入 `resolveEnv`。
4. **攻击面：删除 `type: "sse"` 导致既有用户配置整份瘫痪、设置 API 锁死或迁移提示丢失**
   - **风险**：如果沿用整文件校验，全局 `settings.json` 里残留一个旧 `"type": "sse"`（甚至已禁用或被项目覆盖）就会拖死所有工作区全部 MCP，并导致全局设置 `GET/PUT/DELETE` 全部在 `readGlobal()` 报错锁死；且 `settings-errors.ts` 默认不转发 Zod 自定义错误，会把迁移提示洗成 `"Is not valid"`；若漏改 `ohbaby-sdk`/`openapi`/`ohbaby-web` 还会引发构建失败或枚举错配。
   - **防御**：加载改为先合并全局与项目原始条目再逐条校验、单条目隔离；`writer.ts` 容忍历史 `sse` 条目允许 `GET` 过滤与 `PUT`/`DELETE` 迁移删除；`settings-errors.ts` 对废弃 `sse` 放行明确迁移提示；Stage 1 同步清理全部 4 个包并跑全仓 `tsc -b`（T1、T2）。
   - **残余风险**：需要旧 SSE 端点的用户必须更换为服务商提供的 Streamable HTTP 地址或通过 `mcp-remote` 桥接。
