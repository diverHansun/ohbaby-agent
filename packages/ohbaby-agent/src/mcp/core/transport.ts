import { StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import type {
  McpCoreServerConfig,
  McpTransport,
  McpTransportOptions,
} from "./types.js";

function requestInit(
  headers: Record<string, string> | undefined,
): { readonly headers?: Record<string, string> } | undefined {
  return headers ? { headers } : undefined;
}

export function createTransport(
  config: McpCoreServerConfig,
  options: McpTransportOptions = {},
): McpTransport {
  if (config.type === "stdio") {
    const env = options.resolveEnv
      ? options.resolveEnv(config.env)
      : config.env;
    return new StdioClientTransport({
      args: config.args,
      command: config.command,
      cwd: config.cwd,
      env: Object.fromEntries(
        Object.entries(env ?? {}).filter(
          (entry): entry is [string, string] => entry[1] !== undefined,
        ),
      ),
      stderr: "pipe",
    });
  }

  return new StreamableHTTPClientTransport(new URL(config.url), {
    requestInit: requestInit(config.headers),
  });
}
