import type { McpConfigWithOrigins } from "../config/mcp/loaders.js";
import type { McpServerConfig } from "../config/index.js";
import type {
  Tool,
  ToolExecutionContext,
  ToolExecutionResult,
} from "../core/tool-scheduler/index.js";

import type { McpClientLike, ToolAnnotations } from "./core/types.js";

export type * from "./core/types.js";

export interface McpManagerOptions {
  readonly loadConfig?: (workspaceId: string) => Promise<McpConfigWithOrigins>;
  readonly createClient?: (
    serverName: string,
    config: McpServerConfig,
  ) => McpClientLike;
  readonly onError?: (error: unknown) => void;
}

export interface McpTool extends Tool {
  readonly mcpServer: string;
  readonly mcpToolName: string;
  readonly isTrusted: boolean;
  readonly mcpAnnotations?: ToolAnnotations;
  execute(
    params: Record<string, unknown>,
    context: ToolExecutionContext,
  ): Promise<ToolExecutionResult>;
}
