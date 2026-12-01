# 2. 优化方案与改动面

> 本文档是交给后续开发会话的执行契约。本规划会话不直接改业务代码；实施按本文分 Stage 推进，按 [04-test-and-acceptance.md](04-test-and-acceptance.md) 验证。按用户确认，本文省略行号级“关键改动清单”。

---

## 2.1 方案总览

本轮在 `packages/ohbaby-agent` 内分三个纵切 Stage 依次推进：先清理废弃的 `sse` 传输枚举并收口跨包契约，再将 MCP 客户端底层升级到 `@modelcontextprotocol/client@^2.4.0` 并开启双纪元 `auto` 协商与统一变更监听，最后剪断 `src/mcp/core/` 对 `ohbaby-agent` 业务层的 4 处业务反向依赖与 3 处配置类型引用，并加上导入边界守卫测试。

```text
packages/ohbaby-agent/src/
├── config/mcp/                    # 磁盘加载、脱敏、写回；仅留 stdio + http/http_streamable
│
├── mcp/
│   ├── core/                      # 【零业务反向依赖底座 — 随时可平移为独立包】
│   │   ├── types.ts               # 纯协议与连接层类型（不含 ToolScheduler / loaders）
│   │   ├── errors.ts              # 纯错误类型（src/mcp/errors.ts 与 index.ts 保留 re-export）
│   │   ├── transport.ts           # stdio + StreamableHTTP 工厂（env 合并器经选项注入）
│   │   ├── client.ts              # 封装 @modelcontextprotocol/client@^2.4.0（双纪元 auto 协商）
│   │   └── manager.ts             # 纯多 server 连接与元数据管理实例类（不含全局路径单例池）
│   │
│   ├── integration/               # 【Agent 业务适配层 — 单向依赖 core/】
│   │   ├── tool-adapter.ts        # McpToolDefinition -> Tool（Stage 2 仅修 structuredContent 存在判断）
│   │   ├── dynamic-tool-menu.ts   # 准入、BM25、select_tools、历史重建（保持不变）
│   │   ├── mcp-tool-search.ts     # 本地 BM25 索引（保持不变）
│   │   └── resource-prompt-tools.ts
│   │
│   ├── defaults.ts                # 默认装配绑定（代理 env、包版本、config loader、adaptMcpTool）
│   │                              # 与唯一工作区/全局静态单例注册表（getInstance/disposeAll）
│   ├── errors.ts                  # 向后兼容 re-export ./core/errors.js
│   ├── index.ts                   # 公开入口：导出 defaults.ts 绑定后的默认类与全部类型
│   ├── system-prompt.ts           # <mcp_tool_catalog> 片段（继续由 services/reminder 注入）
│   └── types.ts                   # 汇总导出 core/types.ts + Agent 集成类型
```

---

## 2.2 设计决策表

| 决策项 | 选择 | 理由 | 放弃的选项 | 代价 |
| --- | --- | --- | --- | --- |
| 拆包方式 | 方案 A：留在本包内升级 + 解耦 `src/mcp/core/` | 纯协议代码不足 1,000 行且仅有 `ohbaby-agent` 一个消费者，避免过早承担 6 包发布和构建复杂度 | 立刻新建 `packages/ohbaby-mcp` | `@modelcontextprotocol/client` 仍列在 `ohbaby-agent` 的 `dependencies` 中 |
| SDK 升级与协议协商 | 切到 `@modelcontextprotocol/client@^2.4.0`，默认 `versionNegotiation: { mode: "auto", probe: { timeoutMs: Math.min(5_000, Math.max(1, Math.floor(timeout / 2))) } }`，整次 `connect()` 外层共用单一总截止时间（`deadline = performance.now() + timeout`）；配置可选支持 `protocol?: "auto" \| "2026-07-28" \| "legacy"` | 既能原生使用 `2026-07-28` 新协议，又不会破坏 `firecrawl-mcp@3.42.0`、`@playwright/mcp` 等存量 Legacy 服务；外层总截止时间防止 SDK 对探测与握手分别重新计时导致超标，`floor(timeout / 2)` 保证小超时下仍留一半预算给握手 | 锁死只支持 `2026-07-28`（实测直接破坏 `firecrawl-mcp`）；继续停在 v1；跟随 SDK 默认 `legacy`（升级后实际仍跑老协议，且只支持新协议的服务会连不上）；按传输分别设默认值；只靠 SDK 单步 `timeout`（总耗时会超标） | `auto` 模式下每个 stdio 服务每次连接都会多启动一次临时探测进程（新老服务都一样，SDK 原文 “one extra spawn per connect”）；需对 HTTP 探测阶段静默超时加一次 legacy 回退兜底 |
| 废弃传输处理 | 彻底删除 `type: "sse"` 与 `SSEClientTransport`，并对历史旧 `sse` 条目做**逐条隔离（方案 A）**：先合并全局与项目原始条目再逐条校验，旧 `sse` 不拖死其他 MCP；`writer.ts` 允许改/删历史 `sse` 条目不锁死设置 API；`settings-errors.ts` 放行明确迁移提示 | Streamable HTTP 自 2025-03-26 起取代旧 HTTP+SSE，MCP 在 2026-07-28 正式弃用该旧传输，`opencode`/`pi`/`deepseek-harness` 均已删除；同时借鉴 `pi`/`opencode`/`ZCode` 的逐条隔离做法，避免全局一个旧条目让全部工作区 MCP 瘫痪或锁死设置 API | 继续保留 `sse` 仅标 deprecated；整文件直接校验拒绝（会拖死同文件/跨工作区所有 MCP 并锁死设置 API）；或在 Web UI 新增旧 SSE 专属编辑卡片（违背 KISS） | 极少数仍配着 2024 年旧 SSE 端点的条目会在状态中标 `failed`，需更换为服务商提供的 Streamable HTTP 地址或用 `mcp-remote` 桥接（**半不可逆**，见 §2.6） |
| 变更通知适配 | 改用 SDK v2 `Client` 构造项 `listChanged.tools`（`autoRefresh: false, debounceMs: 0, onChanged`） | SDK 自动按纪元分流：Modern Era 开 `subscriptions/listen`，Legacy Era 听 `notifications/tools/list_changed` | 手动按 `getProtocolEra()` 分叉实现两套监听 | 回调需要在 `Client` 构造时传入，而不是 `connect()` 之后再注册，需微调 `McpClient` 构造顺序 |
| 工具列表缓存策略 | `client.listTools(..., { timeout, cacheMode: "refresh" })`：每次都向服务端拉取，并把结果写回 SDK 缓存 | 刷新时一定拿到最新列表；稳定刷新后 SDK 缓存提供工具定义，用于 `outputSchema` 校验与 `Mcp-Param-*` 请求头。SDK 在分页期间收到失效通知时会跳过该轮写回，调用继续遵循 SDK 的缓存行为 | `bypass`（不写缓存，`outputSchema` 校验静默失效；`opencode` 靠每次 `callTool` 自传 `toolDefinition` 弥补，需额外代码）；默认 `use`（正常也不会读旧，但不如显式刷新直观） | 无；只改一个参数值 |
| `core/` 解耦与单例池归属 | `core/` 仅保留纯实例类与 `core/errors.ts`（零 `../` 越界）；默认依赖装配与唯一静态实例池（`getInstance` / `getGlobalInstance` / `disposeAll` / `resetInstancesForTest`）统一收敛在 `src/mcp/defaults.ts` 并由 `src/mcp/index.ts` 导出；将仓库内 9 处直引 `core/*` 的调用方统一切换到 `src/mcp/index.js` | 彻底剪断 4 处业务反向依赖与 3 处配置类型引用，并避免 `core/manager.ts` 与外层包装器各自持有一份静态 `instances` 池导致 `disposeAll()` 失效 | 保留双份静态池，或允许内部代码绕过 `index.ts` 直引 `core/*` | 需要同步修改 9 个既有文件（2 个生产 + 7 个测试）的 import 路径 |
| 可选 `protocol` 跨包契约 | 端到端纳入 `config/mcp/types.ts`、`writer.ts`、`ohbaby-sdk/src/contract/settings.ts` 与 `ohbaby-server/src/app/openapi.ts`（可选字段，省略默认 `"auto"`）；`apps/ohbaby-web` 本轮不加新表单项 | 避免 `writer.ts:projectServer()` 展开 `...common` 时静默透出未声明字段，并确保 OpenAPI `additionalProperties: false` 与读写接口一致 | 仅改 `config/mcp/types.ts` 而在 `projectServer()` 手工剥离 | 跨包小改动（4 处类型/schema 同步），升级方向完全向后兼容（若未来降级回旧版代码，须先移除 `protocol` 字段以通过旧版 `.strict()` 校验） |
| `metadata.instructions` | 保持仅读取存储在 `McpServerMetadata`，不注入上下文 | 保护 Prompt Cache 前缀命中、控制上下文 token、守住防提示词注入边界 | 拼进系统提示词或 `<system-reminder>` | 个别依赖 `instructions` 指导调用的 MCP 服务暂不自动透出说明文本 |

---

## 2.3 分阶段实施

> 以下 3 个 Stage 均属于 `improve-1` 同一轮次，按顺序纵向推进，每个 Stage 完成后都应保持 `typecheck` 与相关测试全绿。

### Stage 1：移除废弃 `sse` 传输、收口跨包契约并做历史条目逐条隔离

- **目标**：彻底清除 `sse` 传输类型和 `SSEClientTransport`，统一全工作区 MCP 传输枚举为 `stdio`、`http`、`http_streamable`；同时将历史 `type: "sse"` 条目的失败范围隔离在单条目内，不拖死同文件或其他工作区 MCP，也不锁死全局设置 API。
- **改动文件清单**：
  - `packages/ohbaby-sdk/src/contract/settings.ts`（从 `UiSettingsMcpTransport` 移除 `"sse"`）
  - `packages/ohbaby-agent/src/config/mcp/types.ts`（移除 `McpSseConfigSchema`、`McpSseConfig`；在单条目 `McpServerConfigSchema` 校验阶段对 `type === "sse"` 返回包含「旧 SSE 传输已移除，请更换为服务商提供的 Streamable HTTP 地址（或用 `mcp-remote` 桥接）」的明确错误）
  - `packages/ohbaby-agent/src/config/mcp/loaders.ts`（拆开「顶层 JSON / `mcpServers` 对象结构校验」与「单条目校验」：`loadMcpConfigWithOrigins` 先按文件校验普通条目，再合并全局与项目配置并保留原有顺序。项目同名条目仍覆盖全局，仅生效的历史 SSE 条目形成诊断；仅对已废弃的历史 `type: "sse"` 条目做逐条隔离——若 `enabled === false` 记入 `unsupportedServers` 为 `disabled` 跳过，若启用则记入 `unsupportedServers` 为 `failed` 并附**文件路径 + 条目名 + 迁移指引**，不中断其他正常条目的加载；其他普通格式错误如缺 `command` / 非法 `url` 仍维持既有 `McpConfigValidationError` 报错语义，避免掩盖真实配置拼写错误；严格单文件校验接口 `validateMcpConfig` 仍拒绝 `type: "sse"` 并带明确迁移错误）
  - `packages/ohbaby-agent/src/mcp/core/manager.ts` 与 `packages/ohbaby-agent/src/services/settings/reader.ts`（`manager.ts` 接住 `loadConfig` 返回的 `unsupportedServers`：已禁用旧 `sse` 记为 `disabled` 状态，启用旧 `sse` 仅该条记为 `failed` 状态并触发 `onError`，其余正常服务器与插件服务器照常连接；`mergePluginServers()` 将 `unsupportedServers` 中占用的手动服务器名同样视作手动配置占位，防止同名插件意外覆盖；`getUnsupportedServerDetails()` 透出 `unsupportedServers` 里的隔离条目状态与来源，使 `services/settings/reader.ts` 组装 `/v1/settings/mcp/status` 时能稳定展示该旧条目的 `failed` / `disabled` 状态与迁移提示）
  - `packages/ohbaby-agent/src/config/mcp/writer.ts`（`McpServerPatchSchema` 移除 `"sse"` 并对提交 `transport === "sse"` 发出带专用标记的自定义 issue，禁止新写或改为 `sse`；`readGlobal()` 容忍磁盘残留的历史 `type: "sse"` 条目：`GET` 列表过滤旧 `sse` 不让整页报 400；`PUT` 仅校验本次写入的目标条目（`McpServerConfigSchema`），写回时保留同文件里未触碰的其他原始历史 `sse` 条目，避免多条旧 `sse` 并存或修改同文件正常条目时因整文件 `validateMcpConfig` 再次锁死；`DELETE` 直接删除目标键并保留未触碰的原始条目；`globalMcpOverriddenIn()` 读取项目配置时同样容忍无关旧 `sse` 条目，避免覆盖检测被误吞）
  - `packages/ohbaby-agent/src/config/mcp/index.ts`、`packages/ohbaby-agent/src/config/index.ts`、`packages/ohbaby-agent/src/index.ts`（移除 `McpSseConfigSchema`、`McpSseConfig` 导出）
  - `packages/ohbaby-agent/src/mcp/core/transport.ts`（删除 `SSEClientTransport` 导入与分支）
  - `packages/ohbaby-server/src/app/openapi.ts`（从 `mcpFields.transport.enum` 移除 `"sse"`）
  - `packages/ohbaby-server/src/protocols/web/routes/settings-errors.ts`（按 `McpServerPatchSchema` 发出的废弃 `sse` 专用标记，映射为固定的脱敏迁移文案——不回显用户原始输入——防止提交 `transport: "sse"` 时只返回 `"Must be one of: ..."` 或 `"Is not valid"`）
  - `apps/ohbaby-web/src/ui/settings/mcp/mcp-rows.ts`（移除 `sse` 传输标签。设置状态响应以可选 `unsupportedTransport: true` 标识历史条目，沿用设置页面的失败原因展示；全局配置列表仍只返回合法条目）
  - 相关配置、管理器、全局设置 API 与传输单元测试（补充逐条隔离、禁用旧 `sse`、项目同名覆盖全局旧 `sse`、全局设置 API 改/删不锁死与迁移文案透出用例）
  - `docs/config/mcp/{goals-duty,architecture,data-model,dfd-interface,test}.md`（同步清理 `sse` 描述并补记逐条隔离语义）
- **完成定义（DoD）**：
  - 生产源代码和公开契约无 `SSEClientTransport`、`McpSseConfigSchema`、`McpSseConfig` 残留，MCP 传输枚举中不再包含 `"sse"`。
  - 全局配置存在单个旧 `type: "sse"` 条目时：同文件其他正常 MCP、项目配置与插件 MCP 照常工作；若项目配置用同名合法条目覆盖全局旧 `sse`，覆盖生效且不报错；`enabled: false` 的旧 `sse` 不报启动错误；启用的旧 `sse` 仅该条呈 `failed` 状态并提示文件路径、条目名与换成服务商 Streamable HTTP 地址。
  - 全局设置 API（`GET/PUT/DELETE /v1/settings/mcp/servers`）在磁盘存在历史 `type: "sse"` 条目时不锁死，可正常列举有效条目、覆盖迁移或删除旧条目；提交 `transport: "sse"` 返回 400 且携带清晰迁移提示（非 `"Is not valid"`）。
  - `pnpm run typecheck` 及受影响单测通过。

### Stage 2：升级 `@modelcontextprotocol/client@^2.4.0` 与双纪元协议适配

- **目标**：卸载 `@modelcontextprotocol/sdk` v1，切换至官方 SDK v2 客户端（测试侧接入 `@modelcontextprotocol/server@^2.4.0`），跑通 `2026-07-28` 与 Legacy 双纪元自动协商、统一 `listChanged` 通知与错误映射。
- **改动文件清单**：
  - `package.json`、`packages/ohbaby-agent/package.json`、`pnpm-lock.yaml`（依赖切换：`@modelcontextprotocol/client@^2.4.0` 进 `packages/ohbaby-agent` 的 `dependencies`；`@modelcontextprotocol/server@^2.4.0` 同时加进根 `package.json` 与 `packages/ohbaby-agent/package.json` 的 `devDependencies` 以覆盖根 `tests/smoke/`；彻底移除 `@modelcontextprotocol/sdk`；若 `workspace-mcp-scope.integration.test.ts` 保留 Node `http.createServer` 写法则按需加 `@modelcontextprotocol/node` devDep，或改用 Web Standard Request/Response 适配）
  - `packages/ohbaby-agent/src/config/mcp/types.ts`、`packages/ohbaby-agent/src/config/mcp/writer.ts`、`packages/ohbaby-sdk/src/contract/settings.ts`、`packages/ohbaby-server/src/app/openapi.ts`（端到端补充可选 `protocol?: "auto" | "2026-07-28" | "legacy"` 字段；省略时默认 `"auto"`，升级方向向后兼容，降级回滚前若配置已写该字段须先移除）
  - `packages/ohbaby-agent/src/mcp/core/transport.ts`（切换导入路径为 `@modelcontextprotocol/client` 与 `@modelcontextprotocol/client/stdio`）
  - `packages/ohbaby-agent/src/mcp/core/client.ts`（切换 `Client` 导入、接入 `versionNegotiation` 与 `probe.timeoutMs = Math.min(5_000, Math.max(1, Math.floor(timeout / 2)))`、在 `connect()` 外层套统一单一截止时间 `deadline = performance.now() + timeout` 并在超限时立即清理关闭、把 HTTP 的一次 legacy 回退严格限定在探测阶段超时（`SdkErrorCode.RequestTimeout` 且消息匹配探测超时，排除 `initialize` 超时；stdio 不加，由 SDK 原生机制处理）、通过构造项 `listChanged.tools` 监听双纪元变更、`listTools` 显式传 `cacheMode: "refresh"`、删除自写的 `collectPaginated` / `listParams` 分页循环（`listTools` / `listResources` / `listPrompts` 均改为一次不带 `cursor` 的调用，由 SDK 拉完全部页；只有这条路径会写 SDK 缓存，`refresh` 才能生效）、在 `McpServerMetadata` 记录 `protocolEra` 与 `protocolVersion`、将 `callTool` 切换为 SDK v2 的 2 参数 `callTool(request, options)` 签名（不传 `toolDefinition`，由 SDK 缓存提供工具定义）、适配 `ProtocolError` / `SdkError` / `SdkHttpError` 错误包装）
  - `packages/ohbaby-agent/src/mcp/types.ts`（更新 `McpSdkClient` 与 `McpServerMetadata` 类型定义以匹配 SDK v2，其中 `cacheMode` 为 `"use" | "refresh" | "bypass"`；将 `McpCallToolResult.structuredContent` 从 `Record<string, unknown>` 放宽为 `unknown`，适配 `2026-07-28` 任意 JSON 返回值）
  - `packages/ohbaby-agent/src/mcp/integration/tool-adapter.ts`（将 `transformMcpResult()` 中的 `if (result.structuredContent)` 改为 `if (result.structuredContent !== undefined)`，避免吞掉合法的 `0`、`false`、`""`、`null`）
  - 既有测试与夹具迁移：
    - `packages/ohbaby-agent/src/mcp/client.integration.test.ts`（从 `@modelcontextprotocol/client` / `@modelcontextprotocol/server` 导入 `InMemoryTransport` 与 `McpServer`（`serveStdio` 从 `@modelcontextprotocol/server/stdio` 子路径导入）；用 `serveStdio(() => server, { transport })` 测 Modern Era `2026-07-28`，用 `server.connect(transport)` 测 Legacy Era `2025-11-25`；**同时补充一条本地回环真实 Streamable HTTP 现代集成用例（T13）**，用 `node:http` + `createMcpHandler` 起本地服务、经 `src/mcp/index.js` 默认入口验证自定义 `headers`、`2026-07-28` 协商、工具调用与现代变更订阅；现有非空 Zod v3 工具参数改用 `@modelcontextprotocol/server` 的 `fromJsonSchema()`）
    - `packages/ohbaby-agent/src/mcp/__tests__/{client,client-version,transport}.unit.test.ts`（同步 2 参数 `callTool` 断言、迁移 `vi.doMock` 路径至 `@modelcontextprotocol/client`、将 `transport.unit.test.ts` 的 `_serverParams` 私有字段读取替换为稳定断言）
    - `packages/ohbaby-agent/src/adapters/workspace-mcp-scope.integration.test.ts`（迁移 `McpServer` 与 HTTP 服务端传输：替代 v1 已移除的 `StreamableHTTPServerTransport`，改用 `WebStandardStreamableHTTPServerTransport` / `createMcpHandler` 或 `@modelcontextprotocol/node` 的 `NodeStreamableHTTPServerTransport`；现有非空 Zod v3 参数改用 `fromJsonSchema()`）
    - `packages/ohbaby-agent/src/adapters/default-config-startup.integration.test.ts`（子进程脚本 `require.resolve` 改为 `@modelcontextprotocol/server` 与 `@modelcontextprotocol/server/stdio`）
    - `tests/smoke/real-cache-harness.ts`（`InMemoryTransport` / `McpServer` 切换到 `@modelcontextprotocol/server`）
    - `tests/smoke/mcp-firecrawl-real.smoke.test.ts`（默认锁定 `firecrawl-mcp@3.42.0` 并支持 `OHBABY_MCP_FIRECRAWL_PACKAGE` 环境变量覆盖，连接后显式断言 `getServerMetadata().protocolEra === "legacy"`）
    - `packages/ohbaby-server/src/app/settings-global.integration.test.ts`（该用例验证的是重连启动次数，与协议协商无关：在其测试配置中固定写 `protocol: "legacy"`，原有计数断言保持不变；双纪元协商由 T3–T6 与 T13 覆盖）
- **完成定义（DoD）**：
  - `package.json`、`packages/ohbaby-agent/package.json` 与 `pnpm-lock.yaml` 不再直接依赖 `@modelcontextprotocol/sdk` v1，全仓无 `@modelcontextprotocol/sdk` 导入残留。
  - 真实 `InMemoryTransport` 集成测试同时验证 `2026-07-28`（`serveStdio` + `server/discover` + `subscriptions/listen`）与 `2025-11-25`（`server.connect` + `initialize` + `notifications/tools/list_changed`）均能成功连接、发现工具、调用工具与触发刷新；本地真实 Streamable HTTP 现代用例（T13）通过。
  - 真实 `firecrawl-mcp@3.42.0` 冒烟测试可正常通过并断言 `protocolEra === "legacy"`（当提供 `FIRECRAWL_API_KEY` 时）。

### Stage 3：`src/mcp/core/` 准拆包解耦与边界守卫

- **提交时机**：Stage 1、2 提交且全部测试通过后再单独提交，优先单独开 PR。这样 SDK 升级出问题时可以单独回滚，不会和解耦改动搅在一起。
- **目标**：剪断 `src/mcp/core/` 指向 `ohbaby-agent` 其他业务目录的 4 处业务反向依赖，以及 `transport.ts:5`、`client.ts:3`、`manager.ts:1` 这 3 处 `import type { McpServerConfig } from "../../config/index.js"`，使 `src/mcp/core/` 仅依赖 `./*`、`node:*` 与 `@modelcontextprotocol/client*`（零 `../` 越界），统一默认装配与单一静态实例池，并建立自动化导入边界守卫测试。
- **改动文件清单**：
  - `packages/ohbaby-agent/src/mcp/core/types.ts`（新增：承接纯协议与连接层类型，并定义 core 自己的 `McpCoreServerConfig`，取代对 `config/index.ts` 中 `McpServerConfig` 的引用；不引用 `core/tool-scheduler` 或 `config/mcp/loaders.ts`。`defaults.ts` 把业务配置传给 core 时由 TypeScript 结构类型检查兜住两边字段漂移。同时定义 `McpCoreConfigWithOrigins`（完整保留 Stage 1 的 `unsupportedServers` 逐条隔离结果，按名称记录启用状态与迁移说明，来源沿用 `origins`）、`McpCoreConfigOrigin` 与泛型选项 `McpCoreManagerOptions<TTool>`，让 `core/manager.ts` 不再需要 `McpTool`、`McpManagerOptions` 和 `loaders.ts` 的类型）
  - `packages/ohbaby-agent/src/mcp/core/errors.ts`（迁入：承接 `McpConnectionError`、`McpToolDiscoveryError`、`McpToolExecutionError` 纯错误类；原 `src/mcp/errors.ts` 保留为向后兼容 re-export）
  - `packages/ohbaby-agent/src/mcp/core/transport.ts`（`createTransport` 接受可选 `resolveEnv` 注入函数；`core` 默认仅过滤 `config.env`，不再 import `utils/network-proxy/child-environment.ts`）
  - `packages/ohbaby-agent/src/mcp/core/client.ts`（`McpClientOptions` 接受 `clientInfo?: { name: string; version: string }`，改为相对 `./errors.js` 导入，不再 import `package-version.ts`）
  - `packages/ohbaby-agent/src/mcp/core/manager.ts`（移除对 `integration/tool-adapter.ts`、`config/mcp/loaders.ts`、`paths/index.ts` 的硬编码 import，也不再持有耦合全局路径的静态 `instances` 池；改为泛型 `McpManager<TTool>`，仅保留接收 `loadConfig`、`createClient`、`adaptTool`、`onError` 注入的纯实例类，并完整延续 Stage 1 对 `unsupportedServers` 的状态登记、插件占位保护与 `getUnsupportedServerDetails()` 透出；`getAllTools()` 返回 `readonly TTool[]`，core 只收集适配结果，不认识 `Tool` / `McpTool`）
  - `packages/ohbaby-agent/src/mcp/defaults.ts`（新增：统一封装 `ohbaby-agent` 默认装配绑定——代理 env、包版本号、全局+项目配置加载、`adaptMcpTool`——并作为唯一归属持有工作区/全局静态实例注册表 `getInstance` / `getGlobalInstance` / `disposeAll` / `resetInstancesForTest`）
  - `packages/ohbaby-agent/src/mcp/index.ts` 与 `packages/ohbaby-agent/src/mcp/types.ts`（`index.ts` 导出 `defaults.ts` 绑定后的 `createTransport`、`McpClient`、`McpManager` 及全部既有符号；`types.ts` re-export `core/types.ts` 并补充 Agent 集成类型 `McpTool`、`McpManagerOptions`；`defaults.ts` 导出的默认 `McpManager` 固定为 `McpManager<McpTool>`，外部调用方写法不变）
  - 统一切换 9 处直引 `src/mcp/core/*` 的调用方至 `src/mcp/index.js`（或 `ohbaby-agent` 包导出）：
    - 生产代码：`packages/ohbaby-agent/src/adapters/ui-inprocess.ts`、`packages/ohbaby-agent/src/services/settings/reader.ts`
    - 测试代码：`tests/integration/network-proxy/child-routing.integration.test.ts`、`tests/smoke/mcp-firecrawl-real.smoke.test.ts`、`packages/ohbaby-server/src/app/settings-global.integration.test.ts`、`packages/ohbaby-server/src/app/settings-read.integration.test.ts`、`packages/ohbaby-agent/src/adapters/default-config-startup.integration.test.ts`、`packages/ohbaby-agent/src/adapters/settings-refresh.integration.test.ts`、`packages/ohbaby-agent/src/adapters/workspace-mcp-scope.integration.test.ts`
  - `packages/ohbaby-agent/src/mcp/__tests__/core-import-boundary.unit.test.ts`（新增：扫描 `src/mcp/core/*.ts`，严格只允许相对 `./`、`node:` 与 `@modelcontextprotocol/client*`，禁止任何 `../` 越界导入与 `ohbaby-*` 导入；同时将 `client-version.unit.test.ts` 调整为验证 `src/mcp/index.ts` 的默认 `clientInfo` 装配）
- **完成定义（DoD）**：
  - `core-import-boundary.unit.test.ts` 通过，确认 `src/mcp/core/` 实现零 `../` 与零业务反向依赖。
  - 全仓不存在绕过 `src/mcp/index.ts` 获取默认单例池的调用，无双池分裂风险。
  - `packages/ohbaby-agent`、`packages/ohbaby-server`、`packages/ohbaby-cli`、`apps/ohbaby-web` 全量构建、lint、typecheck 与既有 MCP / proxy / settings 回归测试全部通过。
  - 既有 `docs/mcp/`、`docs/mcp/v2/`、`docs/config/mcp/` 与实现保持一致。

---

## 2.4 按包/目录的改动面

| 包 / 目录 | 新增 | 修改 | 删除 | 说明 |
| --- | --- | --- | --- | --- |
| 根 `package.json` & `pnpm-lock.yaml` | devDep `@modelcontextprotocol/server@^2.4.0` | 移除 `@modelcontextprotocol/sdk` devDep | — | 统一依赖树到 SDK v2 并覆盖根 `tests/smoke/` |
| `packages/ohbaby-sdk/src/contract/` | — | `settings.ts` | — | 移除 `"sse"`，补可选 `protocol` 字段 |
| `packages/ohbaby-agent/package.json` | — | 替换为 `@modelcontextprotocol/client@^2.4.0` + devDep `@modelcontextprotocol/server@^2.4.0`（按需加 `@modelcontextprotocol/node` devDep） | — | 生产只带客户端包 |
| `packages/ohbaby-agent/src/config/mcp/` | — | `types.ts`、`loaders.ts`、`writer.ts`、`index.ts`、测试 | 移除 `McpSseConfigSchema` / `McpSseConfig` | 收口传输类型 + 历史 `sse` 逐条隔离与不锁死读写 + 可选 `protocol` |
| `packages/ohbaby-agent/src/mcp/core/` | `types.ts`、`errors.ts`（迁入） | `transport.ts`、`client.ts`、`manager.ts` | 移除 `SSEClientTransport` 分支与内置全局单例池 | 升级 SDK v2 + 剪断 4 处业务反向依赖与 3 处配置类型引用，零 `../` 越界 |
| `packages/ohbaby-agent/src/mcp/` | `defaults.ts`、`__tests__/core-import-boundary.unit.test.ts` | `errors.ts`（改 re-export）、`index.ts`、`types.ts`、`integration/tool-adapter.ts`（仅修 `structuredContent !== undefined`）、`client.integration.test.ts`、单测 | — | 唯一默认装配与单例池，对外签名兼容，适配任意 JSON `structuredContent` |
| `packages/ohbaby-agent/src/{adapters,services,config,index}` | — | `adapters/ui-inprocess.ts`、`services/settings/reader.ts`、`config/index.ts`、`index.ts` 及 3 个 adapter 集成测试 | — | 改走 `src/mcp/index.js`，同步 SDK v2 测试与导出面 |
| `packages/ohbaby-server/src/` | — | `app/openapi.ts`、`protocols/web/routes/settings-errors.ts`、`app/settings-{global,read}.integration.test.ts` | — | OpenAPI 枚举同步移除 `"sse"` 并加 `protocol`，`settings-errors.ts` 保留 `sse` 迁移提示，测试改走 `ohbaby-agent` 入口与适配 `auto` 探测计数 |
| `apps/ohbaby-web/src/ui/settings/mcp/` | — | `mcp-rows.ts` | — | 移除 `sse` 显示标签 |
| `tests/` | — | `integration/network-proxy/child-routing.integration.test.ts`、`smoke/mcp-firecrawl-real.smoke.test.ts`、`smoke/real-cache-harness.ts` | — | 改走 `src/mcp/index.js` 与 SDK v2 服务端夹具 |
| `docs/config/mcp/` | — | `{goals-duty,architecture,data-model,dfd-interface,test}.md` | — | 同步移除 `sse` 说明 |

---

## 2.5 API / 协议 / 迁移与兼容

1. **老配置文件 `settings.json` 兼容性**：
   - 现有 `stdio`、`http`、`http_streamable` 配置文件格式完全兼容；常规无启动副作用的服务在默认 `auto` 模式下无需手工改动（含用户的 `~/.ohbaby/mcp/settings.json` 中的 `firecrawl-mcp`）。对启动即有副作用（占固定端口、锁文件、开浏览器）或冷启动极慢的 stdio 服务，可按需配置 `protocol: "legacy"` 跳过探测。
   - 新增的 `protocol` 字段对升级过程严格可选（默认 `"auto"`），不影响既有 JSON 文件。**注意降级方向**：旧版本 `config/mcp/types.ts` 的 Zod Schema 均开启了 `.strict()`，一旦新版配置文件保存过 `protocol` 字段，回滚/降级代码前必须先恢复旧配置文件或移除 `protocol` 字段，否则旧版严格校验会以 `unrecognized_keys` 拒绝加载。
   - 若用户旧配置仍残留 `type: "sse"` 条目，采用**逐条隔离**而非整文件拒绝：全局与项目先各自严格校验普通条目，再按项目优先合并。项目同名合法条目可以覆盖全局旧 `sse`。若该条 `enabled: false`，归为 `disabled` 不打扰；若启用，仅该条进入 `failed` 状态，提示携带**配置文件路径 + 条目名**，并明确告知旧 SSE 传输已由 MCP `2026-07-28` 正式弃用，本次由 ohbaby 移除，需**更换为服务商提供的 Streamable HTTP 地址**（不要只把 `type` 改成 `http` 却沿用旧 `/sse` 地址）或改用 `mcp-remote` 桥接，绝不拖死同文件或其他工作区的正常 MCP。全局设置 API（`GET/PUT/DELETE`）容忍磁盘上既有旧 `sse` 条目以防锁死（可正常列出有效条目、覆盖迁移或删除该条目），同时拒绝新写入 `transport: "sse"` 并在 `settings-errors.ts` 中放行明确迁移提示。
2. **SDK v2 `auto` 协商总超时与边缘兼容策略**：
   - **单一总截止时间（Single Total Deadline）**：SDK `2.4.0` 在 `connect()` 中会对探测、传统 `initialize` 握手和现代 `listChanged` 监听分别按完整 `options.timeout` 重新计时，可能导致总耗时超过 `config.timeout`。因此 `McpClient.connect()` 在入口记录 `deadline = performance.now() + config.timeout`，并在外层套统一的总超时守卫（参考 `ZCode` / `deepseek-harness`）：探测、传统握手、现代监听和首次工具发现共用该截止时间。到期取消连接并禁止发布连接状态或开始新尝试，同时关闭已创建的客户端和传输。失败及时返回，底层子进程退出可能还需等待操作系统完成回收。
   - **探测预算分配**：`auto` 模式下 `probe.timeoutMs` 固定取 `Math.min(5_000, Math.max(1, Math.floor(config.timeout / 2)))`（参考 `ZCode`）：默认 `10_000` ms 时仍为 `5_000` ms，而在 `config.timeout` 较小时至少留出一半时间给后续 `initialize` 握手或 HTTP 回退，避免探测一把吃干全部预算。
   - **HTTP 探测超时兜底**：若 `mode === "auto"` 首次连接失败，**仅当同时满足** (1) 属于 `SdkError` 且 `error.code === SdkErrorCode.RequestTimeout`、(2) 错误消息表明超时发生在**探测阶段**（`error.message.startsWith("Version negotiation probe timed out")`——区分于 `initialize` 超时的 `"Request timed out"`，绝不对已经进入老协议却超时失败的 `initialize` 二次重试）、(3) `remaining = deadline - performance.now() > 0` 时，才关闭失败的连接，新建 `Client` 与 `StreamableHTTPClientTransport`（transport 启动后不能再次启动），在关闭后重新计算剩余时间，再以 `protocol: "legacy"` 重试一次（同时仍受同一外层 `deadline` 约束）。`SdkHttpError`（如 401 / 403 / 500）、`initialize` 超时与网络连接错误一律直接报错、不重试。代价：连上但从不回应的 HTTP 服务，报错时间会延长到整段 `config.timeout`（但不会超过 `config.timeout`）。
   - **Stdio 不写兜底**：`ohbaby-agent` 使用 SDK 原生 `StdioClientTransport`，SDK 会另起临时进程探测，探测超时或进程被未知请求吓退都自动判为 legacy；整个过程仍受外层 `deadline` 约束。未来若改用自写 stdio 传输（如做进程树治理），再参考 `opencode` 补回 `ConnectionClosed` / `EraNegotiationFailed` 的 legacy 重试。
3. **对外导出兼容性**：
   - 保持 `ohbaby-agent` 入口导出的 `McpClient`、`McpManager`、`createTransport` 的无参/默认构造与静态注册表用法不变（由 `src/mcp/defaults.ts` 统一绑定默认依赖并经 `src/mcp/index.ts` 导出）；同时允许纯底座调用方通过 `options` 覆盖注入。仓库内既有 9 处直引 `src/mcp/core/*` 的文件在 Stage 3 统一切换到 `src/mcp/index.js`（或包入口）。
   - 移除 `McpSseConfig` 与 `McpSseConfigSchema`。直接注入自定义 `McpSdkClient` 的调用方需要用 v2 的 `callTool(request, options?)`，并按构造选项处理工具变更。
4. **SDK v2 错误与调用契约**：
   - `callTool` 改用 SDK v2 的 `sdkClient.callTool(request, options)` 或兼容封装，确保超时与 `AbortSignal` 行为不变；`isError: true` 继续转换为 `McpToolExecutionError`（保留非枚举 `metadata`）。
   - `McpCallToolResult.structuredContent` 放宽为 `unknown`（兼容 Legacy 对象与 `2026-07-28` 任意 JSON 值），`transformMcpResult()` 用 `!== undefined` 保留 `0`、`false`、`""`、`null` 等假值结果。
   - SDK v2 抛出的 `ProtocolError`、`SdkError`、`SdkHttpError` 在连接与发现阶段继续包装为 `McpConnectionError` / `McpToolDiscoveryError`，上层错误展示无需改变。

---

## 2.6 风险与回滚

| 风险 | 影响 | 缓解措施 | 回滚方案 |
| --- | --- | --- | --- |
| 老 MCP Server 在 `auto` 探测时超时或退出进程 | 启动变慢、总耗时超标或误报连接失败 | 外层统一总截止时间（不超过 `config.timeout`）；`probe.timeoutMs` 限在 `Math.min(5_000, Math.max(1, Math.floor(timeout / 2)))`；HTTP 仅在探测阶段超时自动回退 `legacy`（不误重试 `initialize` 超时），stdio 由 SDK 原生机制判为 legacy；配置保留 `protocol: "legacy"` 逃生阀 | 单服务立即可配 `protocol: "legacy"` 绕过探测；整体可回退 Stage 2 commit（**注意**：若配置中已保存 `protocol` 字段，降级回滚代码前须先恢复旧配置或移除 `protocol` 字段，旧版 `.strict()` 校验才会通过） |
| `auto` 模式下每个 stdio 服务每次连接都会多启动一次临时探测进程（新老服务都一样，SDK 原文 “one extra spawn per connect”） | `npx` 类服务启动时间增加；启动即有副作用的服务（占固定端口、锁文件、开浏览器）可能与正式进程冲突；按启动次数断言的测试全部对不上 | 文档与配置说明写明 `protocol: "legacy"` 可跳过探测；`settings-global.integration.test.ts` 固定 `protocol: "legacy"` | 单服务配 `protocol: "legacy"`（若后续降级回滚到旧版代码，须先移除该字段以通过旧版 `.strict()` 校验） |
| 仍有极少数用户依赖 2024 年旧 SSE 远程服务（**半不可逆决策**） | 该旧条目升级后进入 `failed` 状态无法连接（不拖死其他正常 MCP，也不锁死全局设置 API） | 逐条隔离并在状态错误中给出文件路径、条目名与「换成服务商提供的 Streamable HTTP 地址或用 `mcp-remote` 桥接」提示；Stage 1 独立提交，便于必要时快速局部回退 | Stage 1 单独落地时可撤销该提交。SDK 升级后如需恢复旧传输，要么还原相应的 v1 代码和配置，要么使用 v2 SDK 仍提供的旧传输实现重新适配 |
| SDK v2 缓存里没有最新工具定义 | 刷新拿到旧列表，或 `callTool` 的 `outputSchema` 校验静默失效 | `listTools` 固定传 `cacheMode: "refresh"`；集成测试同时验证动态新增工具可见与 `outputSchema` 校验仍生效 | 检查单测即可提前拦截 |
| `core/` 解耦遗漏某条隐式依赖或破坏默认代理注入 | stdio MCP 丢失代理环境或意外泄露父进程 secret | Stage 3 保留 `src/mcp/index.ts` 默认绑定 `mergeChildProxyEnvironment`，并必跑 `tests/integration/network-proxy/child-routing.integration.test.ts` 与新增导入边界测试 | 回退 Stage 3 commit，不影响 Stage 1–2 |
| 服务端分页来回绕圈（A→B→A 号码牌循环） | 原先自写循环第二次见到同一游标立即报错；改由 SDK 拉全部页后，要拉满 64 页才抛 `ListPaginationExceeded` | 属于服务端 bug，最终仍会报错并包装为 `McpToolDiscoveryError`；04 有专项用例 | 无需回滚 |
| `transport.unit.test.ts` 依赖 SDK 内部私有属性 `_serverParams`，且测试侧存在 Zod v3/v4 混用与 stdio 启动计数断言 | 升级 SDK v2 后单测或既有集成测试误挂 | `transport.unit.test.ts` 改用稳定行为断言；`registerTool` 遇 Zod 跨主版本问题改用 `fromJsonSchema()`；`settings-global.integration.test.ts` 的手写 stdio fixture 显式指定 `protocol: "legacy"` 或调整计数断言 | 仅测试适配，无线上运行风险 |

---

## 2.7 与 00 边界对齐检查

- 方案 A（暂不物理拆包，先解耦 `src/mcp/core/`）：已落实在 Stage 3 与边界守卫测试。
- SDK 升 v2 + 兼容 v1 + 删除 `sse`：已落实在 Stage 1 与 Stage 2。
- 不注入 `metadata.instructions`、不动 `select_tools` / `<mcp_tool_catalog>`：已落实，全方案零改动 `integration/dynamic-tool-menu.ts`、`integration/mcp-tool-search.ts`、`system-prompt.ts` 与 `services/reminder/mcp-catalog.ts`。
- 不写“关键改动清单”：本文按确认整节省略。
- **关联目标模块文档（双向链接）**：本方案对应的模块级目标设计见 [docs/mcp/v2/README.md](../../../mcp/v2/README.md)（包含 [goals-duty.md](../../../mcp/v2/goals-duty.md)、[architecture.md](../../../mcp/v2/architecture.md)、[data-model.md](../../../mcp/v2/data-model.md)、[dfd-interface.md](../../../mcp/v2/dfd-interface.md)、[test.md](../../../mcp/v2/test.md)）。

---

## 2.8 不在本轮

以下事项明确切出本轮，登记为后续候选（须满足 `plan-code-improvement` 分轮判据或另立新议题后再启动）：

1. **物理拆出 `packages/ohbaby-mcp` 独立包**：触发条件为出现第二个独立运行时消费者（如独立 CLI/Web/SDK 工具直接复用 MCP 客户端）、引入内嵌 MCP Server，或 OAuth 2.1 落地使纯协议层体量显著增长。
2. **OAuth 2.1（PKCE / CIMD / 动态授权与凭证刷新锁）**：涉及凭证存储、桌面/CLI 交互登录与 `ohbaby-server` 路由，需单独规划。
3. **Elicitation（MRTR `input_required`）**：涉及运行中向用户弹窗提问，需与 `runtime/interaction-broker` 联合设计。
4. **`metadata.instructions` 按需披露或增量注入**：需在真实强需求出现后，结合安全扫描与上下文预算单独设计。
5. **`stdio` 进程树治理（Windows Job Object / 进程组清理）**：跨平台进程生命周期优化，适合归入宿主执行层演进。
6. **缓存探测结论以省掉重连时的额外进程**：SDK `connect()` 支持传入 `prior`（如 `{ kind: "legacy" }`）跳过探测；需要额外处理记录何时作废（如服务升级版本），等确有启动性能诉求再做。
7. **资源订阅、MCP Events（SEP-3415）与 Tasks 扩展**：当前无业务消费方。
