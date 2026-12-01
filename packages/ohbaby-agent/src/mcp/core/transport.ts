import { mergeChildProxyEnvironment } from "../../utils/network-proxy/child-environment.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { McpServerConfig } from "../../config/index.js";
import type { McpTransport } from "../types.js";

function requestInit(
  headers: Record<string, string> | undefined,
): { readonly headers?: Record<string, string> } | undefined {
  return headers ? { headers } : undefined;
}

export function createTransport(config: McpServerConfig): McpTransport {
  if (config.type === "stdio") {
    return new StdioClientTransport({
      args: config.args,
      command: config.command,
      cwd: config.cwd,
      env: Object.fromEntries(
        Object.entries(mergeChildProxyEnvironment({}, config.env)).filter(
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
