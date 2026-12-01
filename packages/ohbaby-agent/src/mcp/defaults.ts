import type { McpServerConfig } from "../config/index.js";
import { loadMcpConfigWithOrigins } from "../config/mcp/loaders.js";
import { getAgentPackageVersion } from "../package-version.js";
import { isDefaultDirectory, resolveOhbabyHome } from "../paths/index.js";
import { mergeChildProxyEnvironment } from "../utils/network-proxy/child-environment.js";
import { McpClient as CoreMcpClient } from "./core/client.js";
import { McpManager as CoreMcpManager } from "./core/manager.js";
import { createTransport as createCoreTransport } from "./core/transport.js";
import { adaptMcpTool } from "./integration/tool-adapter.js";
import type {
  McpClientOptions,
  McpManagerOptions,
  McpTool,
  McpTransport,
  McpTransportOptions,
} from "./types.js";

export function createTransport(
  config: McpServerConfig,
  options: McpTransportOptions = {},
): McpTransport {
  return createCoreTransport(config, {
    resolveEnv:
      options.resolveEnv ??
      ((env): NodeJS.ProcessEnv => mergeChildProxyEnvironment({}, env)),
  });
}

export class McpClient extends CoreMcpClient {
  constructor(
    name: string,
    config: McpServerConfig,
    options: McpClientOptions = {},
  ) {
    super(name, config, {
      createSdkClient: options.createSdkClient,
      clientInfo: options.clientInfo ?? {
        name: "ohbaby-agent",
        version: getAgentPackageVersion(),
      },
      createTransport: options.createTransport ?? createTransport,
    });
  }
}

export class McpManager extends CoreMcpManager<McpTool> {
  private static readonly instances = new Map<string, McpManager>();

  constructor(workspaceId: string, options: McpManagerOptions = {}) {
    super(workspaceId, {
      loadConfig:
        options.loadConfig ??
        ((directory): ReturnType<typeof loadMcpConfigWithOrigins> =>
          loadMcpConfigWithOrigins({
            projectDirectory: isDefaultDirectory(directory) ? null : directory,
          })),
      createClient:
        options.createClient ??
        ((name, config): McpClient => new McpClient(name, config)),
      adaptTool: adaptMcpTool,
      onError: options.onError,
    });
  }

  static getGlobalInstance(options: McpManagerOptions = {}): McpManager {
    const key = `global:${resolveOhbabyHome()}`;
    const existing = this.instances.get(key);
    if (existing) return existing;

    const manager = new McpManager(key, {
      ...options,
      loadConfig:
        options.loadConfig ??
        ((): ReturnType<typeof loadMcpConfigWithOrigins> =>
          loadMcpConfigWithOrigins({ projectDirectory: null })),
    });
    this.instances.set(key, manager);
    return manager;
  }

  static getInstance(
    workspaceId: string,
    options: McpManagerOptions = {},
  ): McpManager {
    if (isDefaultDirectory(workspaceId) && !options.loadConfig) {
      return this.getGlobalInstance(options);
    }
    const existing = this.instances.get(workspaceId);
    if (existing) return existing;

    const manager = new McpManager(workspaceId, options);
    this.instances.set(workspaceId, manager);
    return manager;
  }

  static resetInstancesForTest(): void {
    this.instances.clear();
  }

  static async disposeAll(): Promise<void> {
    const managers = Array.from(this.instances.values());
    await Promise.all(managers.map((manager) => manager.dispose()));
    this.instances.clear();
  }
}
