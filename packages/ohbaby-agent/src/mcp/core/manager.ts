import type { McpServerConfig } from "../../config/index.js";
import {
  loadMcpConfigWithOrigins,
  type McpConfigWithOrigins,
  type McpConfigOrigin,
} from "../../config/mcp/loaders.js";
import { isDefaultDirectory, resolveOhbabyHome } from "../../paths/index.js";
import { McpClient } from "./client.js";
import { adaptMcpTool } from "../integration/tool-adapter.js";
import type {
  McpCallToolResult,
  McpClientLike,
  McpClientStatus,
  McpGetPromptResult,
  McpManagerChangeListener,
  McpManagerOptions,
  McpPluginServerContribution,
  McpReadResourceResult,
  McpServerPromptDefinition,
  McpServerResourceDefinition,
  McpTool,
  McpToolDefinition,
} from "../types.js";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function shouldIncludeTool(
  tool: McpToolDefinition,
  config: McpServerConfig,
): boolean {
  if (config.includeTools && !config.includeTools.includes(tool.name)) {
    return false;
  }
  if (config.excludeTools?.includes(tool.name)) {
    return false;
  }
  return true;
}

export class McpManager {
  private static readonly instances = new Map<string, McpManager>();

  private readonly clients = new Map<string, McpClientLike>();
  private readonly clientToolUnsubscribers = new Map<string, () => void>();
  private readonly pluginServerConfigs = new Map<
    string,
    McpPluginServerContribution
  >();
  private readonly serverConfigs = new Map<string, McpServerConfig>();
  private readonly origins = new Map<string, McpConfigOrigin>();
  private readonly statuses = new Map<string, McpClientStatus>();
  private readonly listeners = new Set<McpManagerChangeListener>();
  private readonly loadConfig: (
    workspaceId: string,
  ) => Promise<McpConfigWithOrigins>;
  private readonly createClient: (
    serverName: string,
    config: McpServerConfig,
  ) => McpClientLike;
  private readonly onError: (error: unknown) => void;
  private initPromise: Promise<void> | null = null;
  private invalidationPromise: Promise<void> | null = null;
  private initialized = false;
  private settingsVersion?: string;
  private pendingSettings?: Promise<string>;
  private generation = 0;
  private tools: readonly McpTool[] | null = null;

  constructor(
    readonly workspaceId: string,
    options: McpManagerOptions = {},
  ) {
    this.loadConfig =
      options.loadConfig ??
      ((projectDirectory: string): Promise<McpConfigWithOrigins> =>
        loadMcpConfigWithOrigins({
          projectDirectory: isDefaultDirectory(projectDirectory)
            ? null
            : projectDirectory,
        }));
    this.createClient =
      options.createClient ??
      ((serverName: string, config: McpServerConfig): McpClientLike =>
        new McpClient(serverName, config));
    this.onError = options.onError ?? ((): void => undefined);
  }

  static getGlobalInstance(options: McpManagerOptions = {}): McpManager {
    const key = `global:${resolveOhbabyHome()}`;
    const existing = this.instances.get(key);
    if (existing) {
      return existing;
    }
    const manager = new McpManager(key, {
      ...options,
      loadConfig:
        options.loadConfig ??
        ((): Promise<McpConfigWithOrigins> =>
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
    if (existing) {
      return existing;
    }
    const manager = new McpManager(workspaceId, options);
    this.instances.set(workspaceId, manager);
    return manager;
  }

  /** Read the current settings after earlier work finishes. A hash does not encode edit order. */
  applySettingsVersion(
    readVersion: () => Promise<string>,
    intent: "admit" | "status" | "reconnect" = "admit",
  ): Promise<string> {
    const previous =
      this.pendingSettings?.catch(() => undefined) ?? Promise.resolve();
    const work = previous
      .then(async () => {
        const started = this.initialized || this.initPromise !== null;
        if (
          intent === "status" &&
          started &&
          this.settingsVersion !== undefined
        )
          return this.settingsVersion;
        const version = await readVersion();
        if (
          intent === "reconnect" ||
          (started &&
            this.settingsVersion !== undefined &&
            this.settingsVersion !== version)
        )
          await this.reload();
        this.settingsVersion = version;
        return version;
      })
      .finally(() => {
        if (this.pendingSettings === work) this.pendingSettings = undefined;
      });
    this.pendingSettings = work;
    return work;
  }

  static resetInstancesForTest(): void {
    this.instances.clear();
  }

  static async disposeAll(): Promise<void> {
    const managers = Array.from(this.instances.values());
    await Promise.all(managers.map((manager) => manager.dispose()));
    this.instances.clear();
  }

  async getAllTools(): Promise<readonly McpTool[]> {
    let latestTools: readonly McpTool[] = [];
    let listAttempts = 0;
    for (
      let generationChecks = 0;
      generationChecks < 3 && listAttempts < 2;
      generationChecks += 1
    ) {
      const generation = this.generation;
      await this.ensureInitialized();
      if (generation !== this.generation) {
        continue;
      }
      if (this.tools) {
        return this.tools;
      }
      listAttempts += 1;
      const tools: McpTool[] = [];
      for (const [serverName, client] of this.clients) {
        try {
          const config = this.serverConfigs.get(serverName) ?? client.config;
          const definitions = await client.listTools();
          for (const tool of definitions) {
            if (shouldIncludeTool(tool, config)) {
              tools.push(adaptMcpTool(tool, client));
            }
          }
          this.statuses.set(serverName, client.getStatus());
        } catch (error) {
          this.statuses.set(serverName, {
            error: errorMessage(error),
            status: "failed",
          });
          this.onError(error);
        }
      }
      latestTools = tools;
      if (generation === this.generation) {
        this.tools = tools;
        return tools;
      }
    }
    return latestTools;
  }

  async executeTool(
    serverName: string,
    toolName: string,
    params: Record<string, unknown>,
  ): Promise<McpCallToolResult> {
    await this.ensureInitialized();
    const client = this.clients.get(serverName);
    if (!client) {
      throw new Error(`MCP server "${serverName}" not found`);
    }
    return client.callTool(
      {
        arguments: params,
        name: toolName,
      },
      { timeout: client.config.timeout },
    );
  }

  async listResources(): Promise<readonly McpServerResourceDefinition[]> {
    await this.ensureInitialized();
    const resources: McpServerResourceDefinition[] = [];
    for (const [serverName, client] of this.clients) {
      try {
        const definitions = await client.listResources?.();
        for (const resource of definitions ?? []) {
          resources.push({ ...resource, serverName });
        }
        this.statuses.set(serverName, client.getStatus());
      } catch (error) {
        this.statuses.set(serverName, {
          error: errorMessage(error),
          status: "failed",
        });
        this.onError(error);
      }
    }
    return resources;
  }

  async readResource(
    serverName: string,
    uri: string,
  ): Promise<McpReadResourceResult> {
    await this.ensureInitialized();
    const client = this.clients.get(serverName);
    if (!client?.readResource) {
      throw new Error(`MCP server "${serverName}" not found`);
    }
    return client.readResource(uri);
  }

  async listPrompts(): Promise<readonly McpServerPromptDefinition[]> {
    await this.ensureInitialized();
    const prompts: McpServerPromptDefinition[] = [];
    for (const [serverName, client] of this.clients) {
      try {
        const definitions = await client.listPrompts?.();
        for (const prompt of definitions ?? []) {
          prompts.push({ ...prompt, serverName });
        }
        this.statuses.set(serverName, client.getStatus());
      } catch (error) {
        this.statuses.set(serverName, {
          error: errorMessage(error),
          status: "failed",
        });
        this.onError(error);
      }
    }
    return prompts;
  }

  async getPrompt(
    serverName: string,
    name: string,
    args?: Record<string, string>,
  ): Promise<McpGetPromptResult> {
    await this.ensureInitialized();
    const client = this.clients.get(serverName);
    if (!client?.getPrompt) {
      throw new Error(`MCP server "${serverName}" not found`);
    }
    return client.getPrompt(name, args);
  }

  async getStatus(): Promise<Record<string, McpClientStatus>> {
    await this.ensureInitialized();
    for (const [serverName, client] of this.clients) {
      const previous = this.statuses.get(serverName);
      const current = client.getStatus();
      if (previous?.status === "failed" && current.status !== "failed") {
        continue;
      }
      this.statuses.set(serverName, current);
    }
    return Object.fromEntries(this.statuses);
  }

  async getServerDetails(): Promise<
    readonly {
      name: string;
      origin: McpConfigOrigin;
      config: McpServerConfig;
    }[]
  > {
    await this.ensureInitialized();
    return [...this.serverConfigs].map(([name, config]) => ({
      name,
      config,
      origin: this.origins.get(name) ?? "global",
    }));
  }

  async getUnsupportedServerDetails(): Promise<
    readonly {
      name: string;
      origin: McpConfigOrigin;
      status: Extract<McpClientStatus, { status: "failed" | "disabled" }>;
    }[]
  > {
    await this.ensureInitialized();
    return [...this.origins].flatMap(([name, origin]) => {
      const status = this.statuses.get(name);
      if (
        this.serverConfigs.has(name) ||
        (status?.status !== "failed" && status?.status !== "disabled")
      ) {
        return [];
      }
      return [{ name, origin, status }];
    });
  }

  onChange(listener: McpManagerChangeListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  async reload(): Promise<void> {
    await this.invalidateAfterConfigChange();
    await this.ensureInitialized();
    await this.notifyChanged();
  }

  async registerPluginServers(
    pluginId: string,
    servers: McpPluginServerContribution,
  ): Promise<void> {
    this.pluginServerConfigs.set(pluginId, { ...servers });
    await this.invalidateAfterConfigChange();
    await this.notifyChanged();
  }

  async deregisterPlugin(pluginId: string): Promise<void> {
    if (!this.pluginServerConfigs.delete(pluginId)) {
      return;
    }
    await this.invalidateAfterConfigChange();
    await this.notifyChanged();
  }

  async dispose(): Promise<void> {
    await this.pendingSettings?.catch(this.onError);
    if (this.invalidationPromise) {
      await this.invalidationPromise;
    }
    for (const unsubscribe of this.clientToolUnsubscribers.values()) {
      unsubscribe();
    }
    this.clientToolUnsubscribers.clear();
    await Promise.allSettled(
      Array.from(this.clients.values()).map((client) => client.disconnect()),
    );
    this.clients.clear();
    this.serverConfigs.clear();
    this.origins.clear();
    this.statuses.clear();
    this.tools = null;
    this.initialized = false;
    this.initPromise = null;
  }

  private async ensureInitialized(): Promise<void> {
    if (this.invalidationPromise) {
      await this.invalidationPromise;
    }
    if (this.initialized) {
      return;
    }
    if (this.initPromise) {
      await this.initPromise;
      return;
    }

    this.initPromise = this.initialize();
    try {
      await this.initPromise;
      this.initialized = true;
    } finally {
      this.initPromise = null;
    }
  }

  private async initialize(): Promise<void> {
    let config;
    try {
      config = await this.loadConfig(this.workspaceId);
    } catch (error) {
      this.onError(error);
      return;
    }
    config = this.mergePluginServers(config);

    for (const [name, entry] of Object.entries(
      config.unsupportedServers ?? {},
    )) {
      this.origins.set(name, config.origins?.[name] ?? "global");
      if (entry.enabled) {
        this.statuses.set(name, { status: "failed", error: entry.error });
        this.onError(new Error(entry.error));
      } else {
        this.statuses.set(name, { status: "disabled" });
      }
    }

    const tasks = Object.entries(config.mcpServers).map(
      async ([serverName, serverConfig]) => {
        this.serverConfigs.set(serverName, serverConfig);
        this.origins.set(serverName, config.origins?.[serverName] ?? "global");
        if (!serverConfig.enabled) {
          this.statuses.set(serverName, { status: "disabled" });
          return;
        }

        const client = this.createClient(serverName, serverConfig);
        const unsubscribe = client.onToolsChanged?.(() => {
          this.handleClientToolsChanged(serverName, client);
        });
        if (unsubscribe) {
          this.clientToolUnsubscribers.set(serverName, unsubscribe);
        }
        try {
          await client.connect();
          this.clients.set(serverName, client);
          this.statuses.set(serverName, client.getStatus());
        } catch (error) {
          unsubscribe?.();
          this.clientToolUnsubscribers.delete(serverName);
          this.statuses.set(serverName, {
            error: errorMessage(error),
            status: "failed",
          });
          this.onError(error);
        }
      },
    );

    await Promise.all(tasks);
  }

  private mergePluginServers(
    config: McpConfigWithOrigins,
  ): McpConfigWithOrigins {
    const origins = { ...config.origins };
    const mcpServers = { ...config.mcpServers };
    for (const servers of this.pluginServerConfigs.values()) {
      for (const [serverName, serverConfig] of Object.entries(servers)) {
        if (
          !Object.hasOwn(mcpServers, serverName) &&
          !Object.hasOwn(config.unsupportedServers ?? {}, serverName)
        ) {
          mcpServers[serverName] = serverConfig;
          origins[serverName] = "plugin";
        }
      }
    }
    return { ...config, mcpServers, origins };
  }

  private async invalidateAfterConfigChange(): Promise<void> {
    this.generation += 1;
    const previousInvalidation = this.invalidationPromise;
    const pendingInitialization = this.initPromise;
    const invalidationPromise = (async (): Promise<void> => {
      if (previousInvalidation) {
        await previousInvalidation;
      }
      if (pendingInitialization) {
        try {
          await pendingInitialization;
        } catch (error) {
          this.onError(error);
        }
      }
      for (const unsubscribe of this.clientToolUnsubscribers.values()) {
        unsubscribe();
      }
      this.clientToolUnsubscribers.clear();
      const staleClients = Array.from(this.clients.values());
      this.clients.clear();
      this.serverConfigs.clear();
      this.origins.clear();
      this.statuses.clear();
      this.tools = null;
      this.initialized = false;
      this.initPromise = null;
      const results = await Promise.allSettled(
        staleClients.map((client) => client.disconnect()),
      );
      for (const result of results) {
        if (result.status === "rejected") {
          this.onError(result.reason);
        }
      }
    })();
    this.invalidationPromise = invalidationPromise;
    await invalidationPromise;
    if (this.invalidationPromise === invalidationPromise) {
      this.invalidationPromise = null;
    }
  }

  private handleClientToolsChanged(
    serverName: string,
    client: McpClientLike,
  ): void {
    if (this.clients.get(serverName) !== client) {
      return;
    }
    this.generation += 1;
    this.tools = null;
    this.statuses.set(serverName, client.getStatus());
    void this.notifyChanged().catch(this.onError);
  }

  private async notifyChanged(): Promise<void> {
    await Promise.all([...this.listeners].map(async (listener) => listener()));
  }
}
