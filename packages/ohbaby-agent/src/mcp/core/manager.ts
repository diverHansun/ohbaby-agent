import { compareCodeUnits } from "./ordering.js";
import { McpClient } from "./client.js";
import type {
  McpCallToolResult,
  McpClientLike,
  McpClientStatus,
  McpCoreConfigOrigin,
  McpCoreConfigWithOrigins,
  McpCoreManagerOptions,
  McpCoreServerConfig,
  McpGetPromptResult,
  McpManagerChangeListener,
  McpPluginServerContribution,
  McpReadResourceResult,
  McpServerPromptDefinition,
  McpServerResourceDefinition,
  McpToolDefinition,
} from "./types.js";

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function shouldIncludeTool(
  tool: McpToolDefinition,
  config: McpCoreServerConfig,
): boolean {
  if (config.includeTools && !config.includeTools.includes(tool.name)) {
    return false;
  }
  if (config.excludeTools?.includes(tool.name)) {
    return false;
  }
  return true;
}

export class McpManager<TTool> {
  private readonly clients = new Map<string, McpClientLike>();
  private readonly failedConnectionCleanups = new Set<Promise<void>>();
  private readonly clientToolUnsubscribers = new Map<string, () => void>();
  private readonly pluginServerConfigs = new Map<
    string,
    McpPluginServerContribution
  >();
  private readonly serverConfigs = new Map<string, McpCoreServerConfig>();
  private readonly origins = new Map<string, McpCoreConfigOrigin>();
  private readonly statuses = new Map<string, McpClientStatus>();
  private readonly listeners = new Set<McpManagerChangeListener>();
  private readonly loadConfig: (
    workspaceId: string,
  ) => Promise<McpCoreConfigWithOrigins>;
  private readonly createClient: (
    serverName: string,
    config: McpCoreServerConfig,
  ) => McpClientLike;
  private readonly onError: (error: unknown) => void;
  private readonly adaptTool: McpCoreManagerOptions<TTool>["adaptTool"];
  private initPromise: Promise<void> | null = null;
  private invalidationPromise: Promise<void> | null = null;
  private disposalPromise?: Promise<void>;
  private initialized = false;
  private settingsVersion?: string;
  private pendingSettings?: Promise<string>;
  private generation = 0;
  private tools: readonly TTool[] | null = null;

  constructor(
    readonly workspaceId: string,
    options: McpCoreManagerOptions<TTool>,
  ) {
    this.loadConfig = options.loadConfig;
    this.adaptTool = options.adaptTool;
    this.createClient =
      options.createClient ??
      ((serverName: string, config: McpCoreServerConfig): McpClientLike =>
        new McpClient(serverName, config));
    this.onError = options.onError ?? ((): void => undefined);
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

  async getAllTools(): Promise<readonly TTool[]> {
    let latestTools: readonly TTool[] = [];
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
      const tools: TTool[] = [];
      for (const [serverName, client] of [...this.clients].sort(
        ([left], [right]) => compareCodeUnits(left, right),
      )) {
        try {
          const config = this.serverConfigs.get(serverName) ?? client.config;
          const definitions = await client.listTools();
          if (this.clients.get(serverName) !== client) continue;
          for (const tool of [...definitions].sort((left, right) =>
            compareCodeUnits(left.name, right.name),
          )) {
            if (shouldIncludeTool(tool, config)) {
              tools.push(this.adaptTool(tool, client));
            }
          }
          this.statuses.set(serverName, client.getStatus());
        } catch (error) {
          if (this.clients.get(serverName) !== client) continue;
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
        if (this.clients.get(serverName) !== client) continue;
        for (const resource of definitions ?? []) {
          resources.push({ ...resource, serverName });
        }
        this.statuses.set(serverName, client.getStatus());
      } catch (error) {
        if (this.clients.get(serverName) !== client) continue;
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
        if (this.clients.get(serverName) !== client) continue;
        for (const prompt of definitions ?? []) {
          prompts.push({ ...prompt, serverName });
        }
        this.statuses.set(serverName, client.getStatus());
      } catch (error) {
        if (this.clients.get(serverName) !== client) continue;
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
      origin: McpCoreConfigOrigin;
      config: McpCoreServerConfig;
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
      origin: McpCoreConfigOrigin;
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
    if (this.disposalPromise) return;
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

  dispose(): Promise<void> {
    this.disposalPromise ??= Promise.resolve()
      .then(() => this.pendingSettings?.catch(this.onError))
      .then(() => this.invalidateAfterConfigChange());
    return this.disposalPromise;
  }

  private async ensureInitialized(): Promise<void> {
    while (this.invalidationPromise) {
      await this.invalidationPromise;
    }
    if (this.disposalPromise || this.initialized) {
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
          // A timed-out connect can report failure before its transport finishes closing.
          const cleanup = client.disconnect().catch(this.onError);
          this.failedConnectionCleanups.add(cleanup);
          const removeCleanup = (): void => {
            this.failedConnectionCleanups.delete(cleanup);
          };
          void cleanup.then(removeCleanup, removeCleanup);
          this.onError(error);
        }
      },
    );

    await Promise.all(tasks);
  }

  private mergePluginServers(
    config: McpCoreConfigWithOrigins,
  ): McpCoreConfigWithOrigins {
    const origins = new Map(Object.entries(config.origins ?? {}));
    const mcpServers = new Map(Object.entries(config.mcpServers));
    for (const servers of this.pluginServerConfigs.values()) {
      for (const [serverName, serverConfig] of Object.entries(servers)) {
        if (
          !mcpServers.has(serverName) &&
          !Object.hasOwn(config.unsupportedServers ?? {}, serverName)
        ) {
          mcpServers.set(serverName, serverConfig);
          origins.set(serverName, "plugin");
        }
      }
    }
    return {
      ...config,
      mcpServers: Object.fromEntries(mcpServers),
      origins: Object.fromEntries(origins),
    };
  }

  private async invalidateAfterConfigChange(): Promise<void> {
    this.generation += 1;
    const previousInvalidation = this.invalidationPromise;
    const invalidationPromise = (async (): Promise<void> => {
      if (previousInvalidation) {
        await previousInvalidation;
      }
      const pendingInitialization = this.initPromise;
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
      const results = await Promise.allSettled([
        ...staleClients.map((client) => client.disconnect()),
        ...this.failedConnectionCleanups,
      ]);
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
    if (this.disposalPromise) return;
    await Promise.all([...this.listeners].map(async (listener) => listener()));
  }
}
