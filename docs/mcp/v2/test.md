# mcp 模块 test.md（v2）

> 本文档定义 `mcp` 模块 v2 目标态的测试策略、关键验证场景与回归基线。v1 历史测试文档见 [../test.md](../test.md)，完整发布门与红队审查清单见 [04-test-and-acceptance.md](../../problem-lists/2026-11-30-mcp-sdk-v2-and-core-decoupling/improve-1/04-test-and-acceptance.md)。

---

## 一、Test Scope（测试范围）

v2 测试围绕“真实协议风险与架构边界”分层，不追求无意义的覆盖率数字：

| 测试层 | 覆盖目标 | 依赖与运行特性 |
| --- | --- | --- |
| 单元测试（`src/mcp/__tests__/`、`src/config/mcp/__tests__/`） | 传输构造与 env 过滤、`McpClient` 协商模式/超时钳制/异常兜底、`McpManager` 依赖注入与生命周期、废弃 `sse` 拒绝提示、`src/mcp/core/` 导入边界守卫 | 纯内存 Vitest，秒级执行 |
| 真实协议集成测试（`src/mcp/client.integration.test.ts`） | 从 `@modelcontextprotocol/client` / `@modelcontextprotocol/server` 导入 `InMemoryTransport` 与 `McpServer`（`serveStdio` 从 `@modelcontextprotocol/server/stdio` 子路径导入），通过 `serveStdio(() => server, { transport })` 跑通 Modern Era（`2026-07-28`）、通过 `server.connect(transport)` 跑通 Legacy Era（`2025-11-25`）真实协议交互；另加本地回环 `node:http` + `createMcpHandler` 真实现代 Streamable HTTP 用例（经 `src/mcp/index.js` 验证自定义请求头、双纪元协商、`callTool` 与变更订阅） | 真实 SDK v2 编解码，离线无外部网络 |
| 跨模块集成测试 | `network-proxy` 子进程代理路由、`adapters/ui-runtime` 动态工具菜单/历史重建/并发刷新、`ohbaby-server` 设置 API | Vitest 集成套件 |
| 真实外部服务冒烟测试 | `tests/smoke/mcp-firecrawl-real.smoke.test.ts` 默认锁定 `npx -y firecrawl-mcp@3.42.0`（支持 `OHBABY_MCP_FIRECRAWL_PACKAGE` 覆盖），经 `src/mcp/index.js` 在默认 `auto` 模式下连接、显式断言 `protocolEra === "legacy"` 并执行 `firecrawl_search` | 显式环境变量触发，不进常规离线单测 |

---

## 二、Critical Scenarios（关键场景）

### 1. 双纪元协议连通与自动协商

- **Modern Era（`2026-07-28`）**：真实 `InMemoryTransport` 服务端启用现代协议入口，客户端默认 `auto` 协商成功，验证 `getServerMetadata()` 返回 `protocolEra === "modern"` 与 `protocolVersion === "2026-07-28"`，并完成多页 `listTools`（服务端用底层 `Server` 手写 `tools/list` 分多页返回，客户端一次拿到全部；`McpServer` 不会自己分页）、`callTool`、`listResources`/`readResource`、`listPrompts`/`getPrompt`。
- **Legacy Era（`2025-11-25`）**：真实服务端仅走传统 `initialize` 握手，客户端默认 `auto` 自动回退并连接成功，`protocolEra === "legacy"`，对象形式的 `structuredContent` 正常透传。
- **任意 JSON `structuredContent`（`2026-07-28`）**：验证新协议返回标量/假值/数组（`0`、`false`、`""`、`null`、`[...]`）时，`McpClient` 与 `transformMcpResult()` 均以 `!== undefined` 完整保留在 `metadata.structuredContent` 中，不被真假值判断吞掉。
- **本地真实 Streamable HTTP 现代链路（T13）**：用 `node:http` + `@modelcontextprotocol/server` 现代 HTTP 入口（`createMcpHandler`）在本地回环端口起服务，经 `src/mcp/index.js` 默认入口以 `type: "http"` 和自定义 `headers` 连接，验证服务端收到自定义请求头、默认 `auto` 协商出 `protocolEra === "modern"` 与 `protocolVersion === "2026-07-28"`、`listTools` + `callTool` 成功，且服务端动态新增工具并通过 HTTP `subscriptions/listen` 推送通知后 `McpClient.onToolsChanged` 触发、刷新拿到新工具。
- **显式模式控制**：配置 `protocol: "2026-07-28"` 连老服务时明确失败不回退；配置 `protocol: "legacy"` 跳过探测直接握手。

### 2. 双纪元变更通知与缓存一致性

- 服务端声明 `tools.listChanged` 时，Modern Era 下通过 `subscriptions/listen` 推送工具变更、Legacy Era 下通过 `notifications/tools/list_changed` 推送工具变更，均触发 `McpClient.onToolsChanged` 与 `McpManager.onChange`。
- 变更后再次调用 `listTools()` 时确认透传 `cacheMode: "refresh"`，能读到服务端新注册的工具；对声明了 `outputSchema` 的工具，返回格式不符时 `callTool` 仍会在客户端报错。这个工具要用底层 `Server` 手写 `tools/call` 返回不合格的 `structuredContent`，因为 `McpServer` 会先在服务端拦下。

### 3. `auto` 协商边界兜底与资源释放

- `probe.timeoutMs` 始终钳制在 `Math.min(5_000, Math.max(1, Math.floor(config.timeout / 2)))`，且整次 `connect()` 受外层单一总截止时间 `config.timeout` 约束，不因 SDK 分步重启计时而超标。
- HTTP 仅在**探测阶段**遭遇 `SdkError(RequestTimeout)` 且未超出总超时预算时，关闭旧连接并新建 `Client` + transport 以 `legacy` 重试成功；`initialize` 超时、`SdkHttpError` 或预算耗尽时不再重试。
- 使用 SDK 原生 `StdioClientTransport` 连接“收到 `server/discover` 就退出”的老服务时，`auto` 模式无需兜底即可连上，且 `protocolEra === "legacy"`。
- 连接失败后关闭 SDK 客户端和传输。到期先报告失败，重连或退出前等待余下清理，迟到的连接无法登记为可用。

### 4. 废弃 `sse` 传输移除与逐条隔离

- `validateMcpConfig` 遇到 `type: "sse"` 抛出 `McpConfigValidationError`，消息明确引导更换为服务商提供的 Streamable HTTP 地址。
- `loadMcpConfigWithOrigins` + `McpManager` 遇到全局含旧 `sse` 与正常条目并存时，正常条目照常连接；禁用旧 `sse` 呈 `disabled`、启用旧 `sse` 仅该条呈 `failed`（含文件路径与条目名）；项目同名覆盖全局旧 `sse` 直接生效不报错。
- 全局设置 API 在磁盘残留旧 `sse` 时不锁死（`GET` 过滤、`PUT` 可迁移、`DELETE` 可删除），提交 `transport: "sse"` 返回 400 且保留清晰迁移文案（不被 `settings-errors.ts` 过滤）。
- `McpServerPatchSchema`、`ohbaby-sdk`、`ohbaby-server` OpenAPI 与 `apps/ohbaby-web` 不再包含 `"sse"`。

### 5. `src/mcp/core/` 导入边界守卫与默认装配等价

- `core-import-boundary.unit.test.ts` 扫描 `packages/ohbaby-agent/src/mcp/core/*.ts` 的所有静态/动态导入，严格只允许相对 `./`、`node:` 与 `@modelcontextprotocol/client*`，禁止出现任何 `../` 越界导入或 `ohbaby-*` 导入。
- 经 `src/mcp/index.ts` 默认导出的 `createTransport`、`McpClient`、`McpManager` 行为与解耦前完全等价：自动注入代理白名单、不泄露宿主机无关环境变量、正确传递 `ohbaby-agent` 版本号，且全局与工作区单例共享唯一实例池。

---

## 三、Verification Strategy（验证命令）

常规开发与回归验证：

```sh
pnpm exec vitest run \
  packages/ohbaby-agent/src/mcp \
  packages/ohbaby-agent/src/config/mcp \
  packages/ohbaby-agent/src/adapters/workspace-mcp-scope.integration.test.ts \
  packages/ohbaby-agent/src/adapters/default-config-startup.integration.test.ts \
  packages/ohbaby-agent/src/adapters/settings-refresh.integration.test.ts \
  tests/integration/adapters/ui-runtime/mcp-loaded-tools.integration.test.ts \
  tests/integration/network-proxy/child-routing.integration.test.ts \
  packages/ohbaby-server/src/app/settings-global.integration.test.ts \
  packages/ohbaby-server/src/app/settings-read.integration.test.ts \
  apps/ohbaby-web/src/ui/settings/SettingsDialog.integration.test.tsx \
  apps/ohbaby-web/src/ui/settings/settings-forms.unit.test.ts
```

全仓门禁：

```sh
pnpm run preflight
```

真实 `firecrawl-mcp` 兼容性抽检（需提供 API Key）：

```sh
OHBABY_RUN_REAL_MCP_FIRECRAWL_SMOKE=1 FIRECRAWL_API_KEY=... \
  pnpm exec vitest run tests/smoke/mcp-firecrawl-real.smoke.test.ts
```
