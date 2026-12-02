import { SdkError, SdkErrorCode } from "@modelcontextprotocol/client";
import { describe, expect, it, vi } from "vitest";
import { McpClient } from "../core/client.js";
import type {
  McpCallToolResult,
  McpSdkClient,
  McpTransport,
} from "../types.js";

const sdkConstructed = vi.hoisted(() => vi.fn());

vi.mock("@modelcontextprotocol/client", async (importOriginal) => {
  const sdk =
    await importOriginal<typeof import("@modelcontextprotocol/client")>();
  return {
    ...sdk,
    Client: class extends sdk.Client {
      constructor(...args: ConstructorParameters<typeof sdk.Client>) {
        super(...args);
        sdkConstructed(...args);
      }
    },
  };
});

interface SdkClientFixture {
  readonly callTool: ReturnType<typeof vi.fn>;
  readonly client: McpSdkClient;
  readonly close: ReturnType<typeof vi.fn>;
  readonly connect: ReturnType<typeof vi.fn>;
  readonly listTools: ReturnType<typeof vi.fn>;
}

function createSdkClientFixture(
  overrides: Partial<McpSdkClient> = {},
): SdkClientFixture {
  const callResult: McpCallToolResult = {
    content: [{ text: "called", type: "text" }],
  };
  const callTool = vi.fn(() => Promise.resolve(callResult));
  const close = vi.fn(() => Promise.resolve());
  const connect = vi.fn(() => Promise.resolve());
  const listTools = vi.fn(() =>
    Promise.resolve({
      tools: [
        {
          inputSchema: { type: "object" },
          name: "echo",
        },
      ],
    }),
  );
  const client: McpSdkClient = {
    callTool,
    close,
    connect,
    listTools,
    ...overrides,
  };

  return {
    callTool,
    client,
    close,
    connect,
    listTools,
  };
}

function deferred<T>(): { promise: Promise<T>; resolve(value: T): void } {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe("McpClient", () => {
  it.each([
    [60_000, 5_000],
    [10_000, 5_000],
    [2_000, 1_000],
  ])(
    "passes a %i ms connection timeout to the SDK as a %i ms probe budget",
    async (timeout, timeoutMs) => {
      sdkConstructed.mockClear();
      const client = new McpClient(
        "probe-budget",
        {
          enabled: true,
          timeout,
          trust: false,
          type: "http",
          url: "https://example.test/mcp",
        },
        {
          createTransport: (): McpTransport => {
            throw new Error("transport intentionally skipped");
          },
        },
      );
      await expect(client.connect()).rejects.toThrow(
        "transport intentionally skipped",
      );
      expect(sdkConstructed).toHaveBeenCalledOnce();
      expect(sdkConstructed).toHaveBeenCalledWith(
        expect.any(Object) as unknown,
        expect.objectContaining({
          versionNegotiation: { mode: "auto", probe: { timeoutMs } },
        }),
      );
    },
  );

  it("fails at the connection deadline while initial discovery is still pending", async () => {
    vi.useFakeTimers();
    const discovery = deferred<{ tools: [] }>();
    const listTools = vi.fn(() => discovery.promise);
    const sdk = createSdkClientFixture({ listTools });
    const client = new McpClient(
      "slow-discovery",
      {
        args: [],
        command: "node",
        enabled: true,
        timeout: 50,
        trust: false,
        type: "stdio",
      },
      {
        createSdkClient: (): McpSdkClient => sdk.client,
        createTransport: (): McpTransport => ({}),
      },
    );
    const outcome = client.connect().then(
      () => "connected",
      () => "failed",
    );

    try {
      await vi.advanceTimersByTimeAsync(50);
      expect(listTools).toHaveBeenCalledOnce();
      expect(client.getStatus().status).toBe("failed");
      expect(await outcome).toBe("failed");
      expect(sdk.close).toHaveBeenCalledOnce();
      discovery.resolve({ tools: [] });
      await vi.advanceTimersByTimeAsync(0);
      expect(client.getStatus().status).toBe("failed");
      await expect(client.listTools()).rejects.toThrow("is not connected");
    } finally {
      discovery.resolve({ tools: [] });
      await outcome;
      vi.useRealTimers();
    }
  });

  it("closes an unattached transport on timeout and cleans up a late SDK connection", async () => {
    vi.useFakeTimers();
    const opening = deferred<undefined>();
    const sdk = createSdkClientFixture({
      connect: vi.fn(() => opening.promise),
    });
    const transport = { close: vi.fn(() => Promise.resolve()) };
    const client = new McpClient(
      "slow-probe",
      {
        args: [],
        command: "node",
        enabled: true,
        timeout: 50,
        trust: false,
        type: "stdio",
      },
      {
        createSdkClient: (): McpSdkClient => sdk.client,
        createTransport: (): McpTransport => transport,
      },
    );
    const outcome = client.connect().then(
      () => "connected",
      () => "failed",
    );

    try {
      await vi.advanceTimersByTimeAsync(50);
      expect(client.getStatus().status).toBe("failed");
      expect(await outcome).toBe("failed");
      expect(transport.close).toHaveBeenCalledOnce();
      expect(sdk.close).toHaveBeenCalledOnce();

      opening.resolve(undefined);
      await vi.advanceTimersByTimeAsync(0);
      expect(sdk.close).toHaveBeenCalledTimes(2);
      expect(sdk.listTools).not.toHaveBeenCalled();
      expect(client.getStatus().status).toBe("failed");
    } finally {
      opening.resolve(undefined);
      await outcome;
      vi.useRealTimers();
    }
  });

  it("retries a timed-out HTTP probe with the budget remaining after cleanup", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    const cleanup = deferred<undefined>();
    const first = createSdkClientFixture({
      connect: vi.fn(() =>
        Promise.reject(
          new SdkError(
            SdkErrorCode.RequestTimeout,
            "Version negotiation probe timed out after 50ms",
          ),
        ),
      ),
    });
    const legacy = createSdkClientFixture();
    const firstTransport = { close: vi.fn(() => cleanup.promise) };
    const legacyTransport = { close: vi.fn(() => Promise.resolve()) };
    const createTransport = vi
      .fn<() => McpTransport>()
      .mockReturnValueOnce(firstTransport)
      .mockReturnValueOnce(legacyTransport);
    const createSdkClient = vi.fn(({ protocol }: { protocol: string }) =>
      protocol === "auto" ? first.client : legacy.client,
    );
    const client = new McpClient(
      "http",
      {
        enabled: true,
        timeout: 100,
        trust: false,
        type: "http",
        url: "https://example.test/mcp",
      },
      { createSdkClient, createTransport },
    );
    const connecting = client.connect();
    try {
      await vi.advanceTimersByTimeAsync(35);
      expect(firstTransport.close).toHaveBeenCalledOnce();
      expect(createSdkClient).toHaveBeenCalledOnce();
      cleanup.resolve(undefined);
      await connecting;
      expect(first.close).toHaveBeenCalledOnce();
      expect(createSdkClient).toHaveBeenLastCalledWith(
        expect.objectContaining({ protocol: "legacy" }),
      );
      expect(legacy.connect).toHaveBeenCalledWith(legacyTransport, {
        signal: expect.any(AbortSignal) as unknown,
        timeout: 65,
      });
      expect(client.getStatus().status).toBe("connected");
    } finally {
      cleanup.resolve(undefined);
      await connecting.catch(() => undefined);
      vi.useRealTimers();
    }
  });

  it("does not retry a timed-out HTTP initialize", async () => {
    const sdk = createSdkClientFixture({
      connect: vi.fn(() =>
        Promise.reject(
          new SdkError(SdkErrorCode.RequestTimeout, "Request timed out"),
        ),
      ),
    });
    const createSdkClient = vi.fn(() => sdk.client);
    const client = new McpClient(
      "http",
      {
        enabled: true,
        timeout: 5000,
        trust: false,
        type: "http_streamable",
        url: "https://example.test/mcp",
      },
      { createSdkClient, createTransport: (): McpTransport => ({}) },
    );

    await expect(client.connect()).rejects.toThrow("Request timed out");
    expect(createSdkClient).toHaveBeenCalledOnce();
  });

  it("connects with injected transport and caches discovered tools", async () => {
    const sdk = createSdkClientFixture();
    const transport = {} as McpTransport;
    const client = new McpClient(
      "test",
      {
        args: [],
        command: "node",
        enabled: true,
        timeout: 5000,
        trust: false,
        type: "stdio",
      },
      {
        createSdkClient: (): McpSdkClient => sdk.client,
        createTransport: (): McpTransport => transport,
      },
    );

    await client.connect();
    const first = await client.listTools();
    const second = await client.listTools();

    expect(sdk.connect).toHaveBeenCalledWith(transport, {
      signal: expect.any(AbortSignal) as unknown,
      timeout: expect.any(Number) as unknown,
    });
    expect(sdk.listTools).toHaveBeenCalledWith(undefined, {
      cacheMode: "refresh",
      signal: expect.any(AbortSignal) as unknown,
      timeout: expect.any(Number) as unknown,
    });
    expect(sdk.listTools).toHaveBeenCalledTimes(1);
    expect(first).toEqual(second);
    expect(client.getStatus()).toEqual({ status: "connected", toolCount: 1 });
  });

  it("uses the SDK's aggregated tool list without sending a cursor", async () => {
    const listTools = vi.fn(() =>
      Promise.resolve({
        tools: [
          { inputSchema: { type: "object" }, name: "first" },
          { inputSchema: { type: "object" }, name: "second" },
        ],
      }),
    );
    const sdk = createSdkClientFixture({ listTools });
    const client = new McpClient(
      "test",
      {
        args: [],
        command: "node",
        enabled: true,
        timeout: 5000,
        trust: false,
        type: "stdio",
      },
      {
        createSdkClient: (): McpSdkClient => sdk.client,
        createTransport: (): McpTransport => ({}),
      },
    );

    await client.connect();

    await expect(client.listTools()).resolves.toEqual([
      { inputSchema: { type: "object" }, name: "first" },
      { inputSchema: { type: "object" }, name: "second" },
    ]);
    expect(listTools).toHaveBeenCalledOnce();
    expect(listTools).toHaveBeenCalledWith(undefined, {
      cacheMode: "refresh",
      signal: expect.any(AbortSignal) as unknown,
      timeout: expect.any(Number) as unknown,
    });
    expect(client.getStatus()).toEqual({ status: "connected", toolCount: 2 });
  });

  it("captures server metadata exposed during initialization", async () => {
    const sdk = createSdkClientFixture({
      getInstructions: () => "Use read-only operations when possible.",
      getServerCapabilities: () => ({
        prompts: {},
        resources: {},
        tools: { listChanged: true },
      }),
      getServerVersion: () => ({ name: "fixture-server", version: "1.2.3" }),
      getProtocolEra: () => "modern",
      getNegotiatedProtocolVersion: () => "2026-07-28",
    });
    const client = new McpClient(
      "test",
      {
        args: [],
        command: "node",
        enabled: true,
        timeout: 5000,
        trust: false,
        type: "stdio",
      },
      {
        createSdkClient: (): McpSdkClient => sdk.client,
        createTransport: (): McpTransport => ({}),
      },
    );

    await client.connect();

    expect(client.getServerMetadata()).toEqual({
      capabilities: {
        prompts: {},
        resources: {},
        tools: { listChanged: true },
      },
      instructions: "Use read-only operations when possible.",
      serverInfo: { name: "fixture-server", version: "1.2.3" },
      protocolEra: "modern",
      protocolVersion: "2026-07-28",
    });
  });

  it("invalidates cached tools and notifies listeners on tools/list_changed", async () => {
    let currentToolName = "echo";
    let listChangedHandler: (() => void) | undefined;
    const listTools = vi.fn(() =>
      Promise.resolve({
        tools: [
          {
            inputSchema: { type: "object" },
            name: currentToolName,
          },
        ],
      }),
    );
    const sdk = createSdkClientFixture({ listTools });
    const client = new McpClient(
      "test",
      {
        args: [],
        command: "node",
        enabled: true,
        timeout: 5000,
        trust: false,
        type: "stdio",
      },
      {
        createSdkClient: ({ onToolsChanged }): McpSdkClient => {
          listChangedHandler = onToolsChanged;
          return sdk.client;
        },
        createTransport: (): McpTransport => ({}),
      },
    );
    const listener = vi.fn();
    client.onToolsChanged(listener);

    await client.connect();
    currentToolName = "updated";
    listChangedHandler?.();
    const tools = await client.listTools();

    expect(listener).toHaveBeenCalledWith("test");
    expect(listTools).toHaveBeenCalledTimes(2);
    expect(tools).toEqual([
      { inputSchema: { type: "object" }, name: "updated" },
    ]);
  });

  it("records failed status when connection fails", async () => {
    const connect = vi.fn(() => Promise.reject(new Error("spawn failed")));
    const sdk = createSdkClientFixture({ connect });
    const client = new McpClient(
      "bad",
      {
        args: [],
        command: "missing",
        enabled: true,
        timeout: 5000,
        trust: false,
        type: "stdio",
      },
      {
        createSdkClient: (): McpSdkClient => sdk.client,
        createTransport: (): McpTransport => ({}),
      },
    );

    await expect(client.connect()).rejects.toThrow("spawn failed");
    expect(client.getStatus()).toMatchObject({
      error: "spawn failed",
      status: "failed",
    });
  });

  it("closes the SDK client when tool discovery fails after connect", async () => {
    const listTools = vi.fn(() => Promise.reject(new Error("list failed")));
    const sdk = createSdkClientFixture({ listTools });
    const client = new McpClient(
      "bad-tools",
      {
        args: [],
        command: "node",
        enabled: true,
        timeout: 5000,
        trust: false,
        type: "stdio",
      },
      {
        createSdkClient: (): McpSdkClient => sdk.client,
        createTransport: (): McpTransport => ({}),
      },
    );

    await expect(client.connect()).rejects.toThrow("list failed");

    expect(sdk.close).toHaveBeenCalledTimes(1);
    expect(client.getStatus()).toMatchObject({
      error: "list failed",
      status: "failed",
    });
  });

  it("calls tools with timeout and abort signal options", async () => {
    const sdk = createSdkClientFixture();
    const client = new McpClient(
      "test",
      {
        args: [],
        command: "node",
        enabled: true,
        timeout: 5000,
        trust: false,
        type: "stdio",
      },
      {
        createSdkClient: (): McpSdkClient => sdk.client,
        createTransport: (): McpTransport => ({}),
      },
    );
    const signal = new AbortController().signal;

    await client.connect();
    await expect(
      client.callTool(
        { arguments: { value: "hello" }, name: "echo" },
        { signal, timeout: 100 },
      ),
    ).resolves.toMatchObject({
      content: [{ text: "called", type: "text" }],
    });

    expect(sdk.callTool).toHaveBeenCalledWith(
      { arguments: { value: "hello" }, name: "echo" },
      { signal, timeout: 100 },
    );
  });

  it("lists and reads resources when the server supports resources", async () => {
    const listResources = vi.fn(() =>
      Promise.resolve({
        resources: [
          { mimeType: "text/plain", name: "Readme", uri: "file:///README.md" },
          { mimeType: "text/markdown", name: "Guide", uri: "file:///GUIDE.md" },
        ],
      }),
    );
    const readResource = vi.fn(() =>
      Promise.resolve({
        contents: [
          {
            mimeType: "text/plain",
            text: "hello resource",
            uri: "file:///README.md",
          },
        ],
      }),
    );
    const sdk = createSdkClientFixture({
      getServerCapabilities: () => ({ resources: {} }),
      listResources,
      readResource,
    });
    const client = new McpClient(
      "test",
      {
        args: [],
        command: "node",
        enabled: true,
        timeout: 5000,
        trust: false,
        type: "stdio",
      },
      {
        createSdkClient: (): McpSdkClient => sdk.client,
        createTransport: (): McpTransport => ({}),
      },
    );

    await client.connect();

    await expect(client.listResources()).resolves.toEqual([
      { mimeType: "text/plain", name: "Readme", uri: "file:///README.md" },
      { mimeType: "text/markdown", name: "Guide", uri: "file:///GUIDE.md" },
    ]);
    await expect(client.readResource("file:///README.md")).resolves.toEqual({
      contents: [
        {
          mimeType: "text/plain",
          text: "hello resource",
          uri: "file:///README.md",
        },
      ],
    });
    expect(readResource).toHaveBeenCalledWith(
      { uri: "file:///README.md" },
      { cacheMode: "refresh", timeout: 5000 },
    );
    expect(listResources).toHaveBeenCalledOnce();
    expect(listResources).toHaveBeenCalledWith(undefined, {
      cacheMode: "refresh",
      timeout: 5000,
    });
  });

  it("lists and gets prompts when the server supports prompts", async () => {
    const listPrompts = vi.fn(() =>
      Promise.resolve({
        prompts: [
          { description: "Summarize code", name: "summarize" },
          { description: "Review code", name: "review" },
        ],
      }),
    );
    const getPrompt = vi.fn(() =>
      Promise.resolve({
        messages: [
          {
            content: { text: "Summarize this", type: "text" as const },
            role: "user",
          },
        ],
      }),
    );
    const sdk = createSdkClientFixture({
      getPrompt,
      getServerCapabilities: () => ({ prompts: {} }),
      listPrompts,
    });
    const client = new McpClient(
      "test",
      {
        args: [],
        command: "node",
        enabled: true,
        timeout: 5000,
        trust: false,
        type: "stdio",
      },
      {
        createSdkClient: (): McpSdkClient => sdk.client,
        createTransport: (): McpTransport => ({}),
      },
    );

    await client.connect();

    await expect(client.listPrompts()).resolves.toEqual([
      { description: "Summarize code", name: "summarize" },
      { description: "Review code", name: "review" },
    ]);
    await expect(
      client.getPrompt("summarize", { topic: "runtime" }),
    ).resolves.toEqual({
      messages: [
        {
          content: { text: "Summarize this", type: "text" },
          role: "user",
        },
      ],
    });
    expect(getPrompt).toHaveBeenCalledWith(
      { arguments: { topic: "runtime" }, name: "summarize" },
      { cacheMode: "refresh", timeout: 5000 },
    );
    expect(listPrompts).toHaveBeenCalledOnce();
    expect(listPrompts).toHaveBeenCalledWith(undefined, {
      cacheMode: "refresh",
      timeout: 5000,
    });
  });

  it("disconnects the underlying SDK client and updates status", async () => {
    const sdk = createSdkClientFixture();
    const transport = {
      close: vi.fn(() => Promise.resolve()),
    };
    const client = new McpClient(
      "test",
      {
        args: [],
        command: "node",
        enabled: true,
        timeout: 5000,
        trust: false,
        type: "stdio",
      },
      {
        createSdkClient: (): McpSdkClient => sdk.client,
        createTransport: (): McpTransport => transport,
      },
    );

    await client.connect();
    await client.disconnect();

    expect(sdk.close).toHaveBeenCalled();
    expect(transport.close).not.toHaveBeenCalled();
    expect(client.getStatus()).toEqual({ status: "disconnected" });
  });
});

describe("MCP construction failures", () => {
  it("records transport construction failure and closes the already created SDK client", async () => {
    const sdk = createSdkClientFixture();
    const client = new McpClient(
      "broken",
      {
        args: [],
        command: "node",
        enabled: true,
        timeout: 5000,
        trust: false,
        type: "stdio",
      },
      {
        createSdkClient: (): McpSdkClient => sdk.client,
        createTransport: (): McpTransport => {
          throw new Error("System PAC proxy is not supported");
        },
      },
    );
    await expect(client.connect()).rejects.toThrow(/System PAC/);
    expect(client.getStatus()).toEqual({
      status: "failed",
      error: "System PAC proxy is not supported",
    });
    expect(sdk.close).toHaveBeenCalledTimes(1);
    expect(sdk.connect).not.toHaveBeenCalled();
  });
  it("records SDK construction failure in the same connection error boundary", async () => {
    const client = new McpClient(
      "broken",
      {
        args: [],
        command: "node",
        enabled: true,
        timeout: 5000,
        trust: false,
        type: "stdio",
      },
      {
        createSdkClient: (): McpSdkClient => {
          throw new Error("SDK initialization failed");
        },
      },
    );
    await expect(client.connect()).rejects.toThrow(/SDK initialization failed/);
    expect(client.getStatus().status).toBe("failed");
  });
});
