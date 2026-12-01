import {
  Client,
  SdkError,
  SdkErrorCode,
  type VersionNegotiationMode,
} from "@modelcontextprotocol/client";
import { McpConnectionError, McpToolDiscoveryError } from "./errors.js";
import type {
  McpCallToolRequest,
  McpCallToolResult,
  McpClientIdentity,
  McpClientLike,
  McpClientOptions,
  McpClientRequestOptions,
  McpClientStatus,
  McpCoreServerConfig,
  McpGetPromptResult,
  McpPromptDefinition,
  McpProtocolMode,
  McpReadResourceResult,
  McpResourceDefinition,
  McpServerMetadata,
  McpSdkClient,
  McpToolsChangedListener,
  McpToolDefinition,
  McpTransport,
} from "./types.js";
import { createTransport } from "./transport.js";

type RequestTiming = Pick<McpClientRequestOptions, "signal" | "timeout">;

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function createDefaultSdkClient(
  clientInfo: McpClientIdentity,
  protocol: McpProtocolMode,
  timeout: number,
  onToolsChanged: () => void,
): McpSdkClient {
  const mode: VersionNegotiationMode =
    protocol === "2026-07-28" ? { pin: protocol } : protocol;
  return new Client(clientInfo, {
    versionNegotiation: {
      mode,
      ...(protocol === "auto" && {
        probe: {
          timeoutMs: Math.min(5000, Math.max(1, Math.floor(timeout / 2))),
        },
      }),
    },
    listChanged: {
      tools: { autoRefresh: false, debounceMs: 0, onChanged: onToolsChanged },
    },
  });
}

function isProbeTimeout(error: unknown): boolean {
  return (
    error instanceof SdkError &&
    error.code === SdkErrorCode.RequestTimeout &&
    error.message.startsWith("Version negotiation probe timed out")
  );
}

async function closeFailedAttempt(
  sdkClient: McpSdkClient,
  transport?: McpTransport,
  opening?: Promise<void>,
): Promise<void> {
  try {
    await transport?.close?.();
  } catch {
    // The SDK client still needs to be closed if the transport close fails.
  }
  try {
    await sdkClient.close();
    if (
      opening &&
      (await opening.then(
        () => true,
        () => false,
      ))
    ) {
      // A cancelled connection may finish attaching after close first ran.
      await sdkClient.close();
    }
  } catch {
    // Preserve the failure that caused this attempt to be closed.
  }
}

export class McpClient implements McpClientLike {
  private sdkClient: McpSdkClient | null = null;
  private status: McpClientStatus = { status: "disconnected" };
  private tools: readonly McpToolDefinition[] | null = null;
  private toolsRevision = 0;
  private metadata: McpServerMetadata = { capabilities: {} };
  private opening?: { controller: AbortController; promise: Promise<void> };
  private readonly pendingCleanup = new Set<Promise<void>>();
  private readonly toolChangeListeners = new Set<McpToolsChangedListener>();
  private readonly createSdkClient: NonNullable<
    McpClientOptions["createSdkClient"]
  >;
  private readonly createTransport: (
    config: McpCoreServerConfig,
  ) => McpTransport;

  constructor(
    readonly name: string,
    readonly config: McpCoreServerConfig,
    options: McpClientOptions = {},
  ) {
    const clientInfo = options.clientInfo ?? {
      name: "ohbaby-mcp",
      version: "0.0.0",
    };
    this.createSdkClient =
      options.createSdkClient ??
      (({ protocol, onToolsChanged }): McpSdkClient =>
        createDefaultSdkClient(
          clientInfo,
          protocol,
          config.timeout,
          onToolsChanged,
        ));
    this.createTransport = options.createTransport ?? createTransport;
    if (!config.enabled) {
      this.status = { status: "disabled" };
    }
  }

  async connect(): Promise<void> {
    if (!this.config.enabled) {
      this.status = { status: "disabled" };
      return;
    }
    if (this.sdkClient) {
      return;
    }
    if (this.opening) {
      return this.opening.promise;
    }

    const controller = new AbortController();
    const promise = this.open(controller).finally(() => {
      this.opening = undefined;
    });
    this.opening = { controller, promise };
    return promise;
  }

  private async open(controller: AbortController): Promise<void> {
    const { signal } = controller;
    const deadline = performance.now() + this.config.timeout;
    const timeoutError = new SdkError(
      SdkErrorCode.RequestTimeout,
      `Connection timed out after ${String(this.config.timeout)}ms`,
    );
    const timer = setTimeout(() => {
      controller.abort(timeoutError);
    }, this.config.timeout);
    const remaining = (): RequestTiming => {
      signal.throwIfAborted();
      const timeout = Math.ceil(deadline - performance.now());
      if (timeout <= 0) throw timeoutError;
      return { signal, timeout };
    };

    let onAbort!: () => void;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = (): void => {
        const reason: unknown = signal.reason;
        reject(reason instanceof Error ? reason : timeoutError);
      };
      signal.addEventListener("abort", onAbort, { once: true });
    });

    let closeAttempt: (() => Promise<void>) | undefined;
    const openSdk = async (
      protocol: McpProtocolMode,
    ): Promise<McpSdkClient> => {
      remaining();
      let cleanup: Promise<void> | undefined;
      const sdkClient = this.createSdkClient({
        protocol,
        onToolsChanged: () => {
          if (signal.aborted || cleanup) return;
          const active = this.sdkClient === sdkClient;
          if (!active && this.opening?.controller !== controller) return;
          this.toolsRevision += 1;
          if (!active) return;
          this.tools = null;
          void this.notifyToolsChanged().catch(() => undefined);
        },
      });
      const attempt: {
        transport?: McpTransport;
        opening?: Promise<void>;
        opened?: boolean;
      } = {};
      closeAttempt = (): Promise<void> =>
        (cleanup ??= closeFailedAttempt(
          sdkClient,
          attempt.opened ? undefined : attempt.transport,
          attempt.opened ? undefined : attempt.opening,
        ));
      attempt.transport = this.createTransport(this.config);
      attempt.opening = sdkClient.connect(attempt.transport, remaining());
      await attempt.opening;
      attempt.opened = true;
      return sdkClient;
    };

    const establish = async (): Promise<{
      sdkClient: McpSdkClient;
      tools: readonly McpToolDefinition[];
      revision: number;
    }> => {
      const protocol = this.config.protocol ?? "auto";
      let sdkClient: McpSdkClient;
      try {
        sdkClient = await openSdk(protocol);
      } catch (error) {
        if (
          protocol !== "auto" ||
          this.config.type === "stdio" ||
          !isProbeTimeout(error)
        ) {
          throw error;
        }
        remaining();
        await closeAttempt?.();
        sdkClient = await openSdk("legacy");
      }
      const revision = this.toolsRevision;
      const tools = await this.discoverTools(sdkClient, remaining());
      return { sdkClient, tools, revision };
    };

    try {
      const { sdkClient, tools, revision } = await Promise.race([
        establish(),
        aborted,
      ]);
      remaining();
      this.metadata = this.readServerMetadata(sdkClient);
      this.sdkClient = sdkClient;
      this.tools = revision === this.toolsRevision ? tools : null;
      this.status = { status: "connected", toolCount: tools.length };
    } catch (error) {
      controller.abort(error);
      const cleanup = closeAttempt?.();
      if (cleanup) {
        this.pendingCleanup.add(cleanup);
        void cleanup.then(() => this.pendingCleanup.delete(cleanup));
      }
      this.status = {
        error: this.discoveryErrorMessage(error),
        status: "failed",
      };
      throw new McpConnectionError(this.name, error);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
    }
  }

  async listTools(): Promise<readonly McpToolDefinition[]> {
    if (this.tools) {
      return this.tools;
    }
    return this.refreshTools();
  }

  async callTool(
    request: McpCallToolRequest,
    options?: McpClientRequestOptions,
  ): Promise<McpCallToolResult> {
    if (!this.sdkClient) {
      throw new Error(`MCP client "${this.name}" is not connected`);
    }
    return this.sdkClient.callTool(request, options);
  }

  async listResources(): Promise<readonly McpResourceDefinition[]> {
    if (!this.metadata.capabilities.resources) {
      return [];
    }
    if (!this.sdkClient) {
      throw new Error(`MCP client "${this.name}" is not connected`);
    }
    if (!this.sdkClient.listResources) {
      return [];
    }
    const { resources } = await this.sdkClient.listResources(undefined, {
      cacheMode: "refresh",
      timeout: this.config.timeout,
    });
    return resources;
  }

  async readResource(uri: string): Promise<McpReadResourceResult> {
    if (!this.metadata.capabilities.resources) {
      throw new Error(`MCP server "${this.name}" does not support resources`);
    }
    if (!this.sdkClient) {
      throw new Error(`MCP client "${this.name}" is not connected`);
    }
    if (!this.sdkClient.readResource) {
      throw new Error(`MCP client "${this.name}" cannot read resources`);
    }
    return this.sdkClient.readResource(
      { uri },
      { cacheMode: "refresh", timeout: this.config.timeout },
    );
  }

  async listPrompts(): Promise<readonly McpPromptDefinition[]> {
    if (!this.metadata.capabilities.prompts) {
      return [];
    }
    if (!this.sdkClient) {
      throw new Error(`MCP client "${this.name}" is not connected`);
    }
    if (!this.sdkClient.listPrompts) {
      return [];
    }
    const { prompts } = await this.sdkClient.listPrompts(undefined, {
      cacheMode: "refresh",
      timeout: this.config.timeout,
    });
    return prompts;
  }

  async getPrompt(
    name: string,
    args?: Record<string, string>,
  ): Promise<McpGetPromptResult> {
    if (!this.metadata.capabilities.prompts) {
      throw new Error(`MCP server "${this.name}" does not support prompts`);
    }
    if (!this.sdkClient) {
      throw new Error(`MCP client "${this.name}" is not connected`);
    }
    if (!this.sdkClient.getPrompt) {
      throw new Error(`MCP client "${this.name}" cannot get prompts`);
    }
    return this.sdkClient.getPrompt(
      { arguments: args, name },
      { cacheMode: "refresh", timeout: this.config.timeout },
    );
  }

  async disconnect(): Promise<void> {
    const opening = this.opening;
    opening?.controller.abort(new Error("Connection cancelled"));
    await opening?.promise.catch(() => undefined);
    const sdkClient = this.sdkClient;
    this.sdkClient = null;
    this.tools = null;
    this.metadata = { capabilities: {} };
    this.status = { status: "disconnected" };
    try {
      await sdkClient?.close();
    } finally {
      await Promise.all(this.pendingCleanup);
    }
  }

  getStatus(): McpClientStatus {
    return this.status;
  }

  getServerMetadata(): McpServerMetadata {
    return this.metadata;
  }

  onToolsChanged(listener: McpToolsChangedListener): () => void {
    this.toolChangeListeners.add(listener);
    return () => {
      this.toolChangeListeners.delete(listener);
    };
  }

  private readServerMetadata(sdkClient: McpSdkClient): McpServerMetadata {
    return {
      capabilities: sdkClient.getServerCapabilities?.() ?? {},
      instructions: sdkClient.getInstructions?.(),
      serverInfo: sdkClient.getServerVersion?.(),
      protocolEra: sdkClient.getProtocolEra?.(),
      protocolVersion: sdkClient.getNegotiatedProtocolVersion?.(),
    };
  }

  private async notifyToolsChanged(): Promise<void> {
    await Promise.all(
      Array.from(this.toolChangeListeners).map((listener) =>
        Promise.resolve(listener(this.name)),
      ),
    );
  }

  private async refreshTools(): Promise<readonly McpToolDefinition[]> {
    const sdkClient = this.sdkClient;
    if (!sdkClient) {
      throw new Error(`MCP client "${this.name}" is not connected`);
    }
    const revision = this.toolsRevision;
    try {
      const tools = await this.discoverTools(sdkClient, {
        timeout: this.config.timeout,
      });
      if (this.sdkClient === sdkClient && revision === this.toolsRevision) {
        this.tools = tools;
        this.status = { status: "connected", toolCount: tools.length };
      }
      return tools;
    } catch (error) {
      if (this.sdkClient === sdkClient && revision === this.toolsRevision) {
        this.status = {
          error: this.discoveryErrorMessage(error),
          status: "failed",
        };
      }
      throw error;
    }
  }

  private async discoverTools(
    sdkClient: McpSdkClient,
    timing: RequestTiming,
  ): Promise<readonly McpToolDefinition[]> {
    try {
      const { tools } = await sdkClient.listTools(undefined, {
        ...timing,
        cacheMode: "refresh",
      });
      return tools;
    } catch (error) {
      throw new McpToolDiscoveryError(this.name, error);
    }
  }

  private discoveryErrorMessage(error: unknown): string {
    return errorMessage(
      error instanceof McpToolDiscoveryError ? error.originalError : error,
    );
  }
}
