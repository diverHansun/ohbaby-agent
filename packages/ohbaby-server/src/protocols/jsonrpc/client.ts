import { isUiCommandCompletion } from "ohbaby-sdk";
import type {
  UiShellJobReadClient,
  UiShellJobCommandClient,
  UiSubagentReadClient,
  UiSubagentInstanceClient,
} from "ohbaby-sdk";

type SubagentClient = UiSubagentReadClient &
  UiSubagentInstanceClient &
  UiShellJobReadClient &
  UiShellJobCommandClient;
import { randomUUID } from "node:crypto";
import {
  createShutdownOptions,
  withinShutdown,
  type CoreApiHost,
  type ShutdownOptions,
} from "ohbaby-agent";
import {
  submitPromptAndWait as composeSubmitPromptAndWait,
  requestDirectoryHeaders,
} from "ohbaby-sdk";
import type {
  SDKAPI,
  UiBackendClient,
  UiEvent,
  UiEventHandler,
  UiMarkSessionSeenInput,
  UiRewindClient,
  UiSessionRecoveryClient,
  UiSessionScope,
  UiPromptReceiptQuery,
  UiPermissionBinding,
  UiPermissionEvent,
} from "ohbaby-sdk";
import { daemonAuthHeader } from "../../auth/token.js";
import {
  createDaemonRpcRequest,
  parseDaemonSseEvent,
  type DaemonRpcMethod,
  type DaemonRpcResponse,
  type DaemonStartupIntent,
} from "./protocol.js";

const DEFAULT_HOST = "127.0.0.1";
const DEFAULT_STARTUP_INTENT: DaemonStartupIntent = {
  startupSessionMode: { type: "fresh" },
};
const SSE_RECONNECT_DELAYS_MS = [1_000, 2_000, 5_000, 10_000, 30_000];

export interface RemoteDaemonClientOptions {
  readonly tui?: {
    readonly version: string;
    readonly onDisconnect: () => void;
  };
  readonly authToken?: string;
  readonly host?: string;
  readonly port: number;
  readonly fetch?: typeof fetch;
  readonly clientId?: string;
  readonly directory?: string;
  readonly startupIntent?: DaemonStartupIntent;
}

type RemoteUiBackendClient = UiBackendClient &
  UiRewindClient &
  SubagentClient &
  UiSessionRecoveryClient & {
    closeAdmission(): void;
    dispose(): Promise<void>;
  };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseRpcResponse(value: unknown): DaemonRpcResponse {
  if (!isRecord(value) || typeof value.id !== "string") {
    throw new TypeError("Daemon rpc response must include an id");
  }
  if (value.ok === true) {
    return {
      id: value.id,
      ok: true,
      result: value.result,
    };
  }
  if (value.ok === false) {
    const error = value.error;
    if (!isRecord(error) || typeof error.message !== "string") {
      throw new TypeError("Daemon rpc failure must include an error message");
    }
    return {
      error: {
        message: error.message,
        ...(typeof error.name === "string" ? { name: error.name } : {}),
        ...(typeof error.code === "string" ? { code: error.code } : {}),
        ...(typeof error.targetDirectory === "string"
          ? { targetDirectory: error.targetDirectory }
          : {}),
        ...(error.source === "provider" ||
        error.source === "runtime" ||
        error.source === "scheduler" ||
        error.source === "validation"
          ? { source: error.source }
          : {}),
        ...(typeof error.retryable === "boolean"
          ? { retryable: error.retryable }
          : {}),
        ...(typeof error.providerId === "string"
          ? { providerId: error.providerId }
          : {}),
        ...(typeof error.statusCode === "number"
          ? { statusCode: error.statusCode }
          : {}),
        ...(typeof error.attempts === "number"
          ? { attempts: error.attempts }
          : {}),
        ...(typeof error.limit === "number" ? { limit: error.limit } : {}),
        ...(typeof error.terminalReason === "string"
          ? { terminalReason: error.terminalReason }
          : {}),
      },
      id: value.id,
      ok: false,
    };
  }
  throw new TypeError("Daemon rpc response ok flag is required");
}

function isAbortError(error: unknown): boolean {
  if (
    error instanceof DOMException &&
    (error.name === "AbortError" || error.code === DOMException.ABORT_ERR)
  ) {
    return true;
  }
  if (
    isRecord(error) &&
    (error.name === "AbortError" || error.code === "ABORT_ERR")
  ) {
    return true;
  }
  return false;
}

function ignoreAbort(error: unknown): void {
  if (isAbortError(error)) {
    return;
  }
  throw error;
}

function errorMessage(error: unknown): string {
  if (error instanceof Error && error.message.length > 0) {
    return error.message;
  }
  return String(error);
}

function daemonConnectionError(method: DaemonRpcMethod, error: unknown): Error {
  return new Error(
    `Daemon connection failed while running ${method}: ${errorMessage(error)}`,
  );
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const done = (): void => {
      clearTimeout(timeout);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timeout = setTimeout(done, ms);
    signal.addEventListener("abort", done, { once: true });
  });
}

class RemoteDaemonClient implements RemoteUiBackendClient {
  private closing = false;
  private assertOpen(): void {
    if (this.closing) throw new Error("Remote client is closing");
  }
  private readonly baseUrl: string;
  private readonly tui: RemoteDaemonClientOptions["tui"];
  private readonly authToken: string | undefined;
  private readonly clientId: string;
  private readonly fetchImpl: typeof fetch;
  private readonly directory: string | undefined;
  private readonly startupIntent: DaemonStartupIntent | undefined;
  private readonly handlers = new Set<UiEventHandler>();
  private readonly permissionHandlers = new Map<
    (event: UiPermissionEvent) => void,
    ((error: unknown) => void) | undefined
  >();
  private sessionSettingsSupported = false;
  autoReviewSupported = false;
  private permissionBinding: UiPermissionBinding | undefined;
  private connectionGeneration = 0;
  private sessionRecoveryVersion = 0;
  private subagentWatchSequence = 0;
  private permissionConnectionLive = false;
  private permissionConnectionHealthySince?: number;
  private abortController: AbortController | undefined;
  private initializePromise: Promise<void> | undefined;
  private initializeController: AbortController | undefined;
  private lastEventId: string | undefined;
  private sseLoop: Promise<void> | undefined;

  constructor(options: RemoteDaemonClientOptions) {
    this.tui = options.tui;
    this.authToken = options.authToken;
    this.clientId = options.clientId ?? randomUUID();
    this.directory = options.directory;
    this.startupIntent = options.startupIntent ?? DEFAULT_STARTUP_INTENT;
    this.fetchImpl = options.fetch ?? globalThis.fetch;
    if (typeof this.fetchImpl !== "function") {
      throw new Error("fetch is required to create a remote daemon client");
    }
    const host = options.host ?? DEFAULT_HOST;
    this.baseUrl = `http://${host}:${String(options.port)}`;
  }

  private adoptPermissionBinding(
    binding: UiPermissionBinding,
    expectedEpoch?: string,
  ): void {
    const current = this.permissionBinding;
    if (
      current &&
      (current.permissionEpoch !== expectedEpoch ||
        binding.permissionEpoch !== current.permissionEpoch ||
        binding.bindingGeneration < current.bindingGeneration)
    )
      return;
    this.permissionBinding = {
      permissionEpoch: binding.permissionEpoch,
      rootSessionId: binding.rootSessionId,
      bindingGeneration: binding.bindingGeneration,
    };
  }

  getSessionIndex(options?: {
    readonly signal?: AbortSignal;
  }): ReturnType<UiBackendClient["getSessionIndex"]> {
    return this.rpc("getSessionIndex", [], options);
  }
  async getSelectedSessionId(options?: {
    readonly signal?: AbortSignal;
  }): Promise<string | null> {
    await this.ensureInitialized();
    options?.signal?.throwIfAborted();
    return this.permissionBinding?.rootSessionId ?? null;
  }
  async createSession(
    input?: Parameters<UiBackendClient["createSession"]>[0],
  ): ReturnType<UiBackendClient["createSession"]> {
    await this.ensureInitialized();
    const epoch = this.permissionBinding?.permissionEpoch;
    const result = await this.rpc<
      UiPermissionBinding & {
        session: Awaited<ReturnType<UiBackendClient["createSession"]>>;
      }
    >("createSession", input === undefined ? [] : [input]);
    this.adoptPermissionBinding(result, epoch);
    return result.session;
  }
  async selectSession(sessionId: string): Promise<void> {
    await this.ensureInitialized();
    const epoch = this.permissionBinding?.permissionEpoch;
    const binding = await this.rpc<UiPermissionBinding>("selectSession", [
      sessionId,
      this.permissionBinding?.bindingGeneration,
    ]);
    this.adoptPermissionBinding(binding, epoch);
  }
  async getPermissionSnapshot(
    input: Parameters<UiBackendClient["getPermissionSnapshot"]>[0],
  ): ReturnType<UiBackendClient["getPermissionSnapshot"]> {
    await this.ensureInitialized();
    if (this.permissionHandlers.size > 0 && !this.permissionConnectionLive)
      throw new Error("Permission event connection is not ready");
    return this.rpc(
      "getPermissionSnapshot",
      [{ ...this.permissionBinding, ...input, signal: undefined }],
      { signal: input.signal },
    );
  }
  subscribePermissionEvents(
    handler: (event: UiPermissionEvent) => void,
    onError?: (error: unknown) => void,
  ): () => void {
    this.permissionHandlers.set(handler, onError);
    this.ensureSseLoop();
    return () => {
      this.permissionHandlers.delete(handler);
      if (this.handlers.size === 0 && this.permissionHandlers.size === 0)
        this.abortSseLoop();
    };
  }

  private async sessionQuery<K extends keyof UiSessionRecoveryClient>(
    method: K,
    input: Parameters<UiSessionRecoveryClient[K]>[0],
  ): Promise<Awaited<ReturnType<UiSessionRecoveryClient[K]>>> {
    await this.ensureInitialized();
    if (this.sessionRecoveryVersion !== 1)
      throw Object.assign(
        new Error("Daemon does not support session recovery"),
        { code: "SESSION_RECOVERY_UNSUPPORTED" },
      );
    const binding = this.permissionBinding;
    const result = await this.rpc<
      Awaited<ReturnType<UiSessionRecoveryClient[K]>>
    >(
      method,
      [
        {
          ...input,
          runtimeEpoch: input.runtimeEpoch ?? binding?.permissionEpoch,
          bindingGeneration:
            input.bindingGeneration ?? binding?.bindingGeneration,
          signal: undefined,
        },
      ],
      { signal: input.signal },
    );
    if (
      binding !== this.permissionBinding &&
      (binding?.permissionEpoch !== this.permissionBinding?.permissionEpoch ||
        binding?.bindingGeneration !==
          this.permissionBinding?.bindingGeneration)
    )
      throw Object.assign(new Error("Session binding changed during query"), {
        code: "SESSION_SCOPE_CHANGED",
      });
    return result;
  }
  private async subagentQuery<K extends keyof SubagentClient>(
    method: K,
    input: Parameters<SubagentClient[K]>[0],
  ): Promise<Awaited<ReturnType<SubagentClient[K]>>> {
    await this.ensureInitialized();
    const binding = this.permissionBinding;
    const result = await this.rpc<Awaited<ReturnType<SubagentClient[K]>>>(
      method,
      [
        {
          ...input,
          signal: undefined,
          runtimeEpoch: input.runtimeEpoch ?? binding?.permissionEpoch,
          bindingGeneration:
            input.bindingGeneration ?? binding?.bindingGeneration,
        },
      ],
      { signal: input.signal },
    );
    if (
      binding?.permissionEpoch !== this.permissionBinding?.permissionEpoch ||
      binding?.bindingGeneration !== this.permissionBinding?.bindingGeneration
    )
      throw Object.assign(
        new Error("Session binding changed during subagent query"),
        { code: "SESSION_SCOPE_CHANGED" },
      );
    return result;
  }
  listShellJobs(
    input: Parameters<UiShellJobReadClient["listShellJobs"]>[0],
  ): ReturnType<UiShellJobReadClient["listShellJobs"]> {
    return this.subagentQuery("listShellJobs", input);
  }
  getShellJobOutput(
    input: Parameters<UiShellJobReadClient["getShellJobOutput"]>[0],
  ): ReturnType<UiShellJobReadClient["getShellJobOutput"]> {
    return this.subagentQuery("getShellJobOutput", input);
  }
  readShellJobLog(
    input: Parameters<UiShellJobReadClient["readShellJobLog"]>[0],
  ): ReturnType<UiShellJobReadClient["readShellJobLog"]> {
    return this.subagentQuery("readShellJobLog", input);
  }
  stopShellJob(
    input: Parameters<UiShellJobCommandClient["stopShellJob"]>[0],
  ): ReturnType<UiShellJobCommandClient["stopShellJob"]> {
    return this.subagentQuery("stopShellJob", input);
  }
  abandonShellJob(
    input: Parameters<UiShellJobCommandClient["abandonShellJob"]>[0],
  ): ReturnType<UiShellJobCommandClient["abandonShellJob"]> {
    return this.subagentQuery("abandonShellJob", input);
  }
  listSubagentInstances(
    input: Parameters<UiSubagentInstanceClient["listSubagentInstances"]>[0],
  ): ReturnType<UiSubagentInstanceClient["listSubagentInstances"]> {
    return this.subagentQuery("listSubagentInstances", input);
  }
  stopSubagent(
    input: Parameters<UiSubagentInstanceClient["stopSubagent"]>[0],
  ): ReturnType<UiSubagentInstanceClient["stopSubagent"]> {
    return this.subagentQuery("stopSubagent", input);
  }
  listSubagentExecutions(
    input: Parameters<UiSubagentReadClient["listSubagentExecutions"]>[0],
  ): ReturnType<UiSubagentReadClient["listSubagentExecutions"]> {
    return this.subagentQuery("listSubagentExecutions", input);
  }
  getSubagentExecutionView(
    input: Parameters<UiSubagentReadClient["getSubagentExecutionView"]>[0],
  ): ReturnType<UiSubagentReadClient["getSubagentExecutionView"]> {
    return this.subagentQuery("getSubagentExecutionView", input);
  }
  getSubagentConversationView(
    input: Parameters<UiSubagentReadClient["getSubagentConversationView"]>[0],
  ): ReturnType<UiSubagentReadClient["getSubagentConversationView"]> {
    return this.subagentQuery("getSubagentConversationView", input);
  }
  watchSubagentConversation(
    input: Parameters<UiSubagentReadClient["watchSubagentConversation"]>[0],
  ): ReturnType<UiSubagentReadClient["watchSubagentConversation"]> {
    return this.subagentQuery("watchSubagentConversation", {
      ...input,
      watchSequence: ++this.subagentWatchSequence,
    });
  }
  unwatchSubagentConversation(
    input: Parameters<UiSubagentReadClient["unwatchSubagentConversation"]>[0],
  ): ReturnType<UiSubagentReadClient["unwatchSubagentConversation"]> {
    return this.subagentQuery("unwatchSubagentConversation", input);
  }
  getSessionView(
    input: UiSessionScope,
  ): ReturnType<UiSessionRecoveryClient["getSessionView"]> {
    return this.sessionQuery("getSessionView", input);
  }
  getSessionHistory(
    input: Parameters<UiSessionRecoveryClient["getSessionHistory"]>[0],
  ): ReturnType<UiSessionRecoveryClient["getSessionHistory"]> {
    return this.sessionQuery("getSessionHistory", input);
  }
  getSessionControl(
    input: UiSessionScope,
  ): ReturnType<UiSessionRecoveryClient["getSessionControl"]> {
    return this.sessionQuery("getSessionControl", input);
  }
  getPromptReceipt(
    input: UiPromptReceiptQuery,
  ): ReturnType<UiSessionRecoveryClient["getPromptReceipt"]> {
    return this.sessionQuery("getPromptReceipt", input);
  }

  getSnapshot(): ReturnType<UiBackendClient["getSnapshot"]> {
    return this.rpc("getSnapshot", []);
  }

  getContextWindowUsage(
    input: Parameters<UiBackendClient["getContextWindowUsage"]>[0],
  ): ReturnType<UiBackendClient["getContextWindowUsage"]> {
    return this.rpc("getContextWindowUsage", [input]);
  }

  subscribeEvents(
    handler: UiEventHandler,
  ): ReturnType<UiBackendClient["subscribeEvents"]> {
    this.handlers.add(handler);
    this.ensureSseLoop();
    return () => {
      this.handlers.delete(handler);
      if (this.handlers.size === 0 && this.permissionHandlers.size === 0) {
        this.abortSseLoop();
      }
    };
  }

  listCommands(
    query: Parameters<UiBackendClient["listCommands"]>[0],
  ): ReturnType<UiBackendClient["listCommands"]> {
    return this.rpc("listCommands", [query]);
  }

  async submitPromptAccepted(
    text: string,
    options?: Parameters<UiBackendClient["submitPromptAccepted"]>[1],
  ): ReturnType<UiBackendClient["submitPromptAccepted"]> {
    await this.ensureInitialized();
    if (options?.initialPermission)
      this.assertSessionSettingsSupported(options.initialPermission.level);
    const epoch = this.permissionBinding?.permissionEpoch;
    const result = await this.rpc<
      Awaited<ReturnType<UiBackendClient["submitPromptAccepted"]>> &
        UiPermissionBinding
    >("submitPromptAccepted", [text, options], {
      imageSubmit: !!options?.images?.length,
    });
    this.adoptPermissionBinding(result, epoch);
    return result;
  }

  submitPromptAndWait(
    text: string,
    options?: Parameters<UiBackendClient["submitPromptAndWait"]>[1],
  ): ReturnType<UiBackendClient["submitPromptAndWait"]> {
    return composeSubmitPromptAndWait(this, text, options);
  }

  editQueuedPrompt(
    input: Parameters<UiBackendClient["editQueuedPrompt"]>[0],
  ): ReturnType<UiBackendClient["editQueuedPrompt"]> {
    return this.rpc("editQueuedPrompt", [input]);
  }

  resubmitRetainedPrompt(
    input: Parameters<UiBackendClient["resubmitRetainedPrompt"]>[0],
  ): ReturnType<UiBackendClient["resubmitRetainedPrompt"]> {
    return this.rpc("resubmitRetainedPrompt", [input]);
  }

  resendSteerInput(
    input: Parameters<UiBackendClient["resendSteerInput"]>[0],
  ): ReturnType<UiBackendClient["resendSteerInput"]> {
    return this.rpc("resendSteerInput", [input]);
  }

  steerQueuedPrompt(
    input: Parameters<UiBackendClient["steerQueuedPrompt"]>[0],
  ): ReturnType<UiBackendClient["steerQueuedPrompt"]> {
    return this.rpc("steerQueuedPrompt", [input]);
  }

  cancelQueuedPrompt(
    input: Parameters<UiBackendClient["cancelQueuedPrompt"]>[0],
  ): ReturnType<UiBackendClient["cancelQueuedPrompt"]> {
    return this.rpc("cancelQueuedPrompt", [input]);
  }

  acquirePromptEditLease(
    input: Parameters<UiBackendClient["acquirePromptEditLease"]>[0],
  ): ReturnType<UiBackendClient["acquirePromptEditLease"]> {
    return this.rpc("acquirePromptEditLease", [input]);
  }

  renewPromptEditLease(
    input: Parameters<UiBackendClient["renewPromptEditLease"]>[0],
  ): ReturnType<UiBackendClient["renewPromptEditLease"]> {
    return this.rpc("renewPromptEditLease", [input]);
  }

  releasePromptEditLease(
    input: Parameters<UiBackendClient["releasePromptEditLease"]>[0],
  ): ReturnType<UiBackendClient["releasePromptEditLease"]> {
    return this.rpc("releasePromptEditLease", [input]);
  }

  waitForPrompt(
    promptId: string,
    options?: Parameters<UiBackendClient["waitForPrompt"]>[1],
  ): ReturnType<UiBackendClient["waitForPrompt"]> {
    return this.rpc("waitForPrompt", [promptId], { signal: options?.signal });
  }

  compactSession(
    options?: Parameters<UiBackendClient["compactSession"]>[0],
  ): ReturnType<UiBackendClient["compactSession"]> {
    const { signal, ...compactOptions } = options ?? {};
    return this.rpc("compactSession", [compactOptions], { signal });
  }

  updateSessionModel(
    input: Parameters<UiBackendClient["updateSessionModel"]>[0],
  ): ReturnType<UiBackendClient["updateSessionModel"]> {
    return this.rpc("updateSessionModel", [input]);
  }

  selectDefaultModel(
    entryId: string,
  ): ReturnType<UiBackendClient["selectDefaultModel"]> {
    return this.rpc("selectDefaultModel", [entryId]);
  }

  selectSubagentModel(
    input: Parameters<UiBackendClient["selectSubagentModel"]>[0],
  ): ReturnType<UiBackendClient["selectSubagentModel"]> {
    return this.rpc("selectSubagentModel", [input]);
  }

  updateSessionReasoning(
    input: Parameters<UiBackendClient["updateSessionReasoning"]>[0],
  ): ReturnType<UiBackendClient["updateSessionReasoning"]> {
    return this.rpc("updateSessionReasoning", [input]);
  }

  renameSession(
    input: Parameters<UiBackendClient["renameSession"]>[0],
  ): ReturnType<UiBackendClient["renameSession"]> {
    return this.rpc("renameSession", [input]);
  }

  markSessionSeen(input: UiMarkSessionSeenInput): Promise<void> {
    return this.rpc("markSessionSeen", [input]);
  }

  exportSession(
    input: Parameters<UiBackendClient["exportSession"]>[0],
  ): ReturnType<UiBackendClient["exportSession"]> {
    return this.rpc("exportSession", [input]);
  }

  forkSession(
    input: Parameters<UiBackendClient["forkSession"]>[0],
  ): ReturnType<UiBackendClient["forkSession"]> {
    return this.rpc("forkSession", [input]);
  }

  previewRewind(
    input: Parameters<UiRewindClient["previewRewind"]>[0],
  ): ReturnType<UiRewindClient["previewRewind"]> {
    return this.rpc("previewRewind", [input]);
  }
  checkUndoRewind(
    input: Parameters<UiRewindClient["checkUndoRewind"]>[0],
  ): ReturnType<UiRewindClient["checkUndoRewind"]> {
    return this.rpc("checkUndoRewind", [input]);
  }
  undoRewind(
    input: Parameters<UiRewindClient["undoRewind"]>[0],
  ): ReturnType<UiRewindClient["undoRewind"]> {
    return this.rpc("undoRewind", [input]);
  }
  rewindSession(
    input: Parameters<UiBackendClient["rewindSession"]>[0],
  ): ReturnType<UiBackendClient["rewindSession"]> {
    return this.rpc("rewindSession", [input]);
  }

  openSideChat(
    input: Parameters<UiBackendClient["openSideChat"]>[0],
  ): ReturnType<UiBackendClient["openSideChat"]> {
    return this.rpc("openSideChat", [input]);
  }

  listSideChats(
    input: Parameters<UiBackendClient["listSideChats"]>[0],
  ): ReturnType<UiBackendClient["listSideChats"]> {
    return this.rpc("listSideChats", [input]);
  }

  closeSideChat(
    input: Parameters<UiBackendClient["closeSideChat"]>[0],
  ): ReturnType<UiBackendClient["closeSideChat"]> {
    return this.rpc("closeSideChat", [input]);
  }

  archiveSession(
    input: Parameters<UiBackendClient["archiveSession"]>[0],
  ): ReturnType<UiBackendClient["archiveSession"]> {
    return this.rpc("archiveSession", [input]);
  }

  getCurrentModel(
    input?: Parameters<UiBackendClient["getCurrentModel"]>[0] | null,
  ): ReturnType<UiBackendClient["getCurrentModel"]> {
    // The TUI's JSON-cloned positional arguments encode explicit undefined as null.
    return this.rpc(
      "getCurrentModel",
      input === undefined || input === null ? [] : [input],
    );
  }

  probeModelContextWindow(
    input: Parameters<UiBackendClient["probeModelContextWindow"]>[0],
  ): ReturnType<UiBackendClient["probeModelContextWindow"]> {
    return this.rpc("probeModelContextWindow", [input]);
  }

  connectModel(
    input: Parameters<UiBackendClient["connectModel"]>[0],
  ): ReturnType<UiBackendClient["connectModel"]> {
    return this.rpc("connectModel", [input]);
  }

  setSearchApiKey(
    input: Parameters<UiBackendClient["setSearchApiKey"]>[0],
  ): ReturnType<UiBackendClient["setSearchApiKey"]> {
    return this.rpc("setSearchApiKey", [input]);
  }

  private assertSessionSettingsSupported(level?: string): void {
    if (level === "auto-review" && !this.autoReviewSupported)
      throw new Error("Update the daemon to use Auto-review");
    if (!this.sessionSettingsSupported)
      throw new Error("Update the daemon to use session settings");
  }

  async setPermission(
    input: Parameters<UiBackendClient["setPermission"]>[0],
  ): ReturnType<UiBackendClient["setPermission"]> {
    await this.ensureInitialized();
    this.assertSessionSettingsSupported(input.level);
    return this.rpc("setPermission", [input, this.permissionBinding]);
  }

  async executeCommand(
    invocation: Parameters<UiBackendClient["executeCommand"]>[0],
    options?: Parameters<UiBackendClient["executeCommand"]>[1],
  ): ReturnType<UiBackendClient["executeCommand"]> {
    const scopedSetting =
      invocation.commandId === "permission" ||
      invocation.commandId === "mode.toggle";
    if (
      scopedSetting ||
      (invocation.initialPermission &&
        invocation.commandId.startsWith("skill."))
    ) {
      await this.ensureInitialized();
      this.assertSessionSettingsSupported(invocation.initialPermission?.level);
    }
    const completion = await this.rpc(
      "executeCommand",
      scopedSetting ? [invocation, this.permissionBinding] : [invocation],
      {
        signal: options?.signal,
      },
    );
    if (
      !isUiCommandCompletion(completion) ||
      completion.clientInvocationId !== invocation.clientInvocationId ||
      (!invocation.commandId.startsWith("skill.") &&
        completion.promptReceipt !== undefined) ||
      (completion.promptReceipt !== undefined &&
        invocation.clientRequestId !== undefined &&
        completion.promptReceipt.clientRequestId !== invocation.clientRequestId)
    )
      throw new Error(
        "Command result is unconfirmed: daemon returned no valid completion",
      );
    return completion;
  }

  respondPermission(
    requestId: string,
    response: Parameters<UiBackendClient["respondPermission"]>[1],
    context?: Parameters<UiBackendClient["respondPermission"]>[2],
  ): ReturnType<UiBackendClient["respondPermission"]> {
    return this.ensureInitialized().then(() =>
      this.rpc("respondPermission", [
        requestId,
        response,
        context ?? this.permissionBinding,
      ]),
    );
  }

  respondInteraction(
    interactionId: string,
    response: Parameters<UiBackendClient["respondInteraction"]>[1],
  ): ReturnType<UiBackendClient["respondInteraction"]> {
    return this.rpc("respondInteraction", [interactionId, response]);
  }

  async abortRun(runId: string): ReturnType<UiBackendClient["abortRun"]> {
    await this.ensureInitialized();
    const binding = this.permissionBinding;
    await this.rpc("abortRun", [
      runId,
      {
        sessionId: binding?.rootSessionId,
        runtimeEpoch: binding?.permissionEpoch,
        bindingGeneration: binding?.bindingGeneration,
      },
    ]);
  }

  closeAdmission(): void {
    this.closing = true;
  }

  async dispose(): Promise<void> {
    this.closeAdmission();
    this.initializeController?.abort();
    this.handlers.clear();
    this.permissionHandlers.clear();
    const pendingLoop = this.sseLoop;
    this.abortSseLoop();
    await pendingLoop?.catch((error: unknown) => {
      ignoreAbort(error);
    });
    await this.leave();
  }

  /** Lets another window continue at once instead of after the reconnect wait. */
  private async leave(): Promise<void> {
    if (!this.tui || !this.permissionBinding) return;
    await this.fetchImpl(`${this.baseUrl}/api/rpc`, {
      body: JSON.stringify(
        createDaemonRpcRequest({
          clientId: this.clientId,
          id: randomUUID(),
          method: "disconnectClient",
          params: [],
        }),
      ),
      headers: this.requestHeaders({ "content-type": "application/json" }),
      method: "POST",
      signal: AbortSignal.timeout(1_000),
    }).catch(() => undefined);
  }

  private async rpc<T>(
    method: DaemonRpcMethod,
    params: readonly unknown[],
    options: {
      readonly signal?: AbortSignal;
      readonly skipInitialize?: boolean;
      readonly imageSubmit?: boolean;
    } = {},
  ): Promise<T> {
    this.assertOpen();
    if (options.skipInitialize !== true) {
      await this.ensureInitialized();
    }
    this.assertOpen();
    const request = createDaemonRpcRequest({
      clientId: this.clientId,
      id: randomUUID(),
      method,
      params,
    });
    let response: Response;
    try {
      response = await this.fetchImpl(
        `${this.baseUrl}/api/rpc${options.imageSubmit ? "/prompt-images" : ""}`,
        {
          body: JSON.stringify(request),
          headers: this.requestHeaders({ "content-type": "application/json" }),
          method: "POST",
          signal: options.signal,
        },
      );
    } catch (error) {
      if (
        (method === "executeCommand" ||
          method === "compactSession" ||
          method === "listShellJobs" ||
          method === "getShellJobOutput" ||
          method === "readShellJobLog" ||
          method === "stopShellJob" ||
          method === "abandonShellJob" ||
          method === "listSubagentInstances" ||
          method === "stopSubagent") &&
        options.signal?.aborted &&
        isAbortError(error)
      )
        throw error;
      throw daemonConnectionError(method, error);
    }
    if (response.status === 403) this.tui?.onDisconnect();
    let responseJson: unknown;
    try {
      responseJson = await response.json();
    } catch (error) {
      if (
        (method === "executeCommand" ||
          method === "compactSession" ||
          method === "listShellJobs" ||
          method === "getShellJobOutput" ||
          method === "readShellJobLog" ||
          method === "stopShellJob" ||
          method === "abandonShellJob" ||
          method === "listSubagentInstances" ||
          method === "stopSubagent") &&
        options.signal?.aborted &&
        isAbortError(error)
      )
        throw error;
      if (!response.ok) {
        throw new Error(
          `Daemon request ${method} failed with HTTP ${String(response.status)}`,
        );
      }
      throw new Error(
        `Daemon request ${method} returned invalid JSON: ${errorMessage(error)}`,
      );
    }
    const body = parseRpcResponse(responseJson);
    if (!body.ok) {
      throw Object.assign(new Error(body.error.message), body.error);
    }
    if (!response.ok) {
      throw new Error(
        `Daemon request ${method} failed with HTTP ${String(response.status)}`,
      );
    }
    return body.result as T;
  }

  private async ensureInitialized(): Promise<void> {
    if (this.startupIntent === undefined) {
      return;
    }
    if (!this.initializePromise) {
      const controller = new AbortController();
      this.initializeController = controller;
      const timeout = setTimeout(() => {
        controller.abort();
      }, 10_000);
      const intent = { ...this.startupIntent, autoReview: true };
      const initialize = (
        startup: DaemonStartupIntent,
      ): Promise<
        | (UiPermissionBinding & {
            sessionSettings?: boolean;
            autoReview?: boolean;
            runtimeEpoch?: string;
            sessionRecoveryVersion?: number;
          })
        | undefined
      > =>
        this.rpc("initializeClient", [startup], {
          skipInitialize: true,
          signal: controller.signal,
        });
      // Never send a third-level startup write until the daemon advertises it.
      const probe = intent.initialPermission?.level === "auto-review";
      this.initializePromise = initialize(
        probe ? { ...intent, initialPermission: undefined } : intent,
      )
        .then(async (binding) => {
          if (probe) {
            if (binding?.autoReview !== true)
              throw new Error("Update the daemon to use Auto-review");
            binding = await initialize(intent);
          }
          this.autoReviewSupported = binding?.autoReview === true;
          this.permissionBinding = binding;
          this.sessionSettingsSupported = binding?.sessionSettings === true;
          if (this.startupIntent?.initialPermission)
            this.assertSessionSettingsSupported(
              this.startupIntent.initialPermission.level,
            );
          this.sessionRecoveryVersion =
            binding?.runtimeEpoch === binding?.permissionEpoch
              ? (binding?.sessionRecoveryVersion ?? 0)
              : 0;
        })
        .catch((error: unknown) => {
          this.initializePromise = undefined;
          throw error;
        })
        .finally(() => {
          clearTimeout(timeout);
          if (this.initializeController === controller)
            this.initializeController = undefined;
        });
    }
    await this.initializePromise;
  }

  private ensureSseLoop(): void {
    this.assertOpen();
    if (this.sseLoop) {
      return;
    }
    const controller = new AbortController();
    this.abortController = controller;
    this.sseLoop = this.runSseReconnectLoop(controller.signal)
      .catch((error: unknown) => {
        if (isAbortError(error)) {
          return;
        }
      })
      .finally(() => {
        if (this.abortController === controller) {
          this.abortController = undefined;
          this.sseLoop = undefined;
        }
      });
  }

  private abortSseLoop(): void {
    this.permissionConnectionLive = false;
    this.permissionConnectionHealthySince = undefined;
    this.abortController?.abort();
    this.abortController = undefined;
    this.sseLoop = undefined;
  }

  private async runSseReconnectLoop(signal: AbortSignal): Promise<void> {
    const cancelled = (): boolean => signal.aborted;
    let failures = 0;
    while (
      !signal.aborted &&
      (this.handlers.size > 0 || this.permissionHandlers.size > 0)
    ) {
      try {
        await this.ensureInitialized();
        if (cancelled()) return;
        await this.openSseConnection(signal);
      } catch {
        if (cancelled()) return;
      }
      // A brief hello does not make repeated connection failures healthy.
      if (
        this.permissionConnectionHealthySince !== undefined &&
        Date.now() - this.permissionConnectionHealthySince >= 1_000
      )
        failures = 0;
      const reconnectDelay =
        SSE_RECONNECT_DELAYS_MS[
          Math.min(failures, SSE_RECONNECT_DELAYS_MS.length - 1)
        ] ?? 30_000;
      failures += 1;
      this.permissionConnectionLive = false;
      this.permissionConnectionHealthySince = undefined;
      this.emitSessionResync(true);
      this.permissionFailure(
        new Error("Permission event connection interrupted"),
      );
      if (this.handlers.size > 0 || this.permissionHandlers.size > 0) {
        await delay(reconnectDelay, signal);
      }
    }
  }

  private async openSseConnection(signal: AbortSignal): Promise<void> {
    const url = new URL(`${this.baseUrl}/api/events`);
    url.searchParams.set("clientId", this.clientId);
    const headers = this.requestHeaders({ accept: "text/event-stream" });
    if (this.lastEventId !== undefined) {
      headers["last-event-id"] = this.lastEventId;
    }
    const response = await this.fetchImpl(url, {
      headers,
      signal,
    });
    if (!response.ok) {
      if (response.status === 403) this.tui?.onDisconnect();
      throw new Error(
        `Daemon SSE connection failed: ${String(response.status)}`,
      );
    }
    const reader = response.body?.getReader() as
      | ReadableStreamDefaultReader<Uint8Array>
      | undefined;
    if (!reader) {
      throw new Error("Daemon SSE response body is missing");
    }

    this.connectionGeneration += 1;
    const abortReader = (): void => {
      void reader.cancel().catch(() => undefined);
    };
    signal.addEventListener("abort", abortReader, { once: true });
    try {
      await this.readSseFrames(reader, signal);
    } finally {
      signal.removeEventListener("abort", abortReader);
      reader.releaseLock();
    }
  }

  private async readSseFrames(
    reader: ReadableStreamDefaultReader<Uint8Array>,
    signal: AbortSignal,
  ): Promise<void> {
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
      if (signal.aborted) {
        return;
      }
      const readResult = await reader.read();
      if (readResult.done) {
        return;
      }
      buffer += decoder.decode(readResult.value, { stream: true });
      for (;;) {
        const boundary = buffer.indexOf("\n\n");
        if (boundary < 0) {
          break;
        }
        const frame = buffer.slice(0, boundary);
        buffer = buffer.slice(boundary + 2);
        this.handleSseFrame(frame);
      }
    }
  }

  private handleSseFrame(frame: string): void {
    if (frame === ": ohbaby-disconnect" && this.tui) {
      this.tui.onDisconnect();
      this.abortSseLoop();
      return;
    }
    const lines = frame.split("\n");
    const id = lines
      .find((line) => line.startsWith("id: "))
      ?.slice("id: ".length);
    const data = lines
      .find((line) => line.startsWith("data: "))
      ?.slice("data: ".length);
    if (!data) {
      return;
    }

    const event = parseDaemonSseEvent(JSON.parse(data) as unknown);
    if (event.type === "hello") {
      this.permissionConnectionLive = true;
      this.permissionConnectionHealthySince ??= Date.now();
      if (
        this.permissionBinding?.permissionEpoch === event.permissionEpoch &&
        event.bindingGeneration < this.permissionBinding.bindingGeneration
      )
        return;
      this.sessionSettingsSupported = event.sessionSettings === true;
      this.autoReviewSupported = event.autoReview === true;
      this.permissionBinding = {
        permissionEpoch: event.permissionEpoch,
        rootSessionId: event.rootSessionId,
        bindingGeneration: event.bindingGeneration,
      };
      this.sessionRecoveryVersion =
        event.runtimeEpoch === event.permissionEpoch
          ? (event.sessionRecoveryVersion ?? 0)
          : 0;
      this.emitSessionResync();
      if (event.rootSessionId !== null)
        this.emitEvent({
          type: "session.occupancy.updated",
          sessionId: event.rootSessionId,
          occupied: event.sessionOccupied === true,
        });
      this.emitPermissionEvent({
        type: "permission.resync-required",
        ...this.permissionBinding,
        connectionGeneration: this.connectionGeneration,
      });
      return;
    }
    if (event.type === "resync-required") {
      this.lastEventId = String(event.maxSeqNum);
      if (this.permissionBinding)
        this.emitPermissionEvent({
          type: "permission.resync-required",
          ...this.permissionBinding,
        });
      this.emitSessionResync();
      return;
    }
    if (
      event.type === "files.changed" ||
      event.type === "files.scope-changed"
    ) {
      this.emitEvent(event);
      return;
    }
    if (event.type !== "ui.event") return;
    if (
      event.event.type === "permission.requested" ||
      event.event.type === "permission.resolved" ||
      event.event.type === "permission.unavailable"
    ) {
      this.emitPermissionEvent(event.event);
      return;
    }
    if (id !== undefined) this.lastEventId = id;
    if (event.event.type !== "snapshot.replaced") this.emitEvent(event.event);
  }

  private emitSessionResync(disconnected = false): void {
    const binding = this.permissionBinding;
    if (!binding) return;
    this.emitEvent({
      type: "session.resync-required",
      runtimeEpoch: binding.permissionEpoch,
      sessionId: binding.rootSessionId,
      bindingGeneration: binding.bindingGeneration,
      connectionGeneration: this.connectionGeneration,
      disconnected,
      unsupported: this.sessionRecoveryVersion !== 1,
    });
  }

  private permissionFailure(error: unknown): void {
    for (const onError of this.permissionHandlers.values()) {
      try {
        onError?.(error);
      } catch {
        /* Observer owns its failure. */
      }
    }
  }
  private emitPermissionEvent(event: UiPermissionEvent): void {
    for (const [handler, onError] of [...this.permissionHandlers]) {
      try {
        handler(event);
      } catch (error) {
        try {
          onError?.(error);
        } catch {
          /* Observer owns its failure. */
        }
      }
    }
  }

  private emitEvent(event: UiEvent): void {
    for (const handler of Array.from(this.handlers)) {
      try {
        handler(event);
      } catch {
        /* Observer owns its failure. */
      }
    }
  }

  private requestHeaders(
    headers: Record<string, string>,
  ): Record<string, string> {
    return {
      ...headers,
      ...(this.tui && {
        "x-ohbaby-client-kind": "tui",
        "x-ohbaby-version": this.tui.version,
      }),
      ...(this.authToken === undefined
        ? {}
        : { authorization: daemonAuthHeader(this.authToken) }),
      ...requestDirectoryHeaders(this.directory),
    };
  }
}

export function createRemoteUiBackendClient(
  options: RemoteDaemonClientOptions,
): RemoteUiBackendClient {
  return new RemoteDaemonClient(options);
}

export function createRemoteCoreApiHost(
  options: RemoteDaemonClientOptions,
): CoreApiHost {
  const client = createRemoteUiBackendClient(options);
  return {
    callbacks: {
      subscribeEvents(handler): ReturnType<SDKAPI["subscribeEvents"]> {
        return client.subscribeEvents(handler);
      },
    },
    core: client,
    closeAdmission(): void {
      client.closeAdmission();
    },
    dispose(options: ShutdownOptions = createShutdownOptions()): Promise<void> {
      client.closeAdmission();
      return withinShutdown(options, "remote-client", () => client.dispose());
    },
  };
}
