export { createTransport, McpClient, McpManager } from "./defaults.js";
export { generateMcpToolMenuPrompt } from "./system-prompt.js";
export type { GenerateMcpToolMenuPromptOptions } from "./system-prompt.js";
export {
  McpConnectionError,
  McpToolDiscoveryError,
  McpToolExecutionError,
} from "./errors.js";
export {
  adaptMcpTool,
  placeholderMcpToolDescription,
  transformMcpResult,
} from "./integration/tool-adapter.js";
export {
  admitMcpTool,
  admitMcpTools,
  collectLoadedMcpToolNames,
  createSelectToolsTool,
  McpToolMenu,
  MAX_MCP_TOOL_NAME_CHARS,
  MAX_MCP_TOOL_SCHEMA_DEPTH,
  MAX_MCP_TOOLS_PER_SELECTION,
} from "./integration/dynamic-tool-menu.js";
export type {
  McpToolAdmissionResult,
  McpToolMenuHistory,
  McpToolMenuOptions,
  McpToolMenuScope,
  McpToolRejection,
  McpToolRejectionReason,
  McpToolSelection,
} from "./integration/dynamic-tool-menu.js";
export {
  createMcpPromptTool,
  createMcpResourceTool,
} from "./integration/resource-prompt-tools.js";

export type {
  McpAudioContent,
  McpCallToolRequest,
  McpCallToolResult,
  McpClientLike,
  McpClientOptions,
  McpClientRequestOptions,
  McpClientStatus,
  McpContentBlock,
  McpGetPromptResult,
  McpImageContent,
  McpManagerChangeListener,
  McpManagerOptions,
  McpPromptArgument,
  McpPromptDefinition,
  McpPromptMessage,
  McpPluginServerContribution,
  McpProtocolEra,
  McpReadResourceResult,
  McpResourceContent,
  McpResourceDefinition,
  McpResourceLinkContent,
  McpSdkClient,
  McpServerCapabilities,
  McpServerInfo,
  McpServerMetadata,
  McpServerPromptDefinition,
  McpServerResourceDefinition,
  McpTextContent,
  McpTool,
  McpToolDefinition,
  McpToolsChangedListener,
  McpTransport,
  McpTransportOptions,
  ToolAnnotations,
} from "./types.js";
