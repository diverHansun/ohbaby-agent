import { describe, expect, it, vi } from "vitest";
import type { McpServersConfig } from "../../config/index.js";
import { resolveDefaultDirectory } from "../../paths/index.js";
import { McpManager } from "../index.js";
import type {
  McpCallToolResult,
  McpClientLike,
  McpClientStatus,
  McpGetPromptResult,
  McpPromptDefinition,
  McpReadResourceResult,
  McpResourceDefinition,
  McpServerMetadata,
  McpToolDefinition,
} from "../types.js";

function createFakeClient(input: {
  readonly name: string;
  readonly tools?: readonly McpToolDefinition[];
  readonly connectError?: Error;
  readonly result?: McpCallToolResult;
}): McpClientLike {
  let status: McpClientStatus = { status: "disconnected" };
  const tools = input.tools ?? [
    {
      inputSchema: { type: "object" },
      name: "echo",
    },
  ];

  return {
    name: input.name,
    config: {
      args: [],
      command: "mock",
      enabled: true,
      timeout: 5000,
      trust: false,
      type: "stdio",
    },
    callTool(): Promise<McpCallToolResult> {
      return Promise.resolve(
        input.result ?? {
          content: [{ text: `${input.name} result`, type: "text" }],
        },
      );
    },
    connect(): Promise<void> {
      if (input.connectError) {
        status = {
          error: input.connectError.message,
          status: "failed",
        };
        return Promise.reject(input.connectError);
      }
      status = { status: "connected", toolCount: tools.length };
      return Promise.resolve();
    },
    disconnect: vi.fn(() => {
      status = { status: "disconnected" };
      return Promise.resolve();
    }),
    getStatus(): McpClientStatus {
      return status;
    },
    getServerMetadata(): McpServerMetadata {
      return { capabilities: {} };
    },
    getPrompt(): Promise<McpGetPromptResult> {
      return Promise.reject(new Error("prompts not configured"));
    },
    listTools(): Promise<readonly McpToolDefinition[]> {
      return Promise.resolve(tools);
    },
    listPrompts(): Promise<readonly McpPromptDefinition[]> {
      return Promise.resolve([]);
    },
    listResources(): Promise<readonly McpResourceDefinition[]> {
      return Promise.resolve([]);
    },
    readResource(): Promise<McpReadResourceResult> {
      return Promise.reject(new Error("resources not configured"));
    },
  };
}

function createChangingFakeClient(input: {
  readonly name: string;
  readonly initialTools: readonly McpToolDefinition[];
}): McpClientLike & {
  emitToolsChanged(): void;
  setTools(tools: readonly McpToolDefinition[]): void;
} {
  let tools = input.initialTools;
  const listeners = new Set<(serverName: string) => void | Promise<void>>();
  const client = createFakeClient({ name: input.name, tools });
  return {
    ...client,
    emitToolsChanged(): void {
      for (const listener of listeners) {
        void listener(input.name);
      }
    },
    listTools(): Promise<readonly McpToolDefinition[]> {
      return Promise.resolve(tools);
    },
    onToolsChanged(listener: (serverName: string) => void | Promise<void>) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    setTools(nextTools: readonly McpToolDefinition[]): void {
      tools = nextTools;
    },
  };
}

function createDeferred(): {
  readonly promise: Promise<void>;
  readonly resolve: () => void;
} {
  let resolve!: () => void;
  const promise = new Promise<void>((promiseResolve) => {
    resolve = promiseResolve;
  });
  return { promise, resolve };
}

describe("McpManager", () => {
  it("retires failed connection cleanup when the cleanup error reporter throws", async () => {
    const connectError = new Error("connection failed");
    const disconnectError = new Error("disconnect failed");
    const client = createFakeClient({ name: "local", connectError });
    const onError = vi.fn((error: unknown): void => {
      if (error === disconnectError) throw new Error("reporter failed");
    });
    const manager = new McpManager("workspace-a", {
      createClient: (): McpClientLike => ({
        ...client,
        disconnect: (): Promise<void> => Promise.reject(disconnectError),
      }),
      loadConfig: (): Promise<McpServersConfig> =>
        Promise.resolve({ mcpServers: { local: client.config } }),
      onError,
    });

    await expect(manager.getStatus()).resolves.toMatchObject({
      local: { status: "failed" },
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    await manager.dispose();

    expect(onError.mock.calls).toEqual([[connectError], [disconnectError]]);
  });

  it.each(["reload", "dispose"] as const)(
    "keeps ownership of timed-out client cleanup during %s",
    async (operation) => {
      const cleanup = createDeferred();
      const failed = createFakeClient({
        name: "local",
        connectError: new Error("connection deadline exceeded"),
      });
      const healthy = createFakeClient({ name: "local" });
      const disconnect = vi.fn(() => cleanup.promise);
      const createClient = vi
        .fn(() => healthy)
        .mockReturnValueOnce({ ...failed, disconnect });
      const manager = new McpManager("workspace-a", {
        createClient,
        loadConfig: (): Promise<McpServersConfig> =>
          Promise.resolve({ mcpServers: { local: failed.config } }),
      });

      expect(await manager.getStatus()).toMatchObject({
        local: { status: "failed" },
      });
      let finished = false;
      const completion = manager[operation]().then(() => {
        finished = true;
      });
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(disconnect).toHaveBeenCalledTimes(1);
        expect(finished).toBe(false);
        expect(createClient).toHaveBeenCalledTimes(1);
      } finally {
        cleanup.resolve();
        await completion;
        await manager.dispose();
      }
      expect(createClient).toHaveBeenCalledTimes(
        operation === "reload" ? 2 : 1,
      );
    },
  );

  it("closes a connection being initialized when disposed", async () => {
    const started = createDeferred();
    const finishConnection = createDeferred();
    const client = createFakeClient({ name: "local" });
    const disconnect = vi.fn(() => client.disconnect());
    const manager = new McpManager("workspace-a", {
      createClient: (): McpClientLike => ({
        ...client,
        async connect(): Promise<void> {
          started.resolve();
          await finishConnection.promise;
          await client.connect();
        },
        disconnect,
      }),
      loadConfig: (): Promise<McpServersConfig> =>
        Promise.resolve({ mcpServers: { local: client.config } }),
    });
    const status = manager.getStatus();
    await started.promise;
    const disposes = manager.dispose();
    await new Promise<void>((resolve) => setImmediate(resolve));
    finishConnection.resolve();
    await Promise.all([status, disposes]);
    expect(disconnect).toHaveBeenCalledTimes(1);
  });

  it("does not start replacement clients when a reload overlaps disposal", async () => {
    const closing = createDeferred();
    const allowClose = createDeferred();
    const client = createFakeClient({ name: "local" });
    const createClient = vi.fn(
      (): McpClientLike => ({
        ...client,
        disconnect: (): Promise<void> => {
          closing.resolve();
          return allowClose.promise;
        },
      }),
    );
    const manager = new McpManager("workspace-a", {
      createClient,
      loadConfig: (): Promise<McpServersConfig> =>
        Promise.resolve({ mcpServers: { local: client.config } }),
    });

    await manager.getStatus();
    const reload = manager.reload();
    await closing.promise;
    const disposal = manager.dispose();
    allowClose.resolve();
    await Promise.all([reload, disposal]);
    expect(createClient).toHaveBeenCalledTimes(1);
  });

  it("waits for all queued invalidations before initializing replacements", async () => {
    const closing = createDeferred();
    const allowClose = createDeferred();
    const allowConfig = createDeferred();
    const client = createFakeClient({ name: "local" });
    const config = { mcpServers: { local: client.config } };
    const loadConfig = vi.fn(() => allowConfig.promise.then(() => config));
    loadConfig.mockResolvedValueOnce(config);
    const createClient = vi
      .fn(() => client)
      .mockReturnValueOnce({
        ...client,
        disconnect: () => {
          closing.resolve();
          return allowClose.promise;
        },
      });
    const manager = new McpManager("workspace-a", { createClient, loadConfig });

    await manager.getStatus();
    const first = manager.reload();
    await closing.promise;
    const tools = manager.getAllTools();
    const second = manager.reload();
    allowClose.resolve();
    try {
      await new Promise<void>((resolve) => setImmediate(resolve));
    } finally {
      allowConfig.resolve();
      await Promise.all([first, second, tools]);
      await manager.dispose();
    }
    expect(loadConfig).toHaveBeenCalledTimes(2);
    expect(createClient).toHaveBeenCalledTimes(2);
  });

  it.each(["getAllTools", "listResources", "listPrompts"] as const)(
    "discards late %s results when the client is disposed",
    async (operation) => {
      const started = createDeferred();
      const connectionClosed = createDeferred();
      const listUntilDisconnect = async (): Promise<never> => {
        started.resolve();
        await connectionClosed.promise;
        throw new Error("Connection closed while listing");
      };
      const client = createFakeClient({ name: "local" });
      const manager = new McpManager("workspace-a", {
        createClient: (): McpClientLike => ({
          ...client,
          listTools: listUntilDisconnect,
          listResources: listUntilDisconnect,
          listPrompts: listUntilDisconnect,
          async disconnect(): Promise<void> {
            connectionClosed.resolve();
            await client.disconnect();
          },
        }),
        loadConfig: (): Promise<McpServersConfig> =>
          Promise.resolve({ mcpServers: { local: client.config } }),
      });
      const results = manager[operation]();
      await started.promise;
      await manager.dispose();
      expect(await results).toEqual([]);
      expect(await manager.getStatus()).toEqual({});
    },
  );

  it("reports unsupported manual servers without connecting a same-name plugin", async () => {
    const config = createFakeClient({ name: "healthy" }).config;
    const error =
      "Old SSE transport in /project/.ohbaby/mcp/settings.json (obsolete)";
    const createClient = vi.fn((name: string) => createFakeClient({ name }));
    const onError = vi.fn();
    const manager = new McpManager("workspace-a", {
      createClient,
      onError,
      loadConfig: () =>
        Promise.resolve({
          mcpServers: { healthy: config },
          origins: { obsolete: "project", disabled: "global" },
          unsupportedServers: {
            obsolete: { enabled: true, error },
            disabled: { enabled: false, error },
          },
        }),
    });
    await manager.registerPluginServers("plugin", {
      obsolete: config,
      disabled: config,
      independent: config,
    });

    expect(await manager.getStatus()).toEqual({
      obsolete: { status: "failed", error },
      disabled: { status: "disabled" },
      healthy: { status: "connected", toolCount: 1 },
      independent: { status: "connected", toolCount: 1 },
    });
    expect(await manager.getUnsupportedServerDetails()).toEqual([
      {
        name: "obsolete",
        origin: "project",
        status: { status: "failed", error },
      },
      { name: "disabled", origin: "global", status: { status: "disabled" } },
    ]);
    expect(createClient.mock.calls.map(([name]) => name)).toEqual([
      "healthy",
      "independent",
    ]);
    expect(onError).toHaveBeenCalledTimes(1);
    expect(onError).toHaveBeenCalledWith(new Error(error));
  });

  it("lazy loads config only on first tool access and reuses the init promise", async () => {
    const loadConfig = vi.fn(
      (): Promise<McpServersConfig> =>
        Promise.resolve({
          mcpServers: {
            first: {
              args: [],
              command: "mock",
              enabled: true,
              timeout: 5000,
              trust: false,
              type: "stdio" as const,
            },
          },
        }),
    );
    const manager = new McpManager("workspace-a", {
      createClient: (name: string): McpClientLike => createFakeClient({ name }),
      loadConfig,
    });

    expect(loadConfig).not.toHaveBeenCalled();

    const [first, second] = await Promise.all([
      manager.getAllTools(),
      manager.getAllTools(),
    ]);

    expect(loadConfig).toHaveBeenCalledTimes(1);
    expect(first).toHaveLength(1);
    expect(second).toHaveLength(1);
    expect(first[0].name).toBe("mcp_s5_first_t4_echo");
  });

  it.each(["z", "A"])(
    "sorts raw server and tool names regardless of which server connects first (%s)",
    async (first) => {
      const gate = createDeferred();
      const connected: string[] = [];
      const config = createFakeClient({ name: "A" }).config;
      const manager = new McpManager("test", {
        loadConfig: (): Promise<McpServersConfig> =>
          Promise.resolve({ mcpServers: { z: config, A: config } }),
        createClient: (name): McpClientLike => {
          const client = createFakeClient({
            name,
            tools: ["z", "A"].map((tool) => ({
              name: tool,
              inputSchema: { type: "object" },
            })),
          });
          return {
            ...client,
            async connect(): Promise<void> {
              if (name !== first) await gate.promise;
              await client.connect();
              connected.push(name);
            },
          };
        },
      });
      const listing = manager.getAllTools();
      try {
        await vi.waitFor(() => {
          expect(connected).toEqual([first]);
        });
      } finally {
        gate.resolve();
      }
      const tools = await listing;
      expect(tools.map((tool) => [tool.mcpServer, tool.mcpToolName])).toEqual([
        ["A", "A"],
        ["A", "z"],
        ["z", "A"],
        ["z", "z"],
      ]);
      await manager.dispose();
    },
  );

  it("filters tools by includeTools and excludeTools before adapting", async () => {
    const manager = new McpManager("workspace-a", {
      createClient: (name: string): McpClientLike =>
        createFakeClient({
          name,
          tools: [
            { inputSchema: { type: "object" }, name: "read" },
            { inputSchema: { type: "object" }, name: "write" },
            { inputSchema: { type: "object" }, name: "delete" },
          ],
        }),
      loadConfig: (): Promise<McpServersConfig> =>
        Promise.resolve({
          mcpServers: {
            fs: {
              args: [],
              command: "mock",
              enabled: true,
              excludeTools: ["delete"],
              includeTools: ["read"],
              timeout: 5000,
              trust: false,
              type: "stdio",
            },
          },
        }),
    });

    await expect(manager.getAllTools()).resolves.toEqual([
      expect.objectContaining({
        mcpToolName: "read",
        name: "mcp_s2_fs_t4_read",
      }),
    ]);
  });

  it("does not cache an in-flight tool list after a newer list_changed revision", async () => {
    const staleGate = createDeferred();
    const listeners = new Set<(serverName: string) => void | Promise<void>>();
    let listCalls = 0;
    let tools: readonly McpToolDefinition[] = [
      { inputSchema: { type: "object" }, name: "initial" },
    ];
    const client: McpClientLike = {
      ...createFakeClient({ name: "server" }),
      listTools: async () => {
        listCalls += 1;
        const snapshot = tools;
        if (listCalls === 2) {
          await staleGate.promise;
        }
        return snapshot;
      },
      onToolsChanged(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };
    const manager = new McpManager("workspace-a", {
      createClient: (): McpClientLike => client,
      loadConfig: (): Promise<McpServersConfig> =>
        Promise.resolve({
          mcpServers: {
            server: {
              args: [],
              command: "mock",
              enabled: true,
              timeout: 5000,
              trust: false,
              type: "stdio",
            },
          },
        }),
    });
    await manager.getAllTools();

    tools = [{ inputSchema: { type: "object" }, name: "stale" }];
    for (const listener of listeners) {
      void listener("server");
    }
    const refresh = manager.getAllTools();
    await vi.waitFor(() => {
      expect(listCalls).toBe(2);
    });
    tools = [{ inputSchema: { type: "object" }, name: "latest" }];
    for (const listener of listeners) {
      void listener("server");
    }
    staleGate.resolve();

    await expect(refresh).resolves.toEqual([
      expect.objectContaining({ name: "mcp_s6_server_t6_latest" }),
    ]);
    await expect(manager.getAllTools()).resolves.toEqual([
      expect.objectContaining({ name: "mcp_s6_server_t6_latest" }),
    ]);
  });

  it("returns a tool snapshot after bounded retries during repeated list changes", async () => {
    const listeners = new Set<(serverName: string) => void | Promise<void>>();
    let listCalls = 0;
    const client: McpClientLike = {
      ...createFakeClient({ name: "server" }),
      listTools(): Promise<readonly McpToolDefinition[]> {
        listCalls += 1;
        if (listCalls <= 3) {
          for (const listener of listeners) {
            void listener("server");
          }
        }
        return Promise.resolve([
          {
            inputSchema: { type: "object" },
            name: `version_${String(listCalls)}`,
          },
        ]);
      },
      onToolsChanged(listener) {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
    };
    const manager = new McpManager("workspace-a", {
      createClient: (): McpClientLike => client,
      loadConfig: (): Promise<McpServersConfig> =>
        Promise.resolve({
          mcpServers: {
            server: {
              args: [],
              command: "mock",
              enabled: true,
              timeout: 5000,
              trust: false,
              type: "stdio",
            },
          },
        }),
    });

    await expect(manager.getAllTools()).resolves.toEqual([
      expect.objectContaining({ mcpToolName: "version_2" }),
    ]);
    expect(listCalls).toBe(2);
  });

  it("isolates failing servers and reports status for disabled and failed entries", async () => {
    const manager = new McpManager("workspace-a", {
      createClient: (name: string): McpClientLike =>
        createFakeClient({
          connectError: name === "bad" ? new Error("boom") : undefined,
          name,
        }),
      loadConfig: (): Promise<McpServersConfig> =>
        Promise.resolve({
          mcpServers: {
            bad: {
              args: [],
              command: "mock",
              enabled: true,
              timeout: 5000,
              trust: false,
              type: "stdio",
            },
            disabled: {
              args: [],
              command: "mock",
              enabled: false,
              timeout: 5000,
              trust: false,
              type: "stdio",
            },
            good: {
              args: [],
              command: "mock",
              enabled: true,
              timeout: 5000,
              trust: false,
              type: "stdio",
            },
          },
        }),
    });

    await expect(manager.getAllTools()).resolves.toEqual([
      expect.objectContaining({ name: "mcp_s4_good_t4_echo" }),
    ]);
    await expect(manager.getStatus()).resolves.toMatchObject({
      bad: { error: "boom", status: "failed" },
      disabled: { status: "disabled" },
      good: { status: "connected", toolCount: 1 },
    });
  });

  it("executes tools through the selected server client", async () => {
    const manager = new McpManager("workspace-a", {
      createClient: (name: string): McpClientLike => createFakeClient({ name }),
      loadConfig: (): Promise<McpServersConfig> =>
        Promise.resolve({
          mcpServers: {
            fs: {
              args: [],
              command: "mock",
              enabled: true,
              timeout: 5000,
              trust: false,
              type: "stdio",
            },
          },
        }),
    });

    await expect(
      manager.executeTool("fs", "echo", { value: "hello" }),
    ).resolves.toMatchObject({
      content: [{ text: "fs result", type: "text" }],
    });
    await expect(manager.executeTool("missing", "echo", {})).rejects.toThrow(
      'MCP server "missing" not found',
    );
  });

  it("invalidates cached tools and notifies listeners when a client changes tools", async () => {
    const client = createChangingFakeClient({
      initialTools: [{ inputSchema: { type: "object" }, name: "echo" }],
      name: "fs",
    });
    const manager = new McpManager("workspace-a", {
      createClient: (): McpClientLike => client,
      loadConfig: (): Promise<McpServersConfig> =>
        Promise.resolve({
          mcpServers: {
            fs: {
              args: [],
              command: "mock",
              enabled: true,
              timeout: 5000,
              trust: false,
              type: "stdio",
            },
          },
        }),
    });
    const listener = vi.fn();
    manager.onChange(listener);

    await expect(manager.getAllTools()).resolves.toEqual([
      expect.objectContaining({ name: "mcp_s2_fs_t4_echo" }),
    ]);

    client.setTools([{ inputSchema: { type: "object" }, name: "updated" }]);
    client.emitToolsChanged();

    expect(listener).toHaveBeenCalledTimes(1);
    await expect(manager.getAllTools()).resolves.toEqual([
      expect.objectContaining({ name: "mcp_s2_fs_t7_updated" }),
    ]);
  });

  it("lists resources and prompts with their source server names", async () => {
    const manager = new McpManager("workspace-a", {
      createClient: (name: string): McpClientLike => ({
        ...createFakeClient({ name }),
        getPrompt(promptName: string): Promise<McpGetPromptResult> {
          return Promise.resolve({
            messages: [
              {
                content: { text: `prompt ${promptName}`, type: "text" },
                role: "user",
              },
            ],
          });
        },
        getServerMetadata(): McpServerMetadata {
          return { capabilities: { prompts: {}, resources: {} } };
        },
        listPrompts(): Promise<readonly McpPromptDefinition[]> {
          return Promise.resolve([
            { description: "Prompt", name: "summarize" },
          ]);
        },
        listResources(): Promise<readonly McpResourceDefinition[]> {
          return Promise.resolve([
            {
              mimeType: "text/plain",
              name: "Readme",
              uri: "file:///README.md",
            },
          ]);
        },
        readResource(uri: string): Promise<McpReadResourceResult> {
          return Promise.resolve({
            contents: [{ text: `resource ${uri}`, type: "text", uri }],
          });
        },
      }),
      loadConfig: (): Promise<McpServersConfig> =>
        Promise.resolve({
          mcpServers: {
            fs: {
              args: [],
              command: "mock",
              enabled: true,
              timeout: 5000,
              trust: false,
              type: "stdio",
            },
          },
        }),
    });

    await expect(manager.listResources()).resolves.toEqual([
      {
        mimeType: "text/plain",
        name: "Readme",
        serverName: "fs",
        uri: "file:///README.md",
      },
    ]);
    await expect(manager.listPrompts()).resolves.toEqual([
      { description: "Prompt", name: "summarize", serverName: "fs" },
    ]);
    await expect(
      manager.readResource("fs", "file:///README.md"),
    ).resolves.toEqual({
      contents: [
        {
          text: "resource file:///README.md",
          type: "text",
          uri: "file:///README.md",
        },
      ],
    });
    await expect(manager.getPrompt("fs", "summarize")).resolves.toEqual({
      messages: [
        { content: { text: "prompt summarize", type: "text" }, role: "user" },
      ],
    });
  });

  it("isolates resource and prompt discovery failures per server", async () => {
    const onError = vi.fn();
    const manager = new McpManager("workspace-a", {
      createClient: (name: string): McpClientLike => ({
        ...createFakeClient({ name }),
        listPrompts(): Promise<readonly McpPromptDefinition[]> {
          if (name === "bad") {
            return Promise.reject(new Error("prompt boom"));
          }
          return Promise.resolve([{ name: "summarize" }]);
        },
        listResources(): Promise<readonly McpResourceDefinition[]> {
          if (name === "bad") {
            return Promise.reject(new Error("resource boom"));
          }
          return Promise.resolve([{ uri: "file:///README.md" }]);
        },
      }),
      loadConfig: (): Promise<McpServersConfig> =>
        Promise.resolve({
          mcpServers: {
            bad: {
              args: [],
              command: "mock",
              enabled: true,
              timeout: 5000,
              trust: false,
              type: "stdio",
            },
            good: {
              args: [],
              command: "mock",
              enabled: true,
              timeout: 5000,
              trust: false,
              type: "stdio",
            },
          },
        }),
      onError,
    });

    await expect(manager.listResources()).resolves.toEqual([
      { serverName: "good", uri: "file:///README.md" },
    ]);
    await expect(manager.listPrompts()).resolves.toEqual([
      { name: "summarize", serverName: "good" },
    ]);
    await expect(manager.getStatus()).resolves.toMatchObject({
      bad: { error: "prompt boom", status: "failed" },
      good: { status: "connected", toolCount: 1 },
    });
    expect(onError).toHaveBeenCalledTimes(2);
  });

  it("registers plugin-provided servers without overriding manual config", async () => {
    const seenConfigs: string[] = [];
    const manager = new McpManager("workspace-a", {
      createClient: (name: string, config): McpClientLike => {
        seenConfigs.push(
          `${name}:${config.type === "stdio" ? config.command : "remote"}`,
        );
        return createFakeClient({ name });
      },
      loadConfig: (): Promise<McpServersConfig> =>
        Promise.resolve({
          mcpServers: {
            shared: {
              args: [],
              command: "manual",
              enabled: true,
              timeout: 5000,
              trust: false,
              type: "stdio",
            },
          },
        }),
    });

    await manager.registerPluginServers("example-plugin", {
      pluginOnly: {
        args: [],
        command: "plugin-only",
        enabled: true,
        timeout: 5000,
        trust: false,
        type: "stdio",
      },
      shared: {
        args: [],
        command: "plugin-shared",
        enabled: true,
        timeout: 5000,
        trust: false,
        type: "stdio",
      },
    });

    await expect(manager.getAllTools()).resolves.toEqual([
      expect.objectContaining({ name: "mcp_s10_pluginOnly_t4_echo" }),
      expect.objectContaining({ name: "mcp_s6_shared_t4_echo" }),
    ]);
    expect(seenConfigs).toEqual(["shared:manual", "pluginOnly:plugin-only"]);
  });

  it.each(["toString", "__proto__"])(
    "registers and attributes a plugin server named %s",
    async (name) => {
      const client = createFakeClient({ name });
      const manager = new McpManager("workspace-a", {
        createClient: (): McpClientLike => client,
        loadConfig: (): Promise<McpServersConfig> =>
          Promise.resolve({ mcpServers: {} }),
      });
      try {
        await manager.registerPluginServers("example-plugin", {
          [name]: client.config,
        });
        await expect(manager.getServerDetails()).resolves.toMatchObject([
          { name, origin: "plugin", config: client.config },
        ]);
      } finally {
        await manager.dispose();
      }
    },
  );

  it("deregisters plugin-provided servers and notifies listeners", async () => {
    const manager = new McpManager("workspace-a", {
      createClient: (name: string): McpClientLike => createFakeClient({ name }),
      loadConfig: (): Promise<McpServersConfig> =>
        Promise.resolve({
          mcpServers: {},
        }),
    });
    const listener = vi.fn();
    manager.onChange(listener);
    await manager.registerPluginServers("example-plugin", {
      pluginOnly: {
        args: [],
        command: "plugin-only",
        enabled: true,
        timeout: 5000,
        trust: false,
        type: "stdio",
      },
    });

    await expect(manager.getAllTools()).resolves.toEqual([
      expect.objectContaining({ name: "mcp_s10_pluginOnly_t4_echo" }),
    ]);

    await manager.deregisterPlugin("example-plugin");

    await expect(manager.getAllTools()).resolves.toEqual([]);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("waits for stale clients to disconnect before reconnecting plugin config changes", async () => {
    const disconnectGate = createDeferred();
    const disconnect = vi.fn(() => disconnectGate.promise);
    const createdClients: string[] = [];
    const manager = new McpManager("workspace-a", {
      createClient: (name: string): McpClientLike => {
        createdClients.push(name);
        return {
          ...createFakeClient({ name }),
          disconnect,
        };
      },
      loadConfig: (): Promise<McpServersConfig> =>
        Promise.resolve({
          mcpServers: {
            manual: {
              args: [],
              command: "manual",
              enabled: true,
              timeout: 5000,
              trust: false,
              type: "stdio",
            },
          },
        }),
    });

    await expect(manager.getAllTools()).resolves.toHaveLength(1);

    const registration = manager.registerPluginServers("example-plugin", {
      pluginOnly: {
        args: [],
        command: "plugin-only",
        enabled: true,
        timeout: 5000,
        trust: false,
        type: "stdio",
      },
    });
    const refreshedTools = manager.getAllTools();
    await Promise.resolve();

    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(createdClients).toEqual(["manual"]);

    disconnectGate.resolve();
    await registration;
    await expect(refreshedTools).resolves.toHaveLength(2);
    expect(createdClients).toEqual(["manual", "manual", "pluginOnly"]);
  });

  it("waits for in-flight initialization before applying plugin config changes", async () => {
    const connectGate = createDeferred();
    const disconnect = vi.fn(() => Promise.resolve());
    const createdClients: string[] = [];
    const manager = new McpManager("workspace-a", {
      createClient: (name: string): McpClientLike => {
        createdClients.push(name);
        const creationIndex = createdClients.length;
        let status: McpClientStatus = { status: "disconnected" };
        return {
          name,
          config: {
            args: [],
            command: "mock",
            enabled: true,
            timeout: 5000,
            trust: false,
            type: "stdio",
          },
          callTool(): Promise<McpCallToolResult> {
            return Promise.resolve({ content: [] });
          },
          async connect(): Promise<void> {
            if (name === "manual" && creationIndex === 1) {
              await connectGate.promise;
            }
            status = { status: "connected", toolCount: 1 };
          },
          disconnect,
          getStatus(): McpClientStatus {
            return status;
          },
          listTools(): Promise<readonly McpToolDefinition[]> {
            return Promise.resolve([
              { inputSchema: { type: "object" }, name: "echo" },
            ]);
          },
        };
      },
      loadConfig: (): Promise<McpServersConfig> =>
        Promise.resolve({
          mcpServers: {
            manual: {
              args: [],
              command: "manual",
              enabled: true,
              timeout: 5000,
              trust: false,
              type: "stdio",
            },
          },
        }),
    });

    const initialTools = manager.getAllTools();
    await Promise.resolve();

    const registration = manager.registerPluginServers("example-plugin", {
      pluginOnly: {
        args: [],
        command: "plugin-only",
        enabled: true,
        timeout: 5000,
        trust: false,
        type: "stdio",
      },
    });
    const refreshedTools = manager.getAllTools();
    await Promise.resolve();

    expect(createdClients).toEqual(["manual"]);

    connectGate.resolve();
    await expect(initialTools).resolves.toEqual(expect.any(Array));
    await registration;
    await expect(refreshedTools).resolves.toHaveLength(2);
    expect(disconnect).toHaveBeenCalledTimes(1);
    expect(createdClients).toEqual(["manual", "manual", "pluginOnly"]);
  });

  it("reuses singleton instances by workspace and disposes them for tests", async () => {
    McpManager.resetInstancesForTest();
    const first = McpManager.getInstance("workspace-a");
    const second = McpManager.getInstance("workspace-a");
    const other = McpManager.getInstance("workspace-b");

    expect(first).toBe(second);
    expect(first).not.toBe(other);

    await McpManager.disposeAll();
    expect(McpManager.getInstance("workspace-a")).not.toBe(first);
  });

  it("shares the global manager with the default directory and disposes it once", async () => {
    McpManager.resetInstancesForTest();
    const directory = resolveDefaultDirectory();
    const global = McpManager.getGlobalInstance();
    const dispose = vi.spyOn(global, "dispose");

    try {
      expect(McpManager.getInstance(directory)).toBe(global);
      await McpManager.disposeAll();
      expect(dispose).toHaveBeenCalledOnce();

      const replacement = McpManager.getGlobalInstance();
      expect(replacement).not.toBe(global);
      expect(McpManager.getInstance(directory)).toBe(replacement);
    } finally {
      await McpManager.disposeAll();
    }
  });
});

describe("MCP explicit reload completion", () => {
  it("joins a shared version reload and applies the next version only after it finishes", async () => {
    const manager = new McpManager("shared", {
      loadConfig: (): Promise<McpServersConfig> =>
        Promise.resolve({ mcpServers: {} }),
    });
    await manager.applySettingsVersion(() => Promise.resolve("v1"));
    await manager.getAllTools();
    const reload = vi.spyOn(manager, "reload");
    const entered = createDeferred();
    const release = createDeferred();
    const unsubscribe = manager.onChange(async () => {
      entered.resolve();
      await release.promise;
    });
    try {
      const first = manager.applySettingsVersion(() => Promise.resolve("v2"));
      await entered.promise;
      const same = manager.applySettingsVersion(() => Promise.resolve("v2"));
      const next = manager.applySettingsVersion(() => Promise.resolve("v3"));
      release.resolve();
      await Promise.all([first, same, next]);
      await manager.applySettingsVersion(() => Promise.resolve("v3"));
      expect(reload).toHaveBeenCalledTimes(2);
    } finally {
      release.resolve();
      unsubscribe();
      await manager.dispose();
    }
  });

  it.each([true, false])(
    "applies the disk state after a queued settings observation (rollback retained: %s)",
    async (keepRollback) => {
      const manager = new McpManager("shared-settings", {
        loadConfig: (): Promise<McpServersConfig> =>
          Promise.resolve({ mcpServers: {} }),
      });
      let disk = "v1";
      const apply = (): Promise<string> =>
        manager.applySettingsVersion(() => Promise.resolve(disk));
      await apply();
      await manager.getAllTools();
      const reload = vi.spyOn(manager, "reload");
      const entered = createDeferred();
      const release = createDeferred();
      manager.onChange(async () => {
        entered.resolve();
        await release.promise;
      });
      try {
        disk = "v2";
        const applyingV2 = apply();
        await entered.promise;
        // A second workspace sees V1 while V2 finishes. The user can keep
        // that rollback or change back to V2 before the next read.
        disk = "v1";
        const late = apply();
        if (!keepRollback) disk = "v2";
        release.resolve();
        expect(await late).toBe(disk);
        await applyingV2;
        expect(reload).toHaveBeenCalledTimes(keepRollback ? 2 : 1);
        await apply();
        expect(reload).toHaveBeenCalledTimes(keepRollback ? 2 : 1);
      } finally {
        release.resolve();
        await manager.dispose();
      }
    },
  );

  it("disconnects the previous client, initializes the new config, and awaits tool consumers", async () => {
    let name = "old";
    const gate = createDeferred();
    const oldClient = createFakeClient({ name: "old" });
    const disconnect = vi.spyOn(oldClient, "disconnect");
    const manager = new McpManager("reload-workspace", {
      loadConfig: (): Promise<McpServersConfig> =>
        Promise.resolve({ mcpServers: { [name]: oldClient.config } }),
      createClient: (serverName): McpClientLike =>
        serverName === "old"
          ? oldClient
          : createFakeClient({ name: serverName }),
    });
    await manager.getAllTools();
    let visibleTools: readonly string[] = [];
    manager.onChange(async () => {
      const tools = await manager.getAllTools();
      await gate.promise;
      visibleTools = tools.map((tool) => tool.name);
    });
    name = "new";
    let settled = false;
    const reload = manager.reload().then(() => {
      settled = true;
    });
    await vi.waitFor(async () => {
      expect(await manager.getStatus()).toHaveProperty("new");
    });
    expect(settled).toBe(false);
    expect(disconnect).toHaveBeenCalledTimes(1);
    gate.resolve();
    await reload;
    expect(visibleTools).toEqual(["mcp_s3_new_t4_echo"]);
    await manager.dispose();
  });
});
