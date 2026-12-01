# mcp 模块 data-model.md（v2）

> 本文档定义 `mcp` 模块 v2 目标态的核心领域概念、配置模型、双纪元运行时类型与错误模型。v1 历史版本见 [../data-model.md](../data-model.md)，改造执行计划见 [02-optimization-plan-and-change-scope.md](../../problem-lists/2026-11-30-mcp-sdk-v2-and-core-decoupling/improve-1/02-optimization-plan-and-change-scope.md)。

---

## 一、Core Concepts（核心概念）

| 概念 | 所属层级 | 本质 | 说明 |
| --- | --- | --- | --- |
| `McpCoreServerConfig` / `McpServerConfig` | `config/mcp` & `core` | Value Object | 单个 MCP Server 的连接配置，仅含 `stdio` 与 `http` / `http_streamable` 两类传输，含可选协议模式 `protocol` |
| `McpClient` | `core` | Entity | 单个 MCP Server 的协议客户端，持有 SDK v2 `Client`、协商出的纪元元数据、工具缓存与变更监听 |
| `McpManager` | `core` | Service | 工作区级多客户端协调器，负责并行连接、错误隔离、插件合并、配置版本失效与重连 |
| `McpTool` | `integration` | Value Object | 经 `adaptMcpTool` 与 `admitMcpTool` 产出的 `ohbaby-agent` 可调度工具，带长度前缀本地名和固定安全占位描述 |
| `McpToolMenu` / `McpToolSearch` | `integration` | Service / Index | 按 `(sessionId, contextScopeId)` 从历史重建的已加载工具集，以及基于准入前原始描述构建的只读内存 BM25 索引 |

---

## 二、配置与协议模式类型

### 2.1 协议模式与纪元

```ts
/** 用户可选配置的协议协商模式；省略时默认 "auto"。 */
export type McpProtocolMode = "auto" | "2026-07-28" | "legacy";

/** SDK v2 连接完成后实际协商出的协议纪元。 */
export type McpProtocolEra = "modern" | "legacy";
```

### 2.2 服务端配置模型（移除 `McpSseConfig`）

```ts
export interface McpCommonConfig {
  readonly enabled: boolean;              // 默认 true
  readonly trust: boolean;                // 默认 false
  readonly timeout: number;               // 默认 10_000 ms
  readonly protocol?: McpProtocolMode;    // 可选，默认 "auto"
  readonly includeTools?: readonly string[];
  readonly excludeTools?: readonly string[];
}

export interface McpStdioConfig extends McpCommonConfig {
  readonly type: "stdio";                 // JSON 中可省略，默认 "stdio"
  readonly command: string;
  readonly args: readonly string[];       // 默认 []
  readonly cwd?: string;
  readonly env?: Readonly<Record<string, string>>;
}

export interface McpHttpConfig extends McpCommonConfig {
  readonly type: "http" | "http_streamable";
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>>;
}

export type McpServerConfig = McpStdioConfig | McpHttpConfig;
```

- **废弃 `sse` 迁移约束（逐条隔离）**：`McpSseConfig` 与 `McpSseConfigSchema` 移除；严格校验 `McpServerConfigSchema` 显式识别 `type: "sse"` 并提示更换为服务商提供的 Streamable HTTP 地址。运行时加载（`loadMcpConfigWithOrigins` + `McpManager`）改为先合并全局与项目原始条目再逐条校验：项目同名合法条目可直接覆盖全局旧 `sse`，`enabled: false` 的旧 `sse` 归 `disabled`，启用的旧 `sse` 仅该条呈 `failed` 并携带文件路径与条目名，不拖死同文件其他 MCP；全局设置 `writer.ts` 容忍历史 `sse` 条目以保证 `GET/PUT/DELETE` 不锁死，`settings-errors.ts` 对 `transport: "sse"` 放行明确迁移提示。
- **跨包同步与降级注意**：`ohbaby-sdk` 的 `UiSettingsMcpTransport`、`ohbaby-server` 的 OpenAPI `transport.enum` 与 `apps/ohbaby-web` 的 `TRANSPORTS` 均收口为 `"stdio" | "http" | "http_streamable"`；可选的 `protocol?: McpProtocolMode` 端到端同步加入 `config/mcp/writer.ts`、`ohbaby-sdk`（`UiSettingsGlobalMcpServer` / `UiSettingsMcpServerUpdate`）与 `ohbaby-server` OpenAPI（`apps/ohbaby-web` 本轮不新增表单项）。因旧版 Zod Schema 均开启 `.strict()`，配置一旦保存 `protocol` 字段，降级回滚到旧版代码前须先恢复旧配置或移除该字段。

---

## 三、纯底座类型（`src/mcp/core/types.ts`）

`src/mcp/core/types.ts` 不引用 `core/tool-scheduler` 或 `config/mcp/loaders.ts`，只描述协议与连接层契约：

### 3.1 客户端状态与服务端元数据

```ts
export type McpClientStatus =
  | { readonly status: "connected"; readonly toolCount: number }
  | { readonly status: "failed"; readonly error: string }
  | { readonly status: "disconnected" }
  | { readonly status: "disabled" };

export interface McpServerMetadata {
  readonly capabilities: McpServerCapabilities;
  readonly serverInfo?: McpServerInfo;
  readonly instructions?: string;        // 仅记录，不自动注入提示词
  readonly protocolEra?: McpProtocolEra; // "modern" | "legacy"
  readonly protocolVersion?: string;     // 例如 "2026-07-28" / "2025-11-25"
}
```

### 3.2 SDK v2 客户端抽象（`McpSdkClient`）

```ts
export interface McpClientRequestOptions {
  readonly timeout?: number;
  readonly signal?: AbortSignal;
  readonly cacheMode?: "use" | "refresh" | "bypass";
}

export interface McpSdkClient {
  connect(transport: McpTransport, options?: { readonly timeout?: number; readonly signal?: AbortSignal }): Promise<void>; // 对应 SDK 的 ConnectOptions，不含 cacheMode
  listTools(
    params?: McpListRequest,
    options?: McpClientRequestOptions,
  ): Promise<{
    readonly tools: readonly McpToolDefinition[];
    readonly nextCursor?: string;
  }>;
  listResources?(
    params?: McpListRequest,
    options?: McpClientRequestOptions,
  ): Promise<{
    readonly resources: readonly McpResourceDefinition[];
    readonly nextCursor?: string;
  }>;
  readResource?(
    request: { readonly uri: string },
    options?: McpClientRequestOptions,
  ): Promise<McpReadResourceResult>;
  listPrompts?(
    params?: McpListRequest,
    options?: McpClientRequestOptions,
  ): Promise<{
    readonly prompts: readonly McpPromptDefinition[];
    readonly nextCursor?: string;
  }>;
  getPrompt?(
    request: {
      readonly name: string;
      readonly arguments?: Record<string, string>;
    },
    options?: McpClientRequestOptions,
  ): Promise<McpGetPromptResult>;
  callTool(
    request: McpCallToolRequest,
    options?: McpClientRequestOptions,
  ): Promise<McpCallToolResult>;
  getInstructions?(): string | undefined;
  getServerCapabilities?(): McpServerCapabilities | undefined;
  getServerVersion?(): McpServerInfo | undefined;
  getProtocolEra?(): McpProtocolEra | undefined;
  getNegotiatedProtocolVersion?(): string | undefined;
  close(): Promise<void>;
}

/**
 * 适配 2026-07-28（SEP-2106）：structuredContent 允许任意 JSON 值（对象、数组、数字、布尔、字符串、null）。
 * 适配层必须用 `!== undefined` 判断字段是否存在，避免吞掉 0 / false / "" / null。
 */
export interface McpCallToolResult {
  readonly content?: readonly McpContentBlock[];
  readonly structuredContent?: unknown;
  readonly toolResult?: unknown;
  readonly isError?: boolean;
}
```

### 3.3 依赖注入选项（`core/` 解耦接口）

```ts
export interface McpClientIdentity {
  readonly name: string;
  readonly version: string;
}

export interface McpTransportOptions {
  readonly resolveEnv?: (
    env: Readonly<Record<string, string>> | undefined,
  ) => Record<string, string>;
}

export interface McpClientOptions {
  readonly clientInfo?: McpClientIdentity;
  readonly createSdkClient?: (context: {
    readonly protocol: McpProtocolMode;
    readonly onToolsChanged: () => void;
  }) => McpSdkClient;
  readonly createTransport?: (config: McpCoreServerConfig) => McpTransport;
}

export type McpCoreConfigOrigin = "global" | "project" | "plugin";

/** 单条目隔离记录（例如历史已废弃的 type: "sse" 条目），不阻塞其他正常服务器加载 */
/** core 自己的“带来源的配置”，结构上与 config/mcp/loaders.ts 的 McpConfigWithOrigins 一致 */
export interface McpCoreConfigWithOrigins {
  readonly mcpServers: Readonly<Record<string, McpCoreServerConfig>>;
  readonly origins?: Readonly<Record<string, McpCoreConfigOrigin>>;
  readonly unsupportedServers?: Readonly<Record<string, {
    readonly enabled: boolean;
    readonly error: string;
  }>>;
}

/** TTool 是适配后的工具类型；core 不关心它长什么样，只负责收集和返回 */
export interface McpCoreManagerOptions<TTool> {
  readonly loadConfig: (workspaceId: string) => Promise<McpCoreConfigWithOrigins>;
  readonly adaptTool: (definition: McpToolDefinition, client: McpClientLike) => TTool;
  readonly createClient?: (serverName: string, config: McpCoreServerConfig) => McpClientLike;
  readonly onError?: (error: unknown) => void;
}
```

---

## 四、集成层类型与工具命名（`src/mcp/types.ts` + `integration/`）

- **本地工具名编码**（修正 v1 文档中的旧示例）：

```text
mcp_s{serverEncodedLength}_{serverEncoded}_t{toolEncodedLength}_{toolEncoded}
```

- **准入与搜索约束常量**（沿用现有实现，位于 `integration/dynamic-tool-menu.ts`）：
  - `MAX_MCP_TOOL_NAME_CHARS = 256`
  - `MAX_MCP_TOOL_DESCRIPTION_CHARS = 2_048`
  - `MAX_MCP_TOOL_SCHEMA_CHARS = 32_768`
  - `MAX_MCP_TOOL_SCHEMA_DEPTH = 64`
  - `MAX_MCP_TOOLS_PER_SELECTION = 8`
  - 模型可见 `description` 固定为 `"MCP tool loaded on demand. Use its schema to perform the requested operation."`；原始 `description` 仅存入 `McpToolSearchDocument`。
- **并发与审批映射**：
  - `trust === true && annotations?.readOnlyHint === true` → `category: "readonly"`，否则 `"write"`。
  - `requireExplicitApproval = !config.trust`；`mcp_resource` 与 `mcp_prompt` 固定 `requireExplicitApproval: true`。

---

## 五、错误类型

保留 3 个纯领域错误类（迁入 `src/mcp/core/errors.ts`，由 `src/mcp/errors.ts` 与 `src/mcp/index.ts` 保留向后兼容 re-export），屏蔽底层 SDK v2 的 `ProtocolError` / `SdkError` / `SdkHttpError` 细节：

| 错误类 | 触发时机 | 附加信息 |
| --- | --- | --- |
| `McpConnectionError` | `connect()` 阶段传输构造、双纪元协商或底层连接失败 | `serverName`、`cause`（原始错误） |
| `McpToolDiscoveryError` | `listTools()` 拉取失败，或服务端分页超出 SDK 64 页上限（`ListPaginationExceeded`） | `serverName`、`cause` |
| `McpToolExecutionError` | `callTool()` 返回 `isError: true` | `serverName`、`toolName`、`cause`、非枚举 `metadata` |
