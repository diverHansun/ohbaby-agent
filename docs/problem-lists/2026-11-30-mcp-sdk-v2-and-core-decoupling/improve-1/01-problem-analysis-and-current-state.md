# 1. 问题基线与当前实施状态

> 时间口径：2026-11-30，基于分支 `codex/dual-workspace-files`、提交 `5fb4b187` 时的代码与文档现状。本文只诊断现状，不把目标方案写成现状。

---

## 1.1 问题陈述

1. **底层 MCP SDK 停留在 v1 维护分支，缺少 `2026-07-28` 协议支持与近期安全补丁**
   - `packages/ohbaby-agent/package.json` 与根目录 `package.json` 仍固定在 `@modelcontextprotocol/sdk@1.29.0`，最高仅支持 `2025-11-25` 协议。
   - 官方已将 v1 转入维护线，不会支持 `2026-07-28` 无状态协议（`server/discover`、`subscriptions/listen`、统一响应缓存与新错误体系），且 `1.29.0` 落后于 `1.31.0`/`2.2.0` 与 `1.32.0` 的安全修复版本。
2. **废弃的 `sse` 传输横跨 4 个工作区包，持续制造死代码与契约噪音**
   - MCP 规范自 `2025-03-26` 起已用 Streamable HTTP 取代 HTTP+SSE，`2026-07-28` 正式将其归类为 Deprecated。
   - 当前仓库仍在 `ohbaby-sdk`、`ohbaby-agent`（`config/mcp`、`mcp/core/transport.ts`、`index.ts`）、`ohbaby-server`（OpenAPI）与 `apps/ohbaby-web`（设置展示）四处维护 `"sse"` 枚举及 `SSEClientTransport`，且需在 `transport.ts` 里显式关闭 `@typescript-eslint/no-deprecated` 告警。
3. **`src/mcp/core/` 尚未与 `ohbaby-agent` 业务层解耦，存在 4 处业务反向依赖和 3 处配置类型引用**
   - 虽然 `src/mcp/` 在目录上区分了 `core/`（协议与连接管理）和 `integration/`（Agent 工具适配与渐进披露），但 `core/` 实际上直接 import 了代理环境工具、包版本读取器、`integration/tool-adapter.ts` 以及 `config/mcp/loaders.ts` + `paths/index.ts`。
   - 尤其是 `core/manager.ts` 反向引用 `integration/tool-adapter.ts`，把连接管理层与 `core/tool-scheduler`、`tool-admission` 绑死在一起，既不利于独立单测，也让未来按需抽出 `ohbaby-mcp` 叶子包时阻力偏大。
4. **既有模块文档 `docs/mcp/` 出现局部漂移**
   - `docs/mcp/architecture.md` 仍记录早期 `runtimePromptsProvider` 注入路径，而实际代码早已迁移至 `services/reminder/mcp-catalog.ts` 的 `<system-reminder>` 通道；`docs/mcp/data-model.md` 的旧工具命名示例（`filesystem_read_file`）与当前长度前缀编码（`mcp_s{len}_{enc}_t{len}_{enc}`）也不一致。

---

## 1.2 已确认的技术分界

依据 [00-discussion.md](00-discussion.md)，本轮保持 MCP 代码留在 `packages/ohbaby-agent` 内，但在目录内划清“零业务反向依赖的 `core/` 底座”与“面向 Agent 运行时的 `integration/` 适配层”：

```text
当前现状（存在反向边）：
  ohbaby-agent 业务模块（paths / utils/network-proxy / package-version / config/mcp/loaders）
        ▲                                      ▲
        │ (直接 import)                        │ (直接 import)
  src/mcp/core/{transport,client,manager}.ts ──┼──▶ src/mcp/integration/tool-adapter.ts
                                               │           │
                                               │           ▼
                                               │    core/tool-scheduler + tool-admission
                                               └─────────────────────────┘

本轮确立的边界（依赖只允许由上向下指）：
  ohbaby-agent 装配与集成层（src/mcp/index.ts + integration/* + adapters/ui-runtime/composition.ts）
        │  注入：resolveEnv / clientInfo / loadConfig / adaptTool
        ▼
  src/mcp/core/*（仅依赖纯类型、纯错误与 @modelcontextprotocol/client@^2.4.0）
```

---

## 1.3 `ohbaby-agent` MCP 与配置模块现状

### 1.3.1 goals-duty（目标与职责）

- **现状锚点**：`packages/ohbaby-agent/src/mcp/core/client.ts`、`packages/ohbaby-agent/src/mcp/core/manager.ts`、`packages/ohbaby-agent/src/mcp/integration/*`、`packages/ohbaby-agent/src/config/mcp/*`。
- **职责对照表**：

| 维度 | 既有文档（`docs/mcp/goals-duty.md`） | 当前代码实现 | Gap / 风险 |
| --- | --- | --- | --- |
| 传输协议支持 | 写明支持 Stdio 和 HTTP/SSE | `core/transport.ts` 支持 `stdio`、`http`/`http_streamable`、`sse` | `sse` 已废弃但仍贯穿 4 个包 |
| SDK 依赖 | 依赖 `@modelcontextprotocol/sdk` | 依赖 `@modelcontextprotocol/sdk@1.29.0` | 停留在 v1，不支持 `2026-07-28` |
| 非职责：不加载配置 | `docs/mcp/goals-duty.md` §三.1 声明 `mcp` 模块不负责配置加载 | `core/manager.ts:2-10, 78-85` 默认直接调用 `loadMcpConfigWithOrigins` 和 `paths/index.ts` | 文档声明与 `core/` 实际依赖存在灰色地带 |
| 渐进披露与安全边界 | 仅公告未加载本地工具名，原始 description 仅入 BM25 | `system-prompt.ts` + `services/reminder/mcp-catalog.ts` + `dynamic-tool-menu.ts` 严格执行 | 对齐良好；`metadata.instructions` 仅采集未注入，符合预期 |

### 1.3.2 architecture（架构与构造）

- **代码规模**：`packages/ohbaby-agent/src/mcp/` 含 11 个生产文件（2,344 行）和 11 个测试文件（2,992 行）；`packages/ohbaby-agent/src/config/mcp/` 含 4 个生产文件（527 行）和 3 个测试文件（619 行）。
- **4 处业务反向依赖锚点**：
  1. `packages/ohbaby-agent/src/mcp/core/transport.ts:1`：直接 `import { mergeChildProxyEnvironment } from "../../utils/network-proxy/child-environment.js"`。
  2. `packages/ohbaby-agent/src/mcp/core/client.ts:4`：直接 `import { getAgentPackageVersion } from "../../package-version.js"`。
  3. `packages/ohbaby-agent/src/mcp/core/manager.ts:12`：直接 `import { adaptMcpTool } from "../integration/tool-adapter.js"`，使 `core/` 反向依赖 `integration/` 与 `core/tool-scheduler`。
  4. `packages/ohbaby-agent/src/mcp/core/manager.ts:2-10`：直接 `import` `loadMcpConfigWithOrigins`（`config/mcp/loaders.ts`）以及 `isDefaultDirectory` / `resolveOhbabyHome`（`paths/index.ts`）。
- **3 处配置类型引用锚点**：`core/transport.ts:5`、`core/client.ts:3`、`core/manager.ts:1` 都是 `import type { McpServerConfig } from "../../config/index.js"`。它们只引类型、不产生运行时依赖，但同样越过了 `core/` 边界，拆包前要一并剪断。
- **SDK 集中度优势与直接调用现状**：全仓库生产代码中直接 import `@modelcontextprotocol/sdk` 的文件仅有 2 个（`src/mcp/core/transport.ts` 和 `src/mcp/core/client.ts`），其余上层代码全部通过 `src/mcp/types.ts` 定义的 `McpSdkClient`、`McpClientLike` 与 `McpTransport` 抽象交互，升级半径很小。但需注意当前共有 9 处内部代码与集成/冒烟测试绕过了 `src/mcp/index.ts`，直接 import `src/mcp/core/{client,manager}.js`（生产代码：`src/adapters/ui-inprocess.ts`、`src/services/settings/reader.ts`；测试：`tests/integration/network-proxy/child-routing.integration.test.ts`、`tests/smoke/mcp-firecrawl-real.smoke.test.ts`、`packages/ohbaby-server/src/app/settings-{global,read}.integration.test.ts`、`packages/ohbaby-agent/src/adapters/{default-config-startup,settings-refresh,workspace-mcp-scope}.integration.test.ts`），且 `core/manager.ts` 持有静态单例池 `instances`，解耦时必须一并收口，避免出现双单例池分裂或默认代理未注入。
- **文档漂移锚点**：`docs/mcp/architecture.md`（§2.3 Runtime Integration，v1 原文第 107 行）仍描述通过 `runtimePromptsProvider` 注入 MCP 公告文案；实际代码在 `packages/ohbaby-agent/src/adapters/ui-runtime/composition.ts:1136-1155` 通过 `createMcpCatalogReminderProvider` 接入 `services/reminder/` 管线。

### 1.3.3 data-model（数据模型）

- **配置模型**：`packages/ohbaby-agent/src/config/mcp/types.ts:112-182` 定义 `McpStdioConfigSchema`、`McpHttpConfigSchema`、`McpSseConfigSchema` 三者联合为 `McpServerConfigSchema`。目前无协议版本模式字段（如可选的 `protocol`）。
- **运行时类型**：`packages/ohbaby-agent/src/mcp/types.ts:1-7` 混合了纯协议类型（`McpToolDefinition`、`McpCallToolResult`、`McpServerMetadata`、`McpSdkClient`）与 Agent 集成类型（`McpTool extends Tool`、`McpManagerOptions` 依赖 `McpConfigWithOrigins`）。
- **与 SDK v2 的契合差异**：
  - `McpSdkClient`（`src/mcp/types.ts:183-233`）目前使用 v1 风格的 `callTool(request, resultSchema?, options?)` 和 `setNotificationHandler(schema, handler)`；在 SDK v2 中，`callTool` 收敛为 2 参数 `callTool(request, options?)`，`listChanged` 推荐通过 `Client` 构造项声明以自动兼容双纪元，且 `listTools` 新增 `cacheMode?: "use" | "refresh" | "bypass"` 选项。
  - `McpServerMetadata`（`src/mcp/types.ts:37-41`）目前只含 `capabilities`、`serverInfo`、`instructions`，没有记录当前协商出的协议纪元（`protocolEra`）或协议版本号（`protocolVersion`），不利于诊断与测试观测。
  - `McpCallToolResult.structuredContent`（`src/mcp/types.ts:115`）目前限制为 `Record<string, unknown>`，而 `2026-07-28`（SEP-2106）与 SDK v2 的 `CallToolResult` 将其放宽为 `unknown`（允许任意 JSON 值）；且 `src/mcp/integration/tool-adapter.ts:98` 使用真假值判断 `if (result.structuredContent)`，会静默丢弃合法的 `0`、`false`、`""` 与 `null`（下游 `core/context/tool-metadata-projection.ts:49` 已使用 `!== undefined`，不受影响）。

### 1.3.4 dfd-interface（数据流与接口）

- **连接与发现流**（`src/mcp/core/client.ts:90-118, 242-289`）：
  - `connect()` → `createSdkClient()` + `createTransport(config)` → `sdkClient.connect(transport, { timeout })` → `readServerMetadata()` → `registerToolChangeHandler()` → `refreshTools()`。
  - **v2 变更点 1（通知通道）**：当前 `registerToolChangeHandler` 仅监听 v1 `ToolListChangedNotificationSchema`；对 `2026-07-28` 服务端，不再主动推送未订阅的 `notifications/tools/list_changed`，必须通过 `subscriptions/listen` 订阅（SDK v2 的 `listChanged` 构造项会自动按纪元分流）。
  - **v2 变更点 2（列表缓存）**：SDK v2 客户端内置响应缓存，`callTool` 依赖其中的 `tools/list` 记录做 `outputSchema` 校验和 `2026-07-28` HTTP 下的 `Mcp-Param-*` 请求头镜像。SDK 默认缓存有效期为 0，收到 `list_changed` 时也会自行清除对应缓存，因此正常情况下不会读到旧列表；但若用 `cacheMode: "bypass"`，结果不写缓存，`outputSchema` 校验会静默失效，请求头镜像要先报错再重试。
  - **v2 变更点 3（`auto` 协商与总超时边界）**：SDK `2.4.0` 的 `Client._connectNegotiated()` 不维护统一总截止时间——`server/discover` 探测用 `probe.timeoutMs ?? options.timeout`，回退到 `_legacyHandshake()`（以及现代模式的 `listen()`）时又会传入未经扣减的完整 `options.timeout`，且 `options.signal` 不传给探测阶段，导致总耗时可超出 `config.timeout`。同时，在 `mode: "auto"` 下，HTTP 探测超时和 `initialize` 超时抛出的错误码同为 `SdkErrorCode.RequestTimeout`（仅错误消息分别为 `"Version negotiation probe timed out after ..."` 与 `"Request timed out"`）；对 SDK 原生 `StdioClientTransport`，探测超时或进程退出会自动判为 legacy。因此 `ohbaby-agent` 需要在 `connect()` 外层补统一总截止时间，并把 HTTP 的 `legacy` 重试严格限定在探测阶段超时。
- **动态上下文流**（验证无误，本轮不动）：
  - `composition.ts` → `admitMcpTools()` 过滤并剥离原始 `description` → 原始 `description` 仅入 `McpToolSearch`（BM25）→ 未加载工具名由 `services/reminder/mcp-catalog.ts` 生成 `<system-reminder>` 追加到消息尾部并锚定持久化 → 静态系统提示词保持不变。

### 1.3.5 use-case（用例）

- 核心用例：本地 stdio MCP 连接（如 `npx -y firecrawl-mcp`）、远程 Streamable HTTP MCP 连接、工具分页发现与按需加载、动态 `tools/list_changed` 刷新、资源/Prompt 只读读取、插件注册与设置页重连。
- **实测兼容性事实**（2026-11-30 核查 npm 最新包）：
  - `firecrawl-mcp@3.42.0`（CLI 默认 `modernProtocol = false`）、`@playwright/mcp@0.0.86`、`@notionhq/notion-mcp-server@2.6.1`、`@stripe/mcp@0.3.4` 等目前仅讲 Legacy Era（`initialize` 握手）。
  - `@modelcontextprotocol/server-filesystem@2.4.1`、`@upstash/context7-mcp@4.9.1`、`@sentry/mcp-server@0.51.0`、`chrome-devtools-mcp@1.14.0` 等已支持 `2026-07-28` + Legacy 双纪元。
  - 因此，用户日常使用的双纪元混合场景必须由 `auto` 协商无缝承接。

### 1.3.6 non-functional（非功能性）

- **安全**：`1.29.0` 落后于官方 v1/v2 安全修复（OAuth 凭证绑定与实验性任务隔离修复）；工具准入与提示词注入扫描（`scanPromptLikeContent`）运行良好，本轮保持。
- **启动与连接延迟**：`stdio` 开启 `auto` 探测时，SDK v2 会为标准 `StdioClientTransport` 另起一个临时进程试探 `server/discover`，问清协议后再启动正式进程，即 `auto` 模式下每个 stdio 服务每次连接都会多启动一次临时探测进程（新老服务都一样，SDK 原文 “one extra spawn per connect”）；且 SDK 不对探测与后续握手共享总超时预算，必须把 `probe.timeoutMs` 钳制在 `Math.min(5_000, Math.max(1, Math.floor(config.timeout / 2)))`，并在外层给整次 `connect()` 套统一总截止时间。
- **Prompt Cache 稳定性**：静态系统提示词不含 MCP 内容，已加载工具按首次加载顺序追加，本轮坚持不注入 `metadata.instructions`，不劣化缓存命中率。

### 1.3.7 test（测试）

- **现有覆盖**：`src/mcp/__tests__/` 有 6 个单测文件，外加 `src/mcp/system-prompt.unit.test.ts`、`src/mcp/integration/*.test.ts`（3 个）和 `src/mcp/client.integration.test.ts`（共 11 个测试文件），以及 `src/config/mcp/__tests__/`（3 个）、`tests/smoke/mcp-firecrawl-real.smoke.test.ts`。
- **现有缺口与升级迁移点**：
  1. 除 `client.integration.test.ts` 外，仓库内还有 4 处测试/夹具直接引用了 `@modelcontextprotocol/sdk`：`packages/ohbaby-agent/src/adapters/workspace-mcp-scope.integration.test.ts`（用了 v2 已移出的 `StreamableHTTPServerTransport`）、`packages/ohbaby-agent/src/adapters/default-config-startup.integration.test.ts`（子进程脚本 `require.resolve` 路径）、`tests/smoke/real-cache-harness.ts`（位于根 `tests/smoke/`）和 `packages/ohbaby-agent/src/mcp/__tests__/client-version.unit.test.ts`（`vi.doMock` 路径）。
  2. `packages/ohbaby-server/src/app/settings-global.integration.test.ts` 的手写 stdio 测试夹具对子进程启动次数做了精确断言（`count() === 6`），在 `mode: "auto"` 下每次连接都会多启动一次临时探测进程（不只老服务），所有计数都会对不上，需同步处理。
  3. `ohbaby-agent` 当前使用 `zod@^3.24.1`，而 `@modelcontextprotocol/server@2.x` 依赖 `zod@^4.2.0`，测试中向 `server.registerTool` 传 `inputSchema` 时需注意跨主版本 Zod 兼容（可用 SDK v2 的 `fromJsonSchema()`）。
  4. `src/mcp/__tests__/transport.unit.test.ts:31-35` 直接读取 SDK 私有字段 `_serverParams` 验证 env，升级 SDK v2 时需核对字段或改为行为断言。
  5. `src/mcp/client.integration.test.ts` 目前只覆盖 v1 时代单次握手，缺少 **Modern Era（`2026-07-28`）与 Legacy Era（`2025-11-25`）双纪元真实连通测试**，也缺少 `subscriptions/listen` 变更通知测试。
  6. 缺少 `src/mcp/core/` 导入边界守卫测试，无法防止后续提交再次把业务依赖写回 `core/`。
  7. `src/config/mcp/__tests__/{loaders,validation}.unit.test.ts` 含 `type: "sse"` 正向用例，删除 `sse` 后需替换为拒绝与迁移提示用例。

---

## 1.4 跨包联动模块现状（`sse` 传输枚举影响面）

删除 `type: "sse"` 会触及以下 3 个工作区包与 Web 应用（均为薄契约层，无复杂状态机）：

| 包 / 应用 | 代码锚点 | 当前现状 |
| --- | --- | --- |
| `packages/ohbaby-sdk` | `src/contract/settings.ts:87-91` | `UiSettingsMcpTransport = "stdio" \| "http" \| "http_streamable" \| "sse"` |
| `packages/ohbaby-server` | `src/app/openapi.ts:116-117`、`src/protocols/web/routes/global-settings.ts:219-257`、`src/protocols/web/routes/settings-errors.ts:31-96` | `mcpFields.transport` 的 OpenAPI `enum` 包含 `"sse"`；全局设置 `GET/PUT/DELETE` 全部先调用 `writer.ts:readGlobal()`（内部走整文件 `loadMcpConfigFromPath`），且 `settings-errors.ts:issueMessage()` 不转发 Zod `custom` 消息，会把自定义迁移提示洗成 `"Is not valid"` |
| `apps/ohbaby-web` | `src/ui/settings/mcp/mcp-rows.ts:63-74` | `TRANSPORTS` 字典映射 `sse: "SSE"`（其余位置无独立 SSE 表单逻辑） |
| `packages/ohbaby-agent` | `src/config/mcp/loaders.ts:120-128`、`src/config/mcp/writer.ts:25,47-49`、`src/config/mcp/index.ts`、`src/config/index.ts`、`src/index.ts` | `loadMcpConfigWithOrigins` 先分别整文件校验全局与项目配置再合并，一旦全局文件含单个旧 `type: "sse"` 条目（即便已禁用或已被项目覆盖），整份加载失败会直接让 `McpManager.initialize()` 提前返回并拖死所有工作区的全部 MCP；`McpServerPatchSchema` 接受 `"sse"`，对外导出 `McpSseConfigSchema` / `McpSseConfig` |

---

## 1.5 跨模块一致性

- **`mcp` ↔ `config/mcp`**：`config/mcp` 负责磁盘读写、脱敏与 Zod 校验；但 `core/manager.ts` 直接绑定了 `loadMcpConfigWithOrigins` 和 `paths/index.ts`，破坏了“配置 IO 留在外层”的声明。
- **`mcp/core` ↔ `mcp/integration`**：`integration/` 本应单向依赖 `core/`；但当前 `core/manager.ts` 反向 import `integration/tool-adapter.ts`，导致两者循环观念混杂。
- **`mcp` ↔ `ohbaby-server` / `ohbaby-sdk`**：`ohbaby-server` 的 `runtime/daemon/main.ts` 仅调用 `McpManager.disposeAll()`，`global-settings.ts` 仅调用 `config/mcp/writer.ts`，接口面很窄，但传输类型枚举必须与 `ohbaby-sdk` 同步收口，否则 `tsc -b` 会报类型不匹配。

---

## 1.6 改动影响面（现状视角）

- **依赖变更**：根 `package.json`、`packages/ohbaby-agent/package.json`、`pnpm-lock.yaml`。
- **核心代码改动**：`packages/ohbaby-agent/src/mcp/core/`、`packages/ohbaby-agent/src/mcp/types.ts`、`packages/ohbaby-agent/src/mcp/index.ts`、`packages/ohbaby-agent/src/mcp/integration/tool-adapter.ts`、`packages/ohbaby-agent/src/services/settings/reader.ts`、`packages/ohbaby-agent/src/config/mcp/{types,loaders,writer,index}.ts`、`packages/ohbaby-agent/src/config/index.ts`、`packages/ohbaby-agent/src/index.ts`。
- **跨包枚举与路由收口**：`packages/ohbaby-sdk/src/contract/settings.ts`、`packages/ohbaby-server/src/app/openapi.ts`、`packages/ohbaby-server/src/protocols/web/routes/settings-errors.ts`、`apps/ohbaby-web/src/ui/settings/mcp/mcp-rows.ts`。
- **测试更新**：`packages/ohbaby-agent/src/mcp/` 与 `src/config/mcp/` 单测/集成测，以及 `ohbaby-server`/`apps/ohbaby-web` 中若有 `"sse"` 夹具的测试。
- **未超出单轮承载**：改动边界清晰、无长链路不可逆迁移，全部可在 `improve-1` 内分 3 个 Stage 完成。

---

## 1.7 SWE 原则审视摘要

对照 `learn-swe-before-after-implement` 原则透镜：

1. **管理复杂度与 YAGNI（为何不立即拆 `ohbaby-mcp` 包）**：当前纯协议层代码不足 1,000 行且只有一个运行时消费者（`ohbaby-agent`）。此时物理建包会引入 6 包发布拓扑、额外 `tsup` 配置与跨包类型桥接，属于把复杂度从目录内部转移到构建发布链路，收益小于维护成本。先在 `src/mcp/core/` 内把耦合剪干净并加守卫测试，属于高性价比、完全可逆的“准拆包”。
2. **依赖倒置（DIP）与高内聚**：`core/` 只依赖稳定协议契约与官方客户端 SDK；所有宿主细节（代理快照、包版本号、磁盘路径、`ToolScheduler` 适配）通过窄选项/回调从外层注入，让 `core/` 成为可独立测试、随时可平移的纯底座。
3. **信息隐藏**：`src/mcp/core/client.ts` 继续作为唯一接触 `@modelcontextprotocol/client` 细节的边界（除 `transport.ts` 构造传输对象外），不把 SDK v2 的 `Client` 实例、内部缓存或原始错误类型泄漏到 `integration/` 或 `adapters/`。

---

## 1.8 与既有文档关系

| 文档 | 现状定位 | 本轮处理 |
| --- | --- | --- |
| `docs/mcp/{goals-duty,architecture,data-model,dfd-interface,test,CONFIG_FORMAT_DECISION}.md` | v1 历史设计基线（局部已漂移） | 保留原文不删，顶部增加指向 `docs/mcp/v2/` 的简要说明 |
| `docs/mcp/v2/*` | 本轮新建的 v2 目标模块设计 | 作为改造完成后的模块权威设计文档，与本议题双向链接 |
| `docs/config/mcp/*` | 配置模块权威文档（仍含 `sse`） | 实施 Stage 1 后同步删去 `sse` 条目并补记迁移提示 |
| `docs/ohbaby-cli/refactor/package-design.md` | 工作区包架构规范 | 一致，无需修改（维持阶段 C 按需拆包判据） |
| `docs/problem-lists/2026-11-09-mcp-loaded-tools-from-history/*` | 已加载工具从历史重建权威记录 | 完全兼容，不冲突 |
