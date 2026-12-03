export type McpProtocolMode = "auto" | "2026-07-28" | "legacy";

interface McpCoreCommonConfig {
  enabled: boolean;
  trust: boolean;
  timeout: number;
  protocol?: McpProtocolMode;
  includeTools?: string[];
  excludeTools?: string[];
}

interface McpCoreStdioConfig extends McpCoreCommonConfig {
  type: "stdio";
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
}

interface McpCoreHttpConfig extends McpCoreCommonConfig {
  type: "http" | "http_streamable";
  url: string;
  headers?: Record<string, string>;
}

export type McpCoreServerConfig = McpCoreStdioConfig | McpCoreHttpConfig;

export type McpCoreConfigOrigin = "global" | "project" | "plugin";

export interface McpCoreConfigWithOrigins {
  readonly mcpServers: Readonly<Record<string, McpCoreServerConfig>>;
  readonly origins?: Readonly<Record<string, McpCoreConfigOrigin>>;
  readonly unsupportedServers?: Readonly<
    Record<string, { readonly enabled: boolean; readonly error: string }>
  >;
}

export interface McpClientIdentity {
  readonly name: string;
  readonly version: string;
}

export interface McpTransportOptions {
  readonly resolveEnv?: (
    env?: Record<string, string>,
  ) => Record<string, string | undefined>;
}

export type McpClientStatus =
  | { readonly status: "connected"; readonly toolCount: number }
  | { readonly status: "failed"; readonly error: string }
  | { readonly status: "disconnected" }
  | { readonly status: "disabled" };

export interface McpServerCapabilities {
  readonly tools?: {
    readonly listChanged?: boolean;
    readonly [key: string]: unknown;
  };
  readonly resources?: {
    readonly subscribe?: boolean;
    readonly listChanged?: boolean;
    readonly [key: string]: unknown;
  };
  readonly prompts?: {
    readonly listChanged?: boolean;
    readonly [key: string]: unknown;
  };
  readonly [key: string]: unknown;
}

export interface McpServerInfo {
  readonly name: string;
  readonly version?: string;
}

export type McpProtocolEra = "modern" | "legacy";

export interface McpServerMetadata {
  readonly capabilities: McpServerCapabilities;
  readonly serverInfo?: McpServerInfo;
  readonly instructions?: string;
  readonly protocolEra?: McpProtocolEra;
  readonly protocolVersion?: string;
}

export type McpToolsChangedListener = (
  serverName: string,
) => void | Promise<void>;

export type McpManagerChangeListener = () => void | Promise<void>;

export type McpPluginServerContribution = Record<string, McpCoreServerConfig>;

export interface ToolAnnotations {
  readonly title?: string;
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
}

export interface McpToolDefinition {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: Record<string, unknown>;
  readonly annotations?: ToolAnnotations;
}

export interface McpCallToolRequest {
  readonly name: string;
  readonly arguments?: Record<string, unknown>;
}

export interface McpTextContent {
  readonly type: "text";
  readonly text: string;
}

export interface McpImageContent {
  readonly type: "image";
  readonly data: string;
  readonly mimeType: string;
}

export interface McpAudioContent {
  readonly type: "audio";
  readonly data: string;
  readonly mimeType: string;
}

export interface McpResourceContent {
  readonly type: "resource";
  readonly resource: {
    readonly uri: string;
    readonly mimeType?: string;
    readonly text?: string;
    readonly blob?: string;
  };
}

export interface McpResourceLinkContent {
  readonly type: "resource_link";
  readonly uri: string;
  readonly name: string;
  readonly description?: string;
  readonly mimeType?: string;
}

export type McpContentBlock =
  | McpTextContent
  | McpImageContent
  | McpAudioContent
  | McpResourceContent
  | McpResourceLinkContent;

export interface McpCallToolResult {
  readonly content?: readonly McpContentBlock[];
  readonly structuredContent?: unknown;
  readonly toolResult?: unknown;
  readonly isError?: boolean;
}

export interface McpResourceDefinition {
  readonly uri: string;
  readonly name?: string;
  readonly description?: string;
  readonly mimeType?: string;
}

export interface McpServerResourceDefinition extends McpResourceDefinition {
  readonly serverName: string;
}

export interface McpResourceReadContent {
  readonly uri: string;
  readonly mimeType?: string;
  readonly text?: string;
  readonly blob?: string;
  readonly type?: string;
}

export interface McpReadResourceResult {
  readonly contents: readonly McpResourceReadContent[];
}

export interface McpPromptArgument {
  readonly name: string;
  readonly description?: string;
  readonly required?: boolean;
}

export interface McpPromptDefinition {
  readonly name: string;
  readonly description?: string;
  readonly arguments?: readonly McpPromptArgument[];
}

export interface McpServerPromptDefinition extends McpPromptDefinition {
  readonly serverName: string;
}

export interface McpPromptMessage {
  readonly role: string;
  readonly content: McpContentBlock;
}

export interface McpGetPromptResult {
  readonly description?: string;
  readonly messages: readonly McpPromptMessage[];
}

export interface McpClientRequestOptions {
  readonly timeout?: number;
  readonly signal?: AbortSignal;
  readonly cacheMode?: "use" | "refresh" | "bypass";
}

export interface McpListRequest {
  readonly cursor?: string;
}

export interface McpTransport {
  close?(): Promise<void>;
  start?(): Promise<void>;
}

export interface McpSdkClient {
  connect(
    transport: McpTransport,
    options?: Pick<McpClientRequestOptions, "timeout" | "signal">,
  ): Promise<void>;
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

export interface McpClientLike {
  readonly name: string;
  readonly config: McpCoreServerConfig;
  connect(): Promise<void>;
  listTools(): Promise<readonly McpToolDefinition[]>;
  callTool(
    request: McpCallToolRequest,
    options?: McpClientRequestOptions,
  ): Promise<McpCallToolResult>;
  disconnect(): Promise<void>;
  getStatus(): McpClientStatus;
  getServerMetadata?(): McpServerMetadata;
  listResources?(): Promise<readonly McpResourceDefinition[]>;
  readResource?(uri: string): Promise<McpReadResourceResult>;
  listPrompts?(): Promise<readonly McpPromptDefinition[]>;
  getPrompt?(
    name: string,
    args?: Record<string, string>,
  ): Promise<McpGetPromptResult>;
  onToolsChanged?(listener: McpToolsChangedListener): () => void;
}

export interface McpClientOptions {
  readonly clientInfo?: McpClientIdentity;
  readonly createSdkClient?: (context: {
    readonly protocol: McpProtocolMode;
    readonly onToolsChanged: () => void;
  }) => McpSdkClient;
  readonly createTransport?: (config: McpCoreServerConfig) => McpTransport;
}

export interface McpCoreManagerOptions<TTool> {
  readonly loadConfig: (
    workspaceId: string,
  ) => Promise<McpCoreConfigWithOrigins>;
  readonly adaptTool: (
    definition: McpToolDefinition,
    client: McpClientLike,
  ) => TTool;
  readonly createClient?: (
    serverName: string,
    config: McpCoreServerConfig,
  ) => McpClientLike;
  readonly onError?: (error: unknown) => void;
}
