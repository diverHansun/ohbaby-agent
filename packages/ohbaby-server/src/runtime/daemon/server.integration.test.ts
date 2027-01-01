import type { ExitItem, SharedServiceStatus } from "./shared-service.js";
import type { DaemonRpcMethod } from "../../protocols/jsonrpc/protocol.js";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  REQUEST_DIRECTORY_ENCODING_HEADER,
  REQUEST_DIRECTORY_ENCODING_PERCENT_UTF8,
  REQUEST_DIRECTORY_HEADER,
} from "ohbaby-sdk";
import {
  request as httpRequest,
  createServer as createHttpServer,
} from "node:http";
import { describe, expect, it, vi } from "vitest";
import type {
  SubmitPromptOptions,
  UiBackendClient,
  UiCompactSessionResult,
  UiCompactSessionUsage,
  UiConnectModelResult,
  UiEvent,
  UiEventHandler,
  UiMessage,
  UiPermissionState,
  UiSetSearchApiKeyResult,
  UiSnapshot,
  UiUnsubscribe,
} from "ohbaby-sdk";
import {
  createDaemonHttpServer,
  type DaemonHttpServerOptions,
} from "./server.js";
import { daemonAuthHeader } from "../../auth/token.js";
import { TerminalManager } from "../../terminal/terminal-manager.js";
import { createInProcessUiBackendClient } from "ohbaby-agent";

const timestamp = "2026-06-12T00:00:00.000Z";
const authToken = "token_1";

function authHeaders(): Record<string, string> {
  return { authorization: daemonAuthHeader(authToken) };
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
}

function emptySnapshot(): UiSnapshot {
  return {
    activeSessionId: null,
    permission: {
      level: "default",
      mode: "auto",
      sessionRules: [],
    },
    permissions: [],
    runs: [],
    sessions: [],
    status: { kind: "idle" },
  };
}

function defaultPermissionState(): UiPermissionState {
  return {
    level: "default",
    mode: "auto",
    sessionRules: [],
  };
}

function compactUsage(): UiCompactSessionUsage {
  return {
    contextLimit: 100,
    currentTokens: 1,
    modelId: "fake-model",
    remainingTokens: 99,
    usageRatio: 0.01,
  };
}

function compactResult(): UiCompactSessionResult {
  const usage = compactUsage();
  return {
    sessionId: "session_1",
    status: "not-needed",
    usageAfter: usage,
    usageBefore: usage,
  };
}

function connectModelResult(): UiConnectModelResult {
  return {
    apiKeyEnv: "FAKE_API_KEY",
    baseUrl: "https://example.invalid/v1",
    contextWindowSource: "default",
    contextWindowTokens: 100,
    envPath: ".env",
    interfaceProvider: "openai-compatible",
    model: "fake-model",
    modelJsonPath: "model.json",
    provider: "fake",
    saved: true,
  };
}

function setSearchApiKeyResult(): UiSetSearchApiKeyResult {
  return {
    apiKeyEnv: "TAVILY_API_KEY",
    envPath: ".env",
    provider: "tavily",
    searchJsonPath: "search.json",
  };
}

function sessionUpdated(): UiEvent {
  return {
    session: {
      createdAt: timestamp,
      id: "session_1",
      messages: [],
      title: "Session",
      updatedAt: timestamp,
    },
    type: "session.updated",
  };
}

function runUpdated(runId: string, sessionId = "session_1"): UiEvent {
  return {
    run: {
      id: runId,
      sessionId,
      startedAt: timestamp,
      status: { kind: "running", runId },
      updatedAt: timestamp,
    },
    type: "run.updated",
  };
}

function messageAppended(sessionId = "session_1"): UiEvent {
  return {
    message: {
      createdAt: timestamp,
      id: `message_${sessionId}`,
      parts: [{ text: `Prompt for ${sessionId}`, type: "text" }],
      role: "user",
    },
    sessionId,
    type: "message.appended",
  };
}

function textMessage(id: string, text: string): UiMessage {
  return {
    createdAt: timestamp,
    id,
    parts: [{ text, type: "text" }],
    role: "user",
  };
}

function sessionWithMessages(
  id: string,
  messages: readonly UiMessage[],
): UiSnapshot["sessions"][number] {
  return {
    createdAt: timestamp,
    id,
    messages,
    title: id,
    updatedAt: timestamp,
  };
}

function snapshotReplaced(activeSessionId: string | null): UiEvent {
  return {
    snapshot: {
      ...emptySnapshot(),
      activeSessionId,
      sessions: [
        {
          createdAt: timestamp,
          id: "session_1",
          messages: [],
          title: "Session 1",
          updatedAt: timestamp,
        },
      ],
    },
    type: "snapshot.replaced",
  };
}

function runtimeRunning(runId: string): UiEvent {
  return {
    status: { kind: "running", runId },
    type: "runtime.updated",
  };
}

function commandResultDelivered(): UiEvent {
  return {
    clientInvocationId: "invoke_1",
    commandRunId: "command_1",
    output: { kind: "text", text: "done" },
    timestamp: Date.parse(timestamp),
    type: "command.result.delivered",
  };
}

function commandStarted(): Extract<UiEvent, { type: "command.started" }> {
  return {
    command: {
      clientInvocationId: "invoke_1",
      commandId: "status",
      commandRunId: "command_1",
      path: ["status"],
      surface: "web",
    },
    timestamp: Date.parse(timestamp),
    type: "command.started",
  };
}

function interactionRequested(): Extract<
  UiEvent,
  { type: "interaction.requested" }
> {
  return {
    request: {
      clientInvocationId: "invoke_1",
      commandRunId: "command_1",
      interactionId: "interaction_1",
      kind: "confirm",
      subject: "permission",
    },
    timestamp: Date.parse(timestamp),
    type: "interaction.requested",
  };
}

function commandSessionSelected(sessionId: string): UiEvent {
  return {
    action: {
      data: { choiceId: sessionId, source: "new" },
      kind: "session.selected",
    },
    clientInvocationId: "invoke_1",
    commandRunId: "command_1",
    timestamp: Date.parse(timestamp),
    type: "command.result.delivered",
  };
}

function permissionRequested(
  runId: string,
  rootSessionId = "session_1",
): Extract<UiEvent, { type: "permission.requested" }> {
  return {
    request: {
      choices: [{ id: "allow", intent: "allow", label: "Allow" }],
      description: "Allow tool",
      id: `permission_${runId}`,
      sessionId: rootSessionId,
      rootSessionId,
      callId: "call_1",
      messageId: "message_1",
      createdAt: 1,
      runId,
      title: "Tool permission",
    },
    type: "permission.requested",
    permissionEpoch: "test-epoch",
    rootSessionId,
    permissionRevision: 1,
  };
}

class FakeBackend implements UiBackendClient {
  exportSession(): ReturnType<UiBackendClient["exportSession"]> {
    return Promise.reject(new Error("Not implemented"));
  }

  private readonly createdSessions: Awaited<
    ReturnType<UiBackendClient["getSessionIndex"]>
  >[number][] = [];
  getSessionIndex(): ReturnType<UiBackendClient["getSessionIndex"]> {
    return Promise.resolve([
      ...this.snapshot.sessions,
      ...this.createdSessions,
      ...[
        "session_1",
        "session_2",
        "session_selected",
        "session_target",
        "session_a",
        "session_b",
      ]
        .filter((id) => !this.snapshot.sessions.some((s) => s.id === id))
        .map((id) => ({
          id,
          title: id,
          createdAt: timestamp,
          updatedAt: timestamp,
        })),
    ]);
  }
  getSelectedSessionId(): Promise<string | null> {
    return Promise.resolve(this.snapshot.activeSessionId);
  }
  createSession(): ReturnType<UiBackendClient["createSession"]> {
    const session = {
      id: "session_new",
      title: "New session",
      createdAt: timestamp,
      updatedAt: timestamp,
    };
    this.createdSessions.push(session);
    return Promise.resolve(session);
  }
  selectSession(_sessionId: string): Promise<void> {
    return Promise.resolve();
  }
  getPermissionSnapshot(
    input: Parameters<UiBackendClient["getPermissionSnapshot"]>[0],
  ): ReturnType<UiBackendClient["getPermissionSnapshot"]> {
    return Promise.resolve({
      permissionEpoch: "test-epoch",
      rootSessionId: input.rootSessionId,
      permissionRevision: 0,
      requests: this.snapshot.permissions.filter(
        (request) => request.rootSessionId === input.rootSessionId,
      ),
    });
  }
  subscribePermissionEvents(
    handler: Parameters<UiBackendClient["subscribePermissionEvents"]>[0],
  ): () => void {
    return this.subscribeEvents((event) => {
      if (
        event.type === "permission.requested" ||
        event.type === "permission.resolved" ||
        event.type === "permission.unavailable"
      )
        handler(event);
    });
  }

  private nextPromptId = 0;
  private readonly promptCompletions = new Map<
    string,
    ReturnType<UiBackendClient["waitForPrompt"]>
  >();
  readonly handlers = new Set<UiEventHandler>();
  readonly permissionResponses: {
    readonly requestId: string;
    readonly response: Parameters<UiBackendClient["respondPermission"]>[1];
  }[] = [];
  readonly interactionResponses: {
    readonly interactionId: string;
    readonly response: Parameters<UiBackendClient["respondInteraction"]>[1];
  }[] = [];
  readonly submitted: {
    readonly text: string;
    readonly options?: SubmitPromptOptions;
  }[] = [];
  readonly commandInvocations: Parameters<
    UiBackendClient["executeCommand"]
  >[0][] = [];
  emitOnSubmit = true;
  holdSubmits = false;
  lastWaitSignal: AbortSignal | undefined;
  waitAbortObserved = false;
  subscribeError: Error | undefined;
  private readonly submitResolvers: (() => void)[] = [];

  constructor(private snapshot: UiSnapshot = emptySnapshot()) {}

  emit(event: UiEvent): void {
    for (const handler of this.handlers) {
      handler(event);
    }
  }

  resolveHeldSubmits(): void {
    for (const resolve of this.submitResolvers.splice(0)) {
      resolve();
    }
  }

  resolveNextSubmit(): void {
    this.submitResolvers.shift()?.();
  }

  getSnapshot(): Promise<UiSnapshot> {
    return Promise.resolve(this.snapshot);
  }

  getContextWindowUsage(): Promise<null> {
    return Promise.resolve(null);
  }

  subscribeEvents(handler: UiEventHandler): UiUnsubscribe {
    if (this.subscribeError) {
      throw this.subscribeError;
    }
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  listCommands(): ReturnType<UiBackendClient["listCommands"]> {
    return Promise.resolve({ commands: [], version: "v1" });
  }

  performPrompt(text: string, options?: SubmitPromptOptions): Promise<void> {
    this.submitted.push({ text, ...(options ? { options } : {}) });
    if (this.emitOnSubmit) {
      this.emit(runUpdated("run_1", options?.sessionId));
      this.emit(permissionRequested("run_1"));
    }
    if (this.holdSubmits) {
      return new Promise((resolve) => {
        this.submitResolvers.push(resolve);
      });
    }
    return Promise.resolve();
  }

  submitPromptAccepted(
    text: string,
    options?: SubmitPromptOptions,
  ): ReturnType<UiBackendClient["submitPromptAccepted"]> {
    const promptId = `prompt_fake_${String(++this.nextPromptId)}`;
    const sessionId = options?.sessionId ?? "session_fake";
    this.snapshot = {
      ...this.snapshot,
      prompts: [
        ...(this.snapshot.prompts ?? []),
        {
          clientRequestId: options?.clientRequestId ?? `request_${promptId}`,
          createdAt: timestamp,
          promptId,
          scopeKey: "/workspace",
          sessionId,
          status: "queued",
          text,
          updatedAt: timestamp,
          userMessageId: `message_${promptId}`,
        },
      ],
    };
    const completion = this.performPrompt(text, options).then(() => ({
      prompt: {
        clientRequestId: options?.clientRequestId ?? `request_${promptId}`,
        createdAt: timestamp,
        endedAt: timestamp,
        promptId,
        scopeKey: "/workspace",
        sessionId,
        status: "succeeded" as const,
        text,
        updatedAt: timestamp,
        userMessageId: `message_${promptId}`,
      },
    }));
    this.promptCompletions.set(promptId, completion);
    return Promise.resolve({
      clientRequestId: options?.clientRequestId ?? `request_${promptId}`,
      createdAt: timestamp,
      promptId,
      sessionId,
      status: "queued",
      userMessageId: `message_${promptId}`,
    });
  }

  async submitPromptAndWait(
    text: string,
    options?: Parameters<UiBackendClient["submitPromptAndWait"]>[1],
  ): ReturnType<UiBackendClient["submitPromptAndWait"]> {
    const receipt = await this.submitPromptAccepted(text, options);
    return this.waitForPrompt(receipt.promptId);
  }

  waitForPrompt(
    promptId: string,
    options?: Parameters<UiBackendClient["waitForPrompt"]>[1],
  ): ReturnType<UiBackendClient["waitForPrompt"]> {
    const completion =
      this.promptCompletions.get(promptId) ??
      Promise.reject(new Error(`Unknown prompt: ${promptId}`));
    if (!options?.signal) return completion;
    this.lastWaitSignal = options.signal;
    return Promise.race([
      completion,
      new Promise<never>((_resolve, reject) => {
        const abort = (): void => {
          this.waitAbortObserved = true;
          reject(new DOMException("wait aborted", "AbortError"));
        };
        if (options.signal?.aborted) abort();
        else options.signal?.addEventListener("abort", abort, { once: true });
      }),
    ]);
  }

  resubmitRetainedPrompt(): ReturnType<
    UiBackendClient["resubmitRetainedPrompt"]
  > {
    return Promise.reject(new Error("Unused retained resubmission stub"));
  }
  resubmitRetainedPromptForOwner(
    _input: Parameters<UiBackendClient["resubmitRetainedPrompt"]>[0],
    _owner: string,
  ): ReturnType<UiBackendClient["resubmitRetainedPrompt"]> {
    return this.resubmitRetainedPrompt();
  }

  editQueuedPrompt(): ReturnType<UiBackendClient["editQueuedPrompt"]> {
    return Promise.reject(new Error("No queued prompt in fake backend"));
  }

  resendSteerInput(
    _input: Parameters<UiBackendClient["resendSteerInput"]>[0],
  ): ReturnType<UiBackendClient["resendSteerInput"]> {
    return Promise.reject(new Error("unused"));
  }
  resendSteerInputForOwner(
    input: Parameters<UiBackendClient["resendSteerInput"]>[0],
    _owner: string,
    _sessionId?: string,
  ): ReturnType<UiBackendClient["resendSteerInput"]> {
    return this.resendSteerInput(input);
  }
  steerQueuedPrompt(
    _input: Parameters<UiBackendClient["steerQueuedPrompt"]>[0],
  ): ReturnType<UiBackendClient["steerQueuedPrompt"]> {
    return Promise.reject(new Error("unused"));
  }
  steerQueuedPromptForOwner(
    input: Parameters<UiBackendClient["steerQueuedPrompt"]>[0],
    _owner?: string,
  ): ReturnType<UiBackendClient["steerQueuedPrompt"]> {
    return this.steerQueuedPrompt(input);
  }

  cancelQueuedPrompt(): ReturnType<UiBackendClient["cancelQueuedPrompt"]> {
    return Promise.reject(new Error("No queued prompt in fake backend"));
  }

  acquirePromptEditLease(): ReturnType<
    UiBackendClient["acquirePromptEditLease"]
  > {
    return Promise.reject(new Error("No queued prompt in fake backend"));
  }

  renewPromptEditLease(): ReturnType<UiBackendClient["renewPromptEditLease"]> {
    return Promise.reject(new Error("No queued prompt in fake backend"));
  }

  releasePromptEditLease(): ReturnType<
    UiBackendClient["releasePromptEditLease"]
  > {
    return Promise.reject(new Error("No queued prompt in fake backend"));
  }

  editQueuedPromptForOwner(): ReturnType<UiBackendClient["editQueuedPrompt"]> {
    return this.editQueuedPrompt();
  }

  cancelQueuedPromptForOwner(): ReturnType<
    UiBackendClient["cancelQueuedPrompt"]
  > {
    return this.cancelQueuedPrompt();
  }

  acquirePromptEditLeaseForOwner(): ReturnType<
    UiBackendClient["acquirePromptEditLease"]
  > {
    return this.acquirePromptEditLease();
  }

  renewPromptEditLeaseForOwner(): ReturnType<
    UiBackendClient["renewPromptEditLease"]
  > {
    return this.renewPromptEditLease();
  }

  releasePromptEditLeaseForOwner(): ReturnType<
    UiBackendClient["releasePromptEditLease"]
  > {
    return this.releasePromptEditLease();
  }

  compactSession(): ReturnType<UiBackendClient["compactSession"]> {
    return Promise.resolve(compactResult());
  }

  updateSessionModel(
    input: Parameters<UiBackendClient["updateSessionModel"]>[0],
  ): ReturnType<UiBackendClient["updateSessionModel"]> {
    return Promise.resolve({
      id: input.sessionId,
      modelEntryId: input.modelEntryId ?? undefined,
      title: "test",
      messages: [],
      createdAt: "now",
      updatedAt: "now",
    });
  }
  selectDefaultModel(): ReturnType<UiBackendClient["selectDefaultModel"]> {
    return Promise.resolve({
      ok: true,
      active: null,
      subagent: null,
      models: [],
    });
  }

  selectSubagentModel(
    _input: Parameters<UiBackendClient["selectSubagentModel"]>[0],
  ): ReturnType<UiBackendClient["selectSubagentModel"]> {
    return Promise.resolve({
      ok: true,
      active: null,
      subagent: null,
      models: [],
    });
  }

  updateSessionReasoning(
    input: Parameters<UiBackendClient["updateSessionReasoning"]>[0],
  ): ReturnType<UiBackendClient["updateSessionReasoning"]> {
    return Promise.resolve({
      id: input.sessionId,
      reasoning: input.reasoning ?? undefined,
      title: "Test",
      messages: [],
      createdAt: "2026-09-17T00:00:00Z",
      updatedAt: "2026-09-17T00:00:00Z",
    });
  }

  renameSession(
    input: Parameters<UiBackendClient["renameSession"]>[0],
  ): ReturnType<UiBackendClient["renameSession"]> {
    return Promise.resolve({
      id: input.sessionId,
      title: input.title,
      messages: [],
      createdAt: "2026-09-17T00:00:00Z",
      updatedAt: "2026-09-17T00:00:00Z",
    });
  }

  forkSession(): Promise<never> {
    throw new Error("unused");
  }
  rewindSessionForOwner(): Promise<never> {
    throw new Error("unused");
  }
  rewindSession(): Promise<never> {
    throw new Error("unused");
  }
  openSideChat(): Promise<never> {
    throw new Error("unused");
  }
  listSideChats(): Promise<never> {
    throw new Error("unused");
  }
  closeSideChat(): Promise<never> {
    throw new Error("unused");
  }

  archiveSession(): ReturnType<UiBackendClient["archiveSession"]> {
    return Promise.resolve();
  }

  getCurrentModel(): ReturnType<UiBackendClient["getCurrentModel"]> {
    return Promise.resolve(null);
  }

  probeModelContextWindow(): ReturnType<
    UiBackendClient["probeModelContextWindow"]
  > {
    return Promise.resolve({
      contextWindowSource: "default",
      contextWindowTokens: 128_000,
    });
  }

  connectModel(): ReturnType<UiBackendClient["connectModel"]> {
    return Promise.resolve(connectModelResult());
  }

  setSearchApiKey(): ReturnType<UiBackendClient["setSearchApiKey"]> {
    return Promise.resolve(setSearchApiKeyResult());
  }

  setPermission(
    input: Parameters<UiBackendClient["setPermission"]>[0],
  ): ReturnType<UiBackendClient["setPermission"]> {
    this.snapshot = {
      ...this.snapshot,
      permission: {
        ...(this.snapshot.permission ?? defaultPermissionState()),
        ...input,
      },
    };
    const permission = this.snapshot.permission ?? defaultPermissionState();
    this.emit({ permission, type: "permission.updated" });
    return Promise.resolve(permission);
  }

  commandEvents: UiEvent[] = [];

  executeCommand(
    invocation: Parameters<UiBackendClient["executeCommand"]>[0],
  ): ReturnType<UiBackendClient["executeCommand"]> {
    this.commandInvocations.push(invocation);
    for (const event of this.commandEvents) this.emit(event);
    return Promise.resolve({
      ...{
        status: "completed" as const,
        commandRunId: "command_1",
        clientInvocationId: "invoke_1",
        outputCount: 0,
        eventCount: 0,
      },
      clientInvocationId: invocation.clientInvocationId,
      sessionId: invocation.sessionId,
    });
  }

  respondPermission(
    requestId: string,
    response: Parameters<UiBackendClient["respondPermission"]>[1],
  ): Promise<void> {
    this.permissionResponses.push({ requestId, response });
    return Promise.resolve();
  }

  respondInteraction(
    interactionId: string,
    response: Parameters<UiBackendClient["respondInteraction"]>[1],
  ): Promise<void> {
    this.interactionResponses.push({ interactionId, response });
    return Promise.resolve();
  }

  abortRun(_runId: string): Promise<void> {
    return Promise.resolve();
  }
}

async function withServer<T>(
  backend: DaemonHttpServerOptions["backend"],
  callback: (url: string) => Promise<T>,
  options: Partial<
    Omit<DaemonHttpServerOptions, "backend" | "host" | "port">
  > = {},
): Promise<T> {
  const server = createDaemonHttpServer({
    authToken,
    backend,
    host: "127.0.0.1",
    port: 0,
    ...options,
  });
  await server.start();
  try {
    return await callback(server.url);
  } finally {
    await server.stop();
  }
}

const registeredTestClients = new Set<string>();
async function registerTestClient(
  url: string,
  clientId: string,
  headers: Record<string, string> = {},
): Promise<void> {
  const key = `${url}:${clientId}`;
  if (registeredTestClients.has(key)) return;
  const response = await fetch(`${url}/api/rpc`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...authHeaders(),
      ...headers,
    },
    body: JSON.stringify({
      id: "register",
      clientId,
      method: "initializeClient",
      params: [{ resumeSessionId: "session_1" }],
    }),
  });
  if (response.ok) registeredTestClients.add(key);
}

async function postRpc(
  url: string,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<Response> {
  if (typeof body.clientId === "string" && body.method !== "initializeClient")
    await registerTestClient(url, body.clientId, headers);
  if (body.method === "initializeClient" && typeof body.clientId === "string")
    registeredTestClients.add(`${url}:${body.clientId}`);
  return fetch(`${url}/api/rpc`, {
    body: JSON.stringify(body),
    headers: {
      "content-type": "application/json",
      ...authHeaders(),
      ...headers,
    },
    method: "POST",
  });
}

function fetchHealth(
  url: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${url}/api/health`, {
    headers: { ...authHeaders(), ...headers },
  });
}

async function fetchEvents(
  url: string,
  clientId: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  await registerTestClient(url, clientId, headers);
  return fetch(`${url}/api/events?clientId=${clientId}`, {
    headers: { ...authHeaders(), ...headers },
  });
}

function postShutdown(
  url: string,
  headers: Record<string, string> = {},
): Promise<Response> {
  return fetch(`${url}/api/shutdown`, {
    headers: { ...authHeaders(), ...headers },
    method: "POST",
  });
}

async function postRpcChunks(
  url: string,
  chunks: readonly Buffer[],
): Promise<{ readonly statusCode: number; readonly body: string }> {
  const endpoint = new URL(`${url}/api/rpc`);
  return await new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        headers: {
          "content-length": String(
            chunks.reduce((total, chunk) => total + chunk.byteLength, 0),
          ),
          "content-type": "application/json",
          ...authHeaders(),
        },
        hostname: endpoint.hostname,
        method: "POST",
        path: `${endpoint.pathname}${endpoint.search}`,
        port: endpoint.port,
      },
      (response) => {
        const responseChunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => {
          responseChunks.push(chunk);
        });
        response.on("end", () => {
          resolve({
            body: Buffer.concat(responseChunks).toString("utf8"),
            statusCode: response.statusCode ?? 0,
          });
        });
      },
    );
    request.on("error", reject);
    for (const chunk of chunks) {
      request.write(chunk);
    }
    request.end();
  });
}

async function reservePort(): Promise<number> {
  const server = createHttpServer();
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (typeof address !== "object" || address === null) {
    throw new Error("failed to reserve a port");
  }
  const port = address.port;
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
  return port;
}

interface SseFrameReader {
  cancel(): Promise<void>;
  read(): Promise<SseFrame>;
}

interface SseFrame {
  readonly data: unknown;
  readonly event?: string;
  readonly id?: string;
}

function createSseFrameReader(response: Response): SseFrameReader {
  const reader = response.body?.getReader() as
    | ReadableStreamDefaultReader<Uint8Array>
    | undefined;
  if (!reader) {
    throw new Error("missing response body");
  }
  const decoder = new TextDecoder();
  let buffer = "";

  return {
    cancel(): Promise<void> {
      return reader.cancel();
    },
    async read(): Promise<{
      readonly data: unknown;
      readonly event?: string;
      readonly id?: string;
    }> {
      for (;;) {
        const boundary = buffer.indexOf("\n\n");
        if (boundary >= 0) {
          const frame = buffer.slice(0, boundary);
          buffer = buffer.slice(boundary + 2);
          const lines = frame.split("\n");
          const data = lines
            .find((line) => line.startsWith("data: "))
            ?.slice("data: ".length);
          if (!data) {
            throw new Error(`SSE frame missing data: ${frame}`);
          }
          const event = lines
            .find((line) => line.startsWith("event: "))
            ?.slice("event: ".length);
          const id = lines
            .find((line) => line.startsWith("id: "))
            ?.slice("id: ".length);
          return {
            data: JSON.parse(data) as unknown,
            ...(event === undefined ? {} : { event }),
            ...(id === undefined ? {} : { id }),
          };
        }

        const { done, value } = await reader.read();
        if (done) {
          throw new Error("SSE stream ended before an event arrived");
        }
        buffer += decoder.decode(value, { stream: true });
      }
    },
  };
}

function createSseReader(response: Response): () => Promise<unknown> {
  const frameReader = createSseFrameReader(response);
  return async (): Promise<unknown> => {
    const frame = await frameReader.read();
    return frame.data;
  };
}

function readSseFrameWithTimeout(
  reader: SseFrameReader,
  ms = 100,
): Promise<SseFrame> {
  return Promise.race([
    reader.read(),
    new Promise<SseFrame>((_resolve, reject) => {
      setTimeout(() => {
        reject(new Error("Timed out waiting for SSE frame"));
      }, ms);
    }),
  ]);
}

describe("createDaemonHttpServer", () => {
  it("serves health checks", async () => {
    await withServer(new FakeBackend(), async (url) => {
      const response = await fetchHealth(url);

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ ok: true });
    });
  });

  it("includes daemon package version in health checks when configured", async () => {
    await withServer(
      new FakeBackend(),
      async (url) => {
        const response = await fetchHealth(url);

        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
          ok: true,
          packageVersion: "0.1.0",
        });
      },
      { packageVersion: "0.1.0" },
    );
  });

  it("requires daemon auth for rpc and sse when configured", async () => {
    await withServer(
      new FakeBackend(),
      async (url) => {
        const missingRpc = await postRpc(
          url,
          {
            clientId: "client_1",
            id: "rpc_missing_auth",
            method: "getSnapshot",
            params: [],
          },
          { authorization: "" },
        );
        expect(missingRpc.status).toBe(401);

        const missingSse = await fetchEvents(url, "client_a", {
          authorization: "",
        });
        expect(missingSse.status).toBe(401);

        const allowed = await postRpc(
          url,
          {
            clientId: "client_1",
            id: "rpc_allowed",
            method: "getSnapshot",
            params: [],
          },
          { authorization: "Bearer token_1" },
        );
        expect(allowed.status).toBe(200);

        const sse = await fetchEvents(url, "client_a");
        expect(sse.status).toBe(200);
        await sse.body?.cancel();
      },
      { authToken: "token_1" },
    );
  });

  it("requires daemon auth for health checks when configured", async () => {
    await withServer(
      new FakeBackend(),
      async (url) => {
        const rejected = await fetchHealth(url, { authorization: "" });
        expect(rejected.status).toBe(401);

        const allowed = await fetchHealth(url);
        expect(allowed.status).toBe(200);
        expect(await allowed.json()).toEqual({
          ok: true,
          packageVersion: "0.1.0",
        });
      },
      { authToken: "token_1", packageVersion: "0.1.0" },
    );
  });

  it("handles authorized shutdown requests", async () => {
    const onShutdown = vi.fn(() => Promise.resolve());
    await withServer(
      new FakeBackend(),
      async (url) => {
        const rejected = await postShutdown(url, { authorization: "" });
        expect(rejected.status).toBe(401);

        const accepted = await postShutdown(url);
        expect(accepted.status).toBe(200);
        expect(await accepted.json()).toEqual({ ok: true });
        await vi.waitUntil(() => onShutdown.mock.calls.length === 1);
        expect(onShutdown).toHaveBeenCalledTimes(1);
      },
      { authToken: "token_1", onShutdown },
    );
  });

  it("binds idle shutdown to the daemon identity and restores admission when busy", async () => {
    const finishSubmit = deferred();
    const startedSubmit = deferred();
    const backend = new FakeBackend();
    const accept = backend.submitPromptAccepted.bind(backend);
    let active = false;
    vi.spyOn(backend, "submitPromptAccepted").mockImplementation(
      async (...args) => {
        startedSubmit.resolve();
        await finishSubmit.promise;
        active = true;
        return accept(...args);
      },
    );
    const onShutdown = vi.fn();
    await withServer(
      Object.assign(backend, {
        getActivityReasons: () => (active ? ["Active run session_1"] : []),
      }),
      async (url) => {
        const postIdle = (
          pidToken: string,
          authorized = true,
        ): Promise<Response> =>
          fetch(`${url}/api/shutdown/idle`, {
            method: "POST",
            headers: authorized ? authHeaders() : {},
            body: JSON.stringify({ pidToken }),
          });
        expect((await postIdle("current", false)).status).toBe(401);
        expect((await postIdle("old")).status).toBe(409);
        expect(onShutdown).not.toHaveBeenCalled();

        const submit = postRpc(url, {
          clientId: "client_1",
          id: "submit",
          method: "submitPromptAccepted",
          params: ["hello", null],
        });
        try {
          await startedSubmit.promise;
          const shutdown = postIdle("current");
          try {
            await vi.waitFor(async () => {
              expect(
                (
                  await fetch(`${url}/v1/terminals`, {
                    method: "POST",
                    headers: authHeaders(),
                  })
                ).status,
              ).toBe(503);
            });
            const newRpc = await postRpc(url, {
              clientId: "client_1",
              id: "paused",
              method: "submitPromptAccepted",
              params: ["new", null],
            });
            expect(newRpc.status).toBe(503);
            const abort = await postRpc(url, {
              clientId: "client_1",
              id: "abort",
              method: "abortRun",
              params: ["run_1", {}],
            });
            // Aborting reaches the normal session binding validation.
            expect(abort.status).toBe(400);
            expect(await abort.json()).toMatchObject({
              error: { code: "INVALID_SESSION_QUERY" },
            });
            for (const path of [
              "/v1/sessions/session_1/abort",
              "/v1/permissions/permission_1",
              "/v1/interactions/interaction_1/respond",
            ]) {
              const control = await fetch(url + path, {
                method: "POST",
                headers: authHeaders(),
              });
              expect(control.status, path).toBe(400);
              expect(await control.json()).toMatchObject({
                error: { message: "clientId is required" },
              });
            }
            expect((await postIdle("current")).status).toBe(409);
          } finally {
            finishSubmit.resolve();
          }
          expect((await submit).status).toBe(200);
          const refusal = await shutdown;
          expect(refusal.status).toBe(409);
          expect(await refusal.json()).toMatchObject({
            reasons: ["Active run session_1"],
          });
          expect(onShutdown).not.toHaveBeenCalled();

          active = false;
          expect((await postIdle("current")).status).toBe(200);
          await vi.waitFor(() => {
            expect(onShutdown).toHaveBeenCalledOnce();
          });
        } finally {
          finishSubmit.resolve();
          await submit.catch(() => undefined);
        }
      },
      { pidToken: "current", onShutdown },
    );
  });

  it("checks a workspace whose backend is still being created", async () => {
    const root = await mkdtemp(join(tmpdir(), "ohbaby-idle-workspace-"));
    const workspace = await realpath(root);
    const creating = deferred();
    const finishCreating = deferred();
    const onShutdown = vi.fn();
    try {
      await withServer(
        new FakeBackend(),
        async (url) => {
          const snapshot = fetch(`${url}/v1/snapshot`, {
            headers: {
              ...authHeaders(),
              [REQUEST_DIRECTORY_HEADER]: encodeURIComponent(workspace),
              [REQUEST_DIRECTORY_ENCODING_HEADER]:
                REQUEST_DIRECTORY_ENCODING_PERCENT_UTF8,
            },
          });
          try {
            await creating.promise;
            const shutdown = fetch(`${url}/api/shutdown/idle`, {
              method: "POST",
              headers: authHeaders(),
              body: JSON.stringify({ pidToken: "current" }),
            });
            try {
              await vi.waitFor(async () => {
                expect(
                  (
                    await fetch(`${url}/v1/terminals`, {
                      method: "POST",
                      headers: authHeaders(),
                    })
                  ).status,
                ).toBe(503);
              });
              // A read mark starts no work: it gets past the check, to a
              // server that here has no session catalog.
              const seen = await fetch(`${url}/v1/sessions/s/seen`, {
                method: "POST",
                headers: authHeaders(),
              });
              expect(seen.status).toBe(501);
              expect(onShutdown).not.toHaveBeenCalled();
            } finally {
              finishCreating.resolve();
            }
            const response = await shutdown;
            expect(response.status).toBe(409);
            expect(await response.json()).toMatchObject({
              reasons: [`${workspace}: background shell jobs`],
            });
            expect((await snapshot).status).toBe(400);
            expect(onShutdown).not.toHaveBeenCalled();
          } finally {
            finishCreating.resolve();
            await snapshot.catch(() => undefined);
          }
        },
        {
          scopeRoot: process.cwd(),
          createWorkspaceBackend: async () => {
            creating.resolve();
            await finishCreating.promise;
            return Object.assign(new FakeBackend(), {
              getActivityReasons: () => ["background shell jobs"],
            });
          },
          pidToken: "current",
          onShutdown,
        },
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("responds before stopping itself from shutdown hooks", async () => {
    const backend = new FakeBackend();
    const server = createDaemonHttpServer({
      authToken,
      backend,
      host: "127.0.0.1",
      onShutdown: async () => {
        await server.stop();
      },
      port: 0,
    });
    await server.start();
    const controller = new AbortController();
    const timeout = setTimeout(() => {
      controller.abort();
    }, 500);

    try {
      const response = await fetch(`${server.url}/api/shutdown`, {
        headers: authHeaders(),
        method: "POST",
        signal: controller.signal,
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ ok: true });
      await vi.waitUntil(() => backend.handlers.size === 0);
    } finally {
      clearTimeout(timeout);
      await server.stop();
    }
  });

  it("dispatches rpc requests to the backend", async () => {
    const snapshot: UiSnapshot = {
      ...emptySnapshot(),
      sessions: [
        {
          id: "session_1",
          title: "Chat",
          messages: [],
          createdAt: timestamp,
          updatedAt: timestamp,
          executionMode: "auto",
          permissionLevel: "default",
        },
      ],
    };
    await withServer(new FakeBackend(snapshot), async (url) => {
      const response = await postRpc(url, {
        clientId: "client_1",
        id: "rpc_1",
        method: "getSnapshot",
        params: [],
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        id: "rpc_1",
        ok: true,
        result: { ...snapshot, activeSessionId: "session_1" },
      });
    });
  });

  it("preserves explicit RPC submission reasoning and rejects malformed intent", async () => {
    const session = {
      id: "session_1",
      title: "t",
      messages: [],
      createdAt: timestamp,
      updatedAt: timestamp,
      reasoning: { effort: "medium" },
    };
    const backend = new FakeBackend({
      ...emptySnapshot(),
      activeSessionId: session.id,
      sessions: [session],
    });
    let finishPreference!: (value: typeof session) => void;
    const preferenceSave = vi
      .spyOn(backend, "updateSessionReasoning")
      .mockImplementation(
        () =>
          new Promise((resolve) => {
            finishPreference = resolve;
          }),
      );
    const server = createDaemonHttpServer({
      authToken,
      backend,
      host: "127.0.0.1",
      port: 0,
    });
    await server.start();
    try {
      await postRpc(server.url, {
        clientId: "client_1",
        id: "init",
        method: "initializeClient",
        params: [{ startupSessionMode: { type: "fresh" } }],
      });
      const pendingPreference = postRpc(server.url, {
        clientId: "client_1",
        id: "preference",
        method: "updateSessionReasoning",
        params: [{ sessionId: "session_1", reasoning: { effort: "high" } }],
      });
      await vi.waitUntil(() => preferenceSave.mock.calls.length === 1);
      const accepted = await postRpc(server.url, {
        clientId: "client_1",
        id: "send",
        method: "submitPromptAccepted",
        params: [
          "hello",
          {
            sessionId: "session_1",
            reasoning: { enabled: true, effort: "high" },
          },
        ],
      });
      expect(accepted.status).toBe(200);
      expect(backend.submitted[0]?.options?.reasoning).toEqual({
        enabled: true,
        effort: "high",
      });
      expect((await backend.getSnapshot()).sessions[0]?.reasoning).toEqual({
        effort: "medium",
      });
      finishPreference({ ...session, reasoning: { effort: "high" } });
      await pendingPreference;
      for (const reasoning of [
        null,
        { effort: "off" },
        { enabled: "yes" },
        { effort: "high", secret: true },
      ]) {
        const rejected = await postRpc(server.url, {
          clientId: "client_1",
          id: "invalid",
          method: "submitPromptAccepted",
          params: ["bad", { sessionId: "session_1", reasoning }],
        });
        expect(await rejected.json()).toMatchObject({
          error: { code: "INVALID_REASONING" },
        });
      }
      expect(backend.submitted).toHaveLength(1);
    } finally {
      await server.stop();
    }
  });

  it("settles a pending JSON-RPC prompt waiter before server shutdown", async () => {
    const backend = new FakeBackend();
    backend.holdSubmits = true;
    const server = createDaemonHttpServer({
      authToken,
      backend,
      host: "127.0.0.1",
      port: 0,
    });
    await server.start();
    try {
      await postRpc(server.url, {
        clientId: "client_1",
        id: "rpc_initialize",
        method: "initializeClient",
        params: [{ startupSessionMode: { type: "fresh" } }],
      });
      const accepted = await postRpc(server.url, {
        clientId: "client_1",
        id: "rpc_submit",
        method: "submitPromptAccepted",
        params: ["hello", { sessionId: "session_1" }],
      });
      expect(accepted.status).toBe(200);
      const receipt = (await accepted.json()) as {
        result: { promptId: string };
      };
      const waiting = postRpc(server.url, {
        clientId: "client_1",
        id: "rpc_wait",
        method: "waitForPrompt",
        params: [receipt.result.promptId],
      });
      await vi.waitUntil(() => backend.lastWaitSignal !== undefined);

      await Promise.race([
        server.stop(),
        delay(3_000).then(() => {
          throw new Error("server shutdown timed out");
        }),
      ]);
      await expect(
        waiting.catch((error: unknown) => error),
      ).resolves.toBeDefined();
      expect(backend.waitAbortObserved).toBe(true);
      expect(backend.submitted).toHaveLength(1);
    } finally {
      await server.stop();
    }
  });

  it("returns a structured failure for invalid rpc requests", async () => {
    await withServer(new FakeBackend(), async (url) => {
      const response = await postRpc(url, {
        clientId: "client_1",
        id: "rpc_bad",
        method: "missing",
        params: [],
      });

      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        id: "rpc_bad",
        ok: false,
        error: { message: "Unsupported daemon rpc method: missing" },
      });
    });
  });

  it("rejects oversized rpc request bodies with payload-too-large", async () => {
    await withServer(new FakeBackend(), async (url) => {
      const body = "x".repeat(1024 * 1024 + 1);
      const response = await fetch(`${url}/api/rpc`, {
        body,
        headers: {
          ...authHeaders(),
          "content-length": String(Buffer.byteLength(body, "utf8")),
          "content-type": "application/json",
        },
        method: "POST",
      });

      expect(response.status).toBe(413);
      expect(await response.json()).toMatchObject({
        ok: false,
        error: { message: "Request body is too large" },
      });
    });
  });

  it("broadcasts backend events to SSE clients", async () => {
    const backend = new FakeBackend();
    await withServer(backend, async (url) => {
      const first = await fetchEvents(url, "client_a");
      const second = await fetchEvents(url, "client_b");
      const readFirst = createSseReader(first);
      const readSecond = createSseReader(second);

      await readFirst();
      await readSecond();
      backend.emit(sessionUpdated());

      expect(await readFirst()).toEqual({
        event: sessionUpdated(),
        type: "ui.event",
      });
      expect(await readSecond()).toEqual({
        event: sessionUpdated(),
        type: "ui.event",
      });
    });
  });

  it("replays missed SSE events after Last-Event-ID", async () => {
    const backend = new FakeBackend();
    await withServer(backend, async (url) => {
      const first = await fetchEvents(url, "client_a");
      const readFirst = createSseFrameReader(first);

      await expect(readFirst.read()).resolves.toMatchObject({
        data: { clientId: "client_a", type: "hello" },
      });
      backend.emit(sessionUpdated());
      await expect(readFirst.read()).resolves.toEqual({
        data: {
          event: sessionUpdated(),
          type: "ui.event",
        },
        event: "ui.event",
        id: "1",
      });
      await readFirst.cancel();

      backend.emit(sessionUpdated());
      const resumed = await fetchEvents(url, "client_a", {
        "last-event-id": "1",
      });
      const readResumed = createSseFrameReader(resumed);

      await expect(readResumed.read()).resolves.toMatchObject({
        data: { clientId: "client_a", type: "hello" },
      });
      await expect(readResumed.read()).resolves.toEqual({
        data: {
          event: sessionUpdated(),
          type: "ui.event",
        },
        event: "ui.event",
        id: "2",
      });
      await readResumed.cancel();
    });
  });

  it("signals resync when Last-Event-ID is ahead of the latest event", async () => {
    const backend = new FakeBackend();
    await withServer(backend, async (url) => {
      const response = await fetchEvents(url, "client_a", {
        "last-event-id": "99",
      });
      const reader = createSseFrameReader(response);

      await expect(reader.read()).resolves.toMatchObject({
        data: { clientId: "client_a", type: "hello" },
      });
      await expect(readSseFrameWithTimeout(reader)).resolves.toEqual({
        data: {
          maxSeqNum: 0,
          minSeqNum: 0,
          type: "resync-required",
        },
        event: "resync-required",
      });
      await reader.cancel();
    });
  });

  it("replays owner-routed command events after reconnect", async () => {
    const backend = new FakeBackend();
    backend.commandEvents = [commandResultDelivered()];
    await withServer(backend, async (url) => {
      const stream = await fetchEvents(url, "client_a");
      const reader = createSseFrameReader(stream);
      await reader.read();

      const invoked = await postRpc(url, {
        clientId: "client_a",
        id: "rpc_command",
        method: "executeCommand",
        params: [
          {
            argv: [],
            clientInvocationId: "invoke_1",
            commandId: "status",
            path: ["status"],
            raw: "/status",
            rawArgs: "",
            surface: "tui",
          },
        ],
      });
      expect(invoked.status).toBe(200);
      await reader.cancel();
      const resumed = await fetchEvents(url, "client_a", {
        "last-event-id": "0",
      });
      const resumedReader = createSseFrameReader(resumed);

      await expect(resumedReader.read()).resolves.toMatchObject({
        data: { clientId: "client_a", type: "hello" },
      });
      await expect(resumedReader.read()).resolves.toEqual({
        data: {
          event: commandResultDelivered(),
          type: "ui.event",
        },
        event: "ui.event",
        id: "1",
      });
      await resumedReader.cancel();
    });
  });

  it("replays runtime events and recovers permissions independently after reconnect", async () => {
    const backend = new FakeBackend({
      ...emptySnapshot(),
      sessions: [sessionWithMessages("session_1", [])],
    });
    backend.emitOnSubmit = false;
    backend.holdSubmits = true;
    let submitted: Promise<Response> | undefined;
    await withServer(backend, async (url) => {
      try {
        await postRpc(url, {
          clientId: "client_a",
          id: "rpc_init",
          method: "initializeClient",
          params: [{ resumeSessionId: "session_1" }],
        });
        const stream = await fetchEvents(url, "client_a");
        const reader = createSseFrameReader(stream);
        await reader.read();

        submitted = postRpc(url, {
          clientId: "client_a",
          id: "rpc_prompt",
          method: "submitPromptAccepted",
          params: ["hello", { sessionId: "session_1" }],
        });
        await vi.waitUntil(() => backend.submitted.length === 1);
        await reader.cancel();

        backend.emit(runUpdated("run_1", "session_1"));
        backend.emit(runtimeRunning("run_1"));
        backend.emit(permissionRequested("run_1"));

        const resumed = await fetchEvents(url, "client_a", {
          "last-event-id": "0",
        });
        const resumedReader = createSseFrameReader(resumed);

        await expect(resumedReader.read()).resolves.toMatchObject({
          data: { clientId: "client_a", type: "hello" },
        });
        await expect(resumedReader.read()).resolves.toEqual({
          data: {
            event: runUpdated("run_1", "session_1"),
            type: "ui.event",
          },
          event: "ui.event",
          id: "1",
        });
        await expect(resumedReader.read()).resolves.toEqual({
          data: {
            event: runtimeRunning("run_1"),
            type: "ui.event",
          },
          event: "ui.event",
          id: "2",
        });
        await expect(readSseFrameWithTimeout(resumedReader)).rejects.toThrow(
          "Timed out",
        );
        await resumedReader.cancel();
        const switched = await postRpc(url, {
          id: "select-side",
          clientId: "client_a",
          method: "selectSession",
          params: ["session_2"],
        });
        expect(switched.status).toBe(200);
        const rebound = createSseFrameReader(
          await fetchEvents(url, "client_a", { "last-event-id": "0" }),
        );
        try {
          await expect(rebound.read()).resolves.toMatchObject({
            data: { type: "hello", rootSessionId: "session_2" },
          });
          await expect(readSseFrameWithTimeout(rebound)).rejects.toThrow(
            "Timed out",
          );
        } finally {
          await rebound.cancel();
        }
      } finally {
        backend.resolveHeldSubmits();
        await submitted?.catch(() => undefined);
      }
    });
    await expect(submitted).resolves.toMatchObject({ status: 200 });
  });

  it("allows a same-root page to respond after another page disconnects", async () => {
    const backend = new FakeBackend();
    await withServer(
      backend,
      async (url) => {
        const stream = await fetchEvents(url, "client_a");
        const reader = createSseFrameReader(stream);
        await reader.read();

        const submit = await postRpc(url, {
          clientId: "client_a",
          id: "rpc_prompt",
          method: "submitPromptAccepted",
          params: ["hello", { sessionId: "session_1" }],
        });
        expect(submit.status).toBe(200);
        await reader.cancel();
        await delay(30);

        const response = await postRpc(url, {
          clientId: "client_b",
          id: "rpc_allow",
          method: "respondPermission",
          params: [
            "permission_run_1",
            { choiceId: "allow" },
            {
              permissionEpoch: "test-epoch",
              rootSessionId: "session_1",
              bindingGeneration: 1,
            },
          ],
        });

        expect(response.status).toBe(200);
      },
      { clientDisconnectRetentionMs: 10 },
    );
  });

  it("preserves interaction ownership across a reconnect within retention", async () => {
    const backend = new FakeBackend();
    backend.commandEvents = [commandStarted(), interactionRequested()];
    await withServer(
      backend,
      async (url) => {
        const stream = await fetchEvents(url, "client_a");
        const reader = createSseFrameReader(stream);
        await reader.read();

        const invoked = await postRpc(url, {
          clientId: "client_a",
          id: "rpc_command",
          method: "executeCommand",
          params: [
            {
              argv: [],
              clientInvocationId: "invoke_1",
              commandId: "status",
              path: ["status"],
              raw: "/status",
              rawArgs: "",
              surface: "web",
            },
          ],
        });
        expect(invoked.status).toBe(200);

        await reader.cancel();
        const resumed = await fetchEvents(url, "client_a");
        const resumedReader = createSseFrameReader(resumed);
        await expect(resumedReader.read()).resolves.toMatchObject({
          data: { clientId: "client_a", type: "hello" },
        });

        const response = await postRpc(url, {
          clientId: "client_a",
          id: "rpc_interaction",
          method: "respondInteraction",
          params: ["interaction_1", { kind: "accepted", value: true }],
        });

        expect(response.status).toBe(200);
        expect(backend.interactionResponses).toEqual([
          {
            interactionId: "interaction_1",
            response: { kind: "accepted", value: true },
          },
        ]);
        await resumedReader.cancel();
      },
      { clientDisconnectRetentionMs: 100 },
    );
  });

  it("cancels an owned interaction after client routing retention expires", async () => {
    const backend = new FakeBackend();
    backend.commandEvents = [commandStarted(), interactionRequested()];
    await withServer(
      backend,
      async (url) => {
        const stream = await fetchEvents(url, "client_a");
        const reader = createSseFrameReader(stream);
        await reader.read();

        const invoked = await postRpc(url, {
          clientId: "client_a",
          id: "rpc_command",
          method: "executeCommand",
          params: [
            {
              argv: [],
              clientInvocationId: "invoke_1",
              commandId: "status",
              path: ["status"],
              raw: "/status",
              rawArgs: "",
              surface: "web",
            },
          ],
        });
        expect(invoked.status).toBe(200);

        await reader.cancel();
        await delay(30);

        expect(backend.interactionResponses).toEqual([
          {
            interactionId: "interaction_1",
            response: {
              kind: "cancelled",
              reason: "client-disconnected",
            },
          },
        ]);
      },
      { clientDisconnectRetentionMs: 10 },
    );
  });

  it("settles a real command interaction after client routing retention expires", async () => {
    const backend = createInProcessUiBackendClient({
      initialSnapshot: {
        ...emptySnapshot(),
        activeSessionId: "session_1",
        sessions: [
          sessionWithMessages("session_1", []),
          sessionWithMessages("session_2", []),
        ],
      },
    });
    const events: UiEvent[] = [];
    const unsubscribe = backend.subscribeEvents((event) => {
      events.push(event);
    });
    try {
      await withServer(
        backend,
        async (url) => {
          const stream = await fetchEvents(url, "client_a");
          const reader = createSseFrameReader(stream);
          await reader.read();

          const invoked = postRpc(url, {
            clientId: "client_a",
            id: "rpc_command",
            method: "executeCommand",
            params: [
              {
                argv: [],
                clientInvocationId: "invoke_real_interaction",
                commandId: "sessions",
                path: ["sessions"],
                raw: "/sessions",
                rawArgs: "",
                sessionId: "session_1",
                surface: "tui",
              },
            ],
          });
          await vi.waitUntil(
            () =>
              events.some((event) => event.type === "interaction.requested"),
            { timeout: 1_000 },
          );

          await reader.cancel();

          await expect(invoked).resolves.toMatchObject({ status: 200 });
          await vi.waitUntil(
            () =>
              events.some(
                (event) =>
                  event.type === "interaction.resolved" &&
                  event.status === "cancelled",
              ),
            { timeout: 1_000 },
          );
        },
        { clientDisconnectRetentionMs: 10 },
      );
    } finally {
      unsubscribe();
      await backend.dispose();
    }
  });

  it("does not expire interaction ownership when an older overlapping connection disconnects", async () => {
    const backend = new FakeBackend();
    backend.commandEvents = [commandStarted(), interactionRequested()];
    await withServer(
      backend,
      async (url) => {
        const first = await fetchEvents(url, "client_a");
        const firstReader = createSseFrameReader(first);
        await firstReader.read();

        const invoked = await postRpc(url, {
          clientId: "client_a",
          id: "rpc_command",
          method: "executeCommand",
          params: [
            {
              argv: [],
              clientInvocationId: "invoke_1",
              commandId: "status",
              path: ["status"],
              raw: "/status",
              rawArgs: "",
              surface: "web",
            },
          ],
        });
        expect(invoked.status).toBe(200);

        const second = await fetchEvents(url, "client_a");
        const secondReader = createSseFrameReader(second);
        await expect(secondReader.read()).resolves.toMatchObject({
          data: { clientId: "client_a", type: "hello" },
        });
        await firstReader.cancel();
        await delay(30);

        const response = await postRpc(url, {
          clientId: "client_a",
          id: "rpc_interaction",
          method: "respondInteraction",
          params: ["interaction_1", { kind: "accepted", value: true }],
        });

        expect(response.status).toBe(200);
        expect(backend.interactionResponses).toEqual([
          {
            interactionId: "interaction_1",
            response: { kind: "accepted", value: true },
          },
        ]);
        await secondReader.cancel();
      },
      { clientDisconnectRetentionMs: 10 },
    );
  });

  it("signals resync when a client reconnects after routing retention expires", async () => {
    const visibleMessage = textMessage("message_visible", "visible transcript");
    const hiddenMessage = textMessage("message_hidden", "hidden transcript");
    const backend = new FakeBackend({
      ...emptySnapshot(),
      activeSessionId: "session_1",
      sessions: [
        sessionWithMessages("session_1", [hiddenMessage]),
        sessionWithMessages("session_2", [visibleMessage]),
      ],
    });
    await withServer(
      backend,
      async (url) => {
        await postRpc(url, {
          clientId: "client_a",
          id: "rpc_init_a",
          method: "initializeClient",
          params: [{ resumeSessionId: "session_2" }],
        });
        const stream = await fetchEvents(url, "client_a");
        const reader = createSseFrameReader(stream);
        await reader.read();
        await reader.cancel();
        await delay(30);

        backend.emit(sessionUpdated());
        const resumed = await fetchEvents(url, "client_a", {
          "last-event-id": "0",
        });
        const resumedReader = createSseFrameReader(resumed);

        await expect(resumedReader.read()).resolves.toMatchObject({
          data: { clientId: "client_a", type: "hello" },
        });
        await expect(resumedReader.read()).resolves.toEqual({
          data: {
            maxSeqNum: 1,
            minSeqNum: 1,
            type: "resync-required",
          },
          event: "resync-required",
        });

        const snapshot = await postRpc(url, {
          clientId: "client_a",
          id: "rpc_snapshot",
          method: "getSnapshot",
          params: [],
        });
        await expect(snapshot.json()).resolves.toMatchObject({
          id: "rpc_snapshot",
          ok: true,
          result: {
            activeSessionId: "session_2",
            sessions: [
              { id: "session_1", messages: [] },
              { id: "session_2", messages: [visibleMessage] },
            ],
          },
        });
        await resumedReader.cancel();
      },
      { clientDisconnectRetentionMs: 10 },
    );
  });

  it("signals resync when Last-Event-ID is outside the replay window", async () => {
    const backend = new FakeBackend();
    await withServer(
      backend,
      async (url) => {
        backend.emit(sessionUpdated());
        backend.emit(runUpdated("run_1"));

        const response = await fetchEvents(url, "client_a", {
          "last-event-id": "0",
        });
        const reader = createSseFrameReader(response);

        await expect(reader.read()).resolves.toMatchObject({
          data: { clientId: "client_a", type: "hello" },
        });
        await expect(reader.read()).resolves.toEqual({
          data: {
            maxSeqNum: 2,
            minSeqNum: 2,
            type: "resync-required",
          },
          event: "resync-required",
        });
        await reader.cancel();
      },
      { eventBufferCapacity: 1 },
    );
  });

  it("signals resync when Last-Event-ID is malformed", async () => {
    const backend = new FakeBackend();
    await withServer(backend, async (url) => {
      backend.emit(sessionUpdated());

      const response = await fetchEvents(url, "client_a", {
        "last-event-id": "not-a-number",
      });
      const reader = createSseFrameReader(response);

      await expect(reader.read()).resolves.toMatchObject({
        data: { clientId: "client_a", type: "hello" },
      });
      await expect(readSseFrameWithTimeout(reader)).resolves.toEqual({
        data: {
          maxSeqNum: 1,
          minSeqNum: 1,
          type: "resync-required",
        },
        event: "resync-required",
      });
      await reader.cancel();
    });
  });

  it("marks observers read-only before forwarding the same root's progress", async () => {
    const backend = new FakeBackend();
    await withServer(backend, async (url) => {
      const owner = await fetchEvents(url, "client_a");
      const observer = await fetchEvents(url, "client_b");
      const readOwner = createSseReader(owner);
      const readObserver = createSseReader(observer);
      await readOwner();
      await readObserver();

      const response = await postRpc(url, {
        clientId: "client_a",
        id: "rpc_prompt",
        method: "submitPromptAccepted",
        params: ["hello"],
      });
      expect(response.status).toBe(200);

      expect(await readOwner()).toMatchObject({
        event: runUpdated("run_1"),
        type: "ui.event",
      });
      expect(await readObserver()).toMatchObject({
        type: "ui.event",
        event: {
          type: "session.occupancy.updated",
          sessionId: "session_1",
          occupied: true,
        },
      });
      expect(await readObserver()).toEqual({
        event: runUpdated("run_1"),
        type: "ui.event",
      });
      expect(await readOwner()).toMatchObject({
        event: permissionRequested("run_1"),
        type: "ui.event",
      });
      expect(await readObserver()).toMatchObject({
        event: permissionRequested("run_1"),
        type: "ui.event",
      });
    });
  });

  it("routes overlapping prompt permissions by submitted session", async () => {
    const backend = new FakeBackend();
    backend.emitOnSubmit = false;
    backend.holdSubmits = true;
    await withServer(backend, async (url) => {
      await postRpc(url, {
        clientId: "client_a",
        id: "init_a",
        method: "initializeClient",
        params: [{ resumeSessionId: "session_a" }],
      });
      await postRpc(url, {
        clientId: "client_b",
        id: "init_b",
        method: "initializeClient",
        params: [{ resumeSessionId: "session_b" }],
      });
      const owner = await fetchEvents(url, "client_a");
      const observer = await fetchEvents(url, "client_b");
      const readOwner = createSseReader(owner);
      const readObserver = createSseReader(observer);
      await readOwner();
      await readObserver();

      const first = postRpc(url, {
        clientId: "client_a",
        id: "rpc_first",
        method: "submitPromptAccepted",
        params: ["first", { sessionId: "session_a" }],
      });
      const second = postRpc(url, {
        clientId: "client_b",
        id: "rpc_second",
        method: "submitPromptAccepted",
        params: ["second", { sessionId: "session_b" }],
      });
      await vi.waitUntil(() => backend.submitted.length === 2);

      backend.emit(runUpdated("run_a", "session_a"));
      backend.emit(permissionRequested("run_a", "session_a"));

      expect(await readOwner()).toMatchObject({
        event: runUpdated("run_a", "session_a"),
        type: "ui.event",
      });
      expect(await readOwner()).toMatchObject({
        event: permissionRequested("run_a", "session_a"),
        type: "ui.event",
      });
      await expect(
        Promise.race([
          readObserver().then(() => "event" as const),
          new Promise<"timeout">((resolve) => {
            setTimeout(() => {
              resolve("timeout");
            }, 25);
          }),
        ]),
      ).resolves.toBe("timeout");

      backend.resolveHeldSubmits();
      await Promise.all([first, second]);
    });
  });

  it("rejects a second client's prompt before it can enter the owner's queue", async () => {
    const backend = new FakeBackend();
    backend.holdSubmits = true;
    await withServer(backend, async (url) => {
      const first = postRpc(url, {
        clientId: "client_a",
        id: "rpc_first",
        method: "submitPromptAccepted",
        params: ["first", { sessionId: "session_1" }],
      });
      // Establish admission order, not HTTP/client-registration arrival order.
      // The first prompt is still running when the second client tries to submit.
      await vi.waitUntil(() => backend.submitted.length === 1);
      const second = postRpc(url, {
        clientId: "client_b",
        id: "rpc_second",
        method: "submitPromptAccepted",
        params: ["second", { sessionId: "session_1" }],
      });

      const rejected = await second;
      expect(rejected.status).toBe(409);
      await expect(rejected.json()).resolves.toMatchObject({
        error: { code: "SESSION_OCCUPIED" },
      });
      expect(backend.submitted).toEqual([
        { options: { sessionId: "session_1" }, text: "first" },
      ]);

      backend.resolveHeldSubmits();
      expect((await first).status).toBe(200);
    });
  });

  it("keeps startup resume intent local to the requesting client", async () => {
    const snapshot = {
      ...emptySnapshot(),
      sessions: [
        {
          createdAt: timestamp,
          id: "session_1",
          messages: [],
          title: "Session 1",
          updatedAt: "2026-06-12T00:00:00.000Z",
        },
        {
          createdAt: timestamp,
          id: "session_2",
          messages: [],
          title: "Session 2",
          updatedAt: "2026-06-12T00:01:00.000Z",
        },
      ],
    } satisfies UiSnapshot;
    const backend = new FakeBackend(snapshot);

    await withServer(backend, async (url) => {
      const initialized = await postRpc(url, {
        clientId: "client_a",
        id: "rpc_init",
        method: "initializeClient",
        params: [{ resumeSessionId: "session_2" }],
      });
      expect(initialized.status).toBe(200);

      const owner = await postRpc(url, {
        clientId: "client_a",
        id: "rpc_owner_snapshot",
        method: "getSnapshot",
        params: [],
      });
      await expect(owner.json()).resolves.toMatchObject({
        id: "rpc_owner_snapshot",
        ok: true,
        result: { activeSessionId: "session_2" },
      });

      const observer = await postRpc(url, {
        clientId: "client_b",
        id: "rpc_observer_snapshot",
        method: "getSnapshot",
        params: [],
      });
      await expect(observer.json()).resolves.toMatchObject({
        id: "rpc_observer_snapshot",
        ok: true,
        result: { activeSessionId: "session_1" },
      });

      const submitted = await postRpc(url, {
        clientId: "client_a",
        id: "rpc_prompt",
        method: "submitPromptAccepted",
        params: ["hello"],
      });
      expect(submitted.status).toBe(200);
      expect(backend.submitted).toEqual([
        { options: { sessionId: "session_2" }, text: "hello" },
      ]);
    });
  });

  it("scrubs non-active transcript data from initialized client snapshots", async () => {
    const backend = new FakeBackend({
      ...emptySnapshot(),
      activeSessionId: "session_1",
      contextWindowUsages: [
        {
          contextWindowRatio: 0.1,
          contextWindowTokens: 100,
          currentTokens: 10,
          estimatedAt: timestamp,
          modelId: "model",
          sessionId: "session_1",
        },
      ],
      runs: [
        {
          id: "run_1",
          sessionId: "session_1",
          startedAt: timestamp,
          status: { kind: "running", runId: "run_1" },
          updatedAt: timestamp,
        },
      ],
      sessions: [
        sessionWithMessages("session_1", [
          textMessage("message_secret", "secret transcript"),
        ]),
      ],
      status: { kind: "running", runId: "run_1" },
    });

    await withServer(backend, async (url) => {
      await postRpc(url, {
        clientId: "client_b",
        id: "rpc_init_b",
        method: "initializeClient",
        params: [{ startupSessionMode: { type: "fresh" } }],
      });

      const snapshot = await postRpc(url, {
        clientId: "client_b",
        id: "rpc_snapshot",
        method: "getSnapshot",
        params: [],
      });
      const body = (await snapshot.json()) as { readonly result: UiSnapshot };
      expect(body.result.activeSessionId).toBeNull();
      expect(body.result.sessions).toHaveLength(1);
      expect(body.result.sessions[0]?.messages).toEqual([]);
      expect(body.result.runs).toEqual([]);
      expect(body.result.contextWindowUsages).toEqual([]);
      expect(body.result.status).toEqual({ kind: "idle" });
    });
  });

  it("suppresses legacy snapshot replacement events for every client view", async () => {
    const backend = new FakeBackend({
      ...emptySnapshot(),
      sessions: [
        {
          createdAt: timestamp,
          id: "session_1",
          messages: [],
          title: "Session 1",
          updatedAt: timestamp,
        },
      ],
    });

    await withServer(backend, async (url) => {
      await postRpc(url, {
        clientId: "client_a",
        id: "rpc_init_a",
        method: "initializeClient",
        params: [{ resumeSessionId: "session_1" }],
      });
      await postRpc(url, {
        clientId: "client_b",
        id: "rpc_init_b",
        method: "initializeClient",
        params: [{}],
      });
      const active = await fetchEvents(url, "client_a");
      const fresh = await fetchEvents(url, "client_b");
      const readActive = createSseReader(active);
      const readFresh = createSseReader(fresh);
      await readActive();
      await readFresh();

      backend.emit(snapshotReplaced("session_1"));

      backend.emit({ type: "session.index.invalidated" });
      await expect(readActive()).resolves.toMatchObject({
        type: "ui.event",
        event: {
          type: "session.index.invalidated",
          selectedSessionId: "session_1",
        },
      });
      await expect(readFresh()).resolves.toMatchObject({
        type: "ui.event",
        event: { type: "session.index.invalidated", selectedSessionId: null },
      });
    });
  });

  it("returns selected session transcript after selection updates the client view", async () => {
    const targetMessage = textMessage("message_target", "target transcript");
    const backend = new FakeBackend({
      ...emptySnapshot(),
      activeSessionId: "session_1",
      sessions: [
        sessionWithMessages("session_1", [
          textMessage("message_current", "current transcript"),
        ]),
        sessionWithMessages("session_2", [targetMessage]),
      ],
    });

    const selected: UiEvent = {
      action: {
        data: { choiceId: "session_2" },
        kind: "session.selected",
      },
      clientInvocationId: "invoke_sessions",
      commandRunId: "command_sessions",
      timestamp: Date.parse(timestamp),
      type: "command.result.delivered",
    };
    backend.commandEvents = [selected];
    await withServer(backend, async (url) => {
      await postRpc(url, {
        clientId: "client_a",
        id: "rpc_init_a",
        method: "initializeClient",
        params: [{ resumeSessionId: "session_1" }],
      });
      const events = await fetchEvents(url, "client_a");
      const readEvent = createSseReader(events);
      await readEvent();

      const before = await postRpc(url, {
        clientId: "client_a",
        id: "rpc_before",
        method: "getSnapshot",
        params: [],
      });
      const beforeBody = (await before.json()) as {
        readonly result: UiSnapshot;
      };
      expect(beforeBody.result.activeSessionId).toBe("session_1");
      expect(
        beforeBody.result.sessions.find((session) => session.id === "session_2")
          ?.messages,
      ).toEqual([]);

      await postRpc(url, {
        clientId: "client_a",
        id: "rpc_command",
        method: "executeCommand",
        params: [
          {
            argv: [],
            clientInvocationId: "invoke_sessions",
            commandId: "sessions",
            path: ["sessions"],
            raw: "/sessions",
            rawArgs: "",
            surface: "tui",
          },
        ],
      });
      await expect(readEvent()).resolves.toEqual({
        event: selected,
        type: "ui.event",
      });
      await expect(readEvent()).resolves.toMatchObject({
        type: "hello",
        rootSessionId: "session_2",
      });

      const after = await postRpc(url, {
        clientId: "client_a",
        id: "rpc_after",
        method: "getSnapshot",
        params: [],
      });
      const afterBody = (await after.json()) as { readonly result: UiSnapshot };
      expect(afterBody.result.activeSessionId).toBe("session_2");
      expect(
        afterBody.result.sessions.find((session) => session.id === "session_2")
          ?.messages,
      ).toEqual([targetMessage]);
      expect(
        afterBody.result.sessions.find((session) => session.id === "session_1")
          ?.messages,
      ).toEqual([]);
    });
  });

  it("keeps other client views unchanged when one client selects a session", async () => {
    const currentMessage = textMessage("message_current", "current transcript");
    const targetMessage = textMessage("message_target", "target transcript");
    const backend = new FakeBackend({
      ...emptySnapshot(),
      activeSessionId: "session_1",
      sessions: [
        sessionWithMessages("session_1", [currentMessage]),
        sessionWithMessages("session_2", [targetMessage]),
      ],
    });

    backend.commandEvents = [
      {
        action: {
          data: { choiceId: "session_2" },
          kind: "session.selected",
        },
        clientInvocationId: "invoke_sessions",
        commandRunId: "command_sessions",
        timestamp: Date.parse(timestamp),
        type: "command.result.delivered",
      },
    ];
    await withServer(backend, async (url) => {
      await postRpc(url, {
        clientId: "client_a",
        id: "rpc_init_a",
        method: "initializeClient",
        params: [{ resumeSessionId: "session_1" }],
      });
      await postRpc(url, {
        clientId: "client_b",
        id: "rpc_init_b",
        method: "initializeClient",
        params: [{ resumeSessionId: "session_1" }],
      });

      await postRpc(url, {
        clientId: "client_a",
        id: "rpc_command",
        method: "executeCommand",
        params: [
          {
            argv: [],
            clientInvocationId: "invoke_sessions",
            commandId: "sessions",
            path: ["sessions"],
            raw: "/sessions",
            rawArgs: "",
            surface: "tui",
          },
        ],
      });

      const owner = await postRpc(url, {
        clientId: "client_a",
        id: "rpc_owner",
        method: "getSnapshot",
        params: [],
      });
      const ownerBody = (await owner.json()) as { readonly result: UiSnapshot };
      expect(ownerBody.result.activeSessionId).toBe("session_2");
      expect(
        ownerBody.result.sessions.find((session) => session.id === "session_2")
          ?.messages,
      ).toEqual([targetMessage]);
      expect(
        ownerBody.result.sessions.find((session) => session.id === "session_1")
          ?.messages,
      ).toEqual([]);

      const observer = await postRpc(url, {
        clientId: "client_b",
        id: "rpc_observer",
        method: "getSnapshot",
        params: [],
      });
      const observerBody = (await observer.json()) as {
        readonly result: UiSnapshot;
      };
      expect(observerBody.result.activeSessionId).toBe("session_1");
      expect(
        observerBody.result.sessions.find(
          (session) => session.id === "session_1",
        )?.messages,
      ).toEqual([currentMessage]);
      expect(
        observerBody.result.sessions.find(
          (session) => session.id === "session_2",
        )?.messages,
      ).toEqual([]);
    });
  });

  it("filters session updates outside each client view", async () => {
    const backend = new FakeBackend({
      ...emptySnapshot(),
      sessions: [
        sessionWithMessages("session_1", [
          textMessage("message_secret", "secret transcript"),
        ]),
      ],
    });

    await withServer(backend, async (url) => {
      await postRpc(url, {
        clientId: "client_a",
        id: "rpc_init_a",
        method: "initializeClient",
        params: [{ resumeSessionId: "session_1" }],
      });
      await postRpc(url, {
        clientId: "client_b",
        id: "rpc_init_b",
        method: "initializeClient",
        params: [{ startupSessionMode: { type: "fresh" } }],
      });
      const active = await fetchEvents(url, "client_a");
      const fresh = await fetchEvents(url, "client_b");
      const readActive = createSseReader(active);
      const readFresh = createSseReader(fresh);
      await readActive();
      await readFresh();

      const update: UiEvent = {
        session: sessionWithMessages("session_1", [
          textMessage("message_secret", "secret transcript"),
        ]),
        type: "session.updated",
      };
      backend.emit(update);

      await expect(readActive()).resolves.toEqual({
        event: update,
        type: "ui.event",
      });
      await expect(
        Promise.race([
          readFresh().then(() => "event" as const),
          new Promise<"timeout">((resolve) => {
            setTimeout(() => {
              resolve("timeout");
            }, 25);
          }),
        ]),
      ).resolves.toBe("timeout");
    });
  });

  it("does not deliver transcript events to fresh client views", async () => {
    const backend = new FakeBackend({
      ...emptySnapshot(),
      sessions: [
        {
          createdAt: timestamp,
          id: "session_1",
          messages: [],
          title: "Session 1",
          updatedAt: timestamp,
        },
      ],
    });

    await withServer(backend, async (url) => {
      await postRpc(url, {
        clientId: "client_a",
        id: "rpc_init_a",
        method: "initializeClient",
        params: [{ resumeSessionId: "session_1" }],
      });
      await postRpc(url, {
        clientId: "client_b",
        id: "rpc_init_b",
        method: "initializeClient",
        params: [{}],
      });
      const active = await fetchEvents(url, "client_a");
      const fresh = await fetchEvents(url, "client_b");
      const readActive = createSseReader(active);
      const readFresh = createSseReader(fresh);
      await readActive();
      await readFresh();

      backend.emit(messageAppended("session_1"));

      await expect(readActive()).resolves.toEqual({
        event: messageAppended("session_1"),
        type: "ui.event",
      });
      await expect(
        Promise.race([
          readFresh().then(() => "event" as const),
          new Promise<"timeout">((resolve) => {
            setTimeout(() => {
              resolve("timeout");
            }, 25);
          }),
        ]),
      ).resolves.toBe("timeout");
    });
  });

  it("uses an explicit generated session for fresh prompt submits", async () => {
    const backend = new FakeBackend();
    backend.emitOnSubmit = false;
    backend.holdSubmits = true;

    await withServer(
      backend,
      async (url) => {
        await postRpc(url, {
          clientId: "client_a",
          id: "rpc_init_a",
          method: "initializeClient",
          params: [{ startupSessionMode: { type: "fresh" } }],
        });

        const submitted = postRpc(url, {
          clientId: "client_a",
          id: "rpc_prompt",
          method: "submitPromptAccepted",
          params: ["hello"],
        });
        try {
          await vi.waitUntil(() => backend.submitted.length === 1);
          expect(backend.submitted).toEqual([
            {
              options: { sessionId: "session_generated" },
              text: "hello",
            },
          ]);

          backend.emit({
            session: sessionWithMessages("session_other", []),
            type: "session.updated",
          });
          const snapshot = await postRpc(url, {
            clientId: "client_a",
            id: "rpc_snapshot",
            method: "getSnapshot",
            params: [],
          });
          await expect(snapshot.json()).resolves.toMatchObject({
            ok: true,
            result: { activeSessionId: "session_generated" },
          });
        } finally {
          backend.resolveNextSubmit();
        }
        await expect(submitted).resolves.toMatchObject({ status: 200 });
      },
      { createSessionId: () => "session_generated" },
    );
  });

  it("routes runtime updates only to clients that own the run session", async () => {
    const backend = new FakeBackend({
      ...emptySnapshot(),
      sessions: [sessionWithMessages("session_1", [])],
    });

    await withServer(backend, async (url) => {
      await postRpc(url, {
        clientId: "client_a",
        id: "rpc_init_a",
        method: "initializeClient",
        params: [{ resumeSessionId: "session_1" }],
      });
      await postRpc(url, {
        clientId: "client_b",
        id: "rpc_init_b",
        method: "initializeClient",
        params: [{ startupSessionMode: { type: "fresh" } }],
      });
      const active = await fetchEvents(url, "client_a");
      const fresh = await fetchEvents(url, "client_b");
      const readActive = createSseReader(active);
      const readFresh = createSseReader(fresh);
      await readActive();
      await readFresh();

      const run = runUpdated("run_1", "session_1");
      backend.emit(run);
      await expect(readActive()).resolves.toEqual({
        event: run,
        type: "ui.event",
      });

      const runtime = runtimeRunning("run_1");
      backend.emit(runtime);
      await expect(readActive()).resolves.toEqual({
        event: runtime,
        type: "ui.event",
      });
      await expect(
        Promise.race([
          readFresh().then(() => "event" as const),
          new Promise<"timeout">((resolve) => {
            setTimeout(() => {
              resolve("timeout");
            }, 25);
          }),
        ]),
      ).resolves.toBe("timeout");
    });
  });

  it("does not broadcast unowned command results to all clients", async () => {
    const backend = new FakeBackend();

    await withServer(backend, async (url) => {
      const first = await fetchEvents(url, "client_a");
      const second = await fetchEvents(url, "client_b");
      const readFirst = createSseReader(first);
      const readSecond = createSseReader(second);
      await readFirst();
      await readSecond();

      backend.emit(commandResultDelivered());

      const timeout = (): Promise<"timeout"> =>
        new Promise((resolve) => {
          setTimeout(() => {
            resolve("timeout");
          }, 25);
        });
      await expect(
        Promise.race([readFirst().then(() => "event" as const), timeout()]),
      ).resolves.toBe("timeout");
      await expect(
        Promise.race([readSecond().then(() => "event" as const), timeout()]),
      ).resolves.toBe("timeout");
    });
  });

  it("routes command results only to the invoking client", async () => {
    const backend = new FakeBackend();

    backend.commandEvents = [commandResultDelivered()];
    await withServer(backend, async (url) => {
      const owner = await fetchEvents(url, "client_a");
      const observer = await fetchEvents(url, "client_b");
      const readOwner = createSseReader(owner);
      const readObserver = createSseReader(observer);
      await readOwner();
      await readObserver();

      const invoked = await postRpc(url, {
        clientId: "client_a",
        id: "rpc_command",
        method: "executeCommand",
        params: [
          {
            argv: [],
            clientInvocationId: "invoke_1",
            commandId: "status",
            path: ["status"],
            raw: "/status",
            rawArgs: "",
            surface: "tui",
          },
        ],
      });
      expect(invoked.status).toBe(200);

      await expect(readOwner()).resolves.toEqual({
        event: commandResultDelivered(),
        type: "ui.event",
      });
      await expect(
        Promise.race([
          readObserver().then(() => "event" as const),
          new Promise<"timeout">((resolve) => {
            setTimeout(() => {
              resolve("timeout");
            }, 25);
          }),
        ]),
      ).resolves.toBe("timeout");
    });
  });

  it("keeps command ownership across multiple result events", async () => {
    const backend = new FakeBackend({
      ...emptySnapshot(),
      sessions: [
        {
          createdAt: timestamp,
          id: "session_2",
          messages: [],
          title: "Session 2",
          updatedAt: timestamp,
        },
      ],
    });

    backend.commandEvents = [
      commandResultDelivered(),
      commandSessionSelected("session_2"),
    ];
    await withServer(backend, async (url) => {
      await postRpc(url, {
        clientId: "client_a",
        id: "rpc_init_a",
        method: "initializeClient",
        params: [{ startupSessionMode: { type: "fresh" } }],
      });
      const invoked = await postRpc(url, {
        clientId: "client_a",
        id: "rpc_command",
        method: "executeCommand",
        params: [
          {
            argv: [],
            clientInvocationId: "invoke_1",
            commandId: "sessions",
            path: ["sessions"],
            raw: "/new",
            rawArgs: "",
            surface: "tui",
          },
        ],
      });
      expect(invoked.status).toBe(200);

      const snapshot = await postRpc(url, {
        clientId: "client_a",
        id: "rpc_snapshot",
        method: "getSnapshot",
        params: [],
      });
      await expect(snapshot.json()).resolves.toMatchObject({
        id: "rpc_snapshot",
        ok: true,
        result: { activeSessionId: "session_2" },
      });
    });
  });

  it("forces fresh client /new commands to create a separate empty session", async () => {
    const backend = new FakeBackend();

    await withServer(backend, async (url) => {
      await postRpc(url, {
        clientId: "client_a",
        id: "rpc_init_a",
        method: "initializeClient",
        params: [{ startupSessionMode: { type: "fresh" } }],
      });
      const invoked = await postRpc(url, {
        clientId: "client_a",
        id: "rpc_command",
        method: "executeCommand",
        params: [
          {
            argv: [],
            clientInvocationId: "invoke_1",
            commandId: "new",
            path: ["new"],
            raw: "/new",
            rawArgs: "",
            surface: "tui",
          },
        ],
      });
      expect(invoked.status).toBe(200);
      expect(backend.commandInvocations).toEqual([]);
      const selected = await postRpc(url, {
        clientId: "client_a",
        id: "selected",
        method: "getSelectedSessionId",
        params: [],
      });
      expect(await selected.json()).toMatchObject({ result: "session_new" });
    });
  });

  it("rejects responses with a stale binding and accepts the current binding", async () => {
    const backend = new FakeBackend();
    await withServer(backend, async (url) => {
      const submit = await postRpc(url, {
        clientId: "client_a",
        id: "rpc_prompt",
        method: "submitPromptAccepted",
        params: ["hello", { sessionId: "session_1" }],
      });
      expect(submit.status).toBe(200);

      const rejected = await postRpc(url, {
        clientId: "client_b",
        id: "rpc_reject",
        method: "respondPermission",
        params: [
          "permission_run_1",
          { choiceId: "allow" },
          {
            permissionEpoch: "test-epoch",
            rootSessionId: "session_1",
            bindingGeneration: 0,
          },
        ],
      });
      expect(rejected.status).toBe(403);
      expect(await rejected.json()).toMatchObject({
        id: "rpc_reject",
        ok: false,
        error: { code: "PERMISSION_SCOPE_CHANGED" },
      });

      const allowed = await postRpc(url, {
        clientId: "client_a",
        id: "rpc_allow",
        method: "respondPermission",
        params: [
          "permission_run_1",
          { choiceId: "allow" },
          {
            permissionEpoch: "test-epoch",
            rootSessionId: "session_1",
            bindingGeneration: 1,
          },
        ],
      });
      expect(allowed.status).toBe(200);
      expect(backend.permissionResponses).toEqual([
        {
          requestId: "permission_run_1",
          response: { choiceId: "allow" },
        },
      ]);
    });
  });

  it("preserves UTF-8 request bodies across chunk boundaries", async () => {
    const backend = new FakeBackend();
    await withServer(backend, async (url) => {
      await registerTestClient(url, "client_a");
      const body = Buffer.from(
        JSON.stringify({
          clientId: "client_a",
          id: "rpc_utf8",
          method: "submitPromptAccepted",
          params: ["你好 daemon", { sessionId: "session_1" }],
        }),
        "utf8",
      );
      const splitAt = body.indexOf(Buffer.from("你", "utf8")) + 1;
      const response = await postRpcChunks(url, [
        body.subarray(0, splitAt),
        body.subarray(splitAt),
      ]);

      expect(response.statusCode).toBe(200);
      expect(JSON.parse(response.body) as unknown).toMatchObject({
        id: "rpc_utf8",
        ok: true,
      });
      expect(backend.submitted).toEqual([
        {
          options: { sessionId: "session_1" },
          text: "你好 daemon",
        },
      ]);
    });
  });

  it("unsubscribes backend events when stopped", async () => {
    const backend = new FakeBackend();
    const server = createDaemonHttpServer({
      authToken,
      backend,
      host: "127.0.0.1",
      port: 0,
    });

    await server.start();
    await fetchEvents(server.url, "client_a");
    expect(backend.handlers.size).toBe(2);

    await server.stop();
    expect(backend.handlers.size).toBe(0);
  });

  it("notifies client lifecycle for sse connections", async () => {
    const backend = new FakeBackend();
    const connected: string[] = [];
    const disconnected: string[] = [];
    const server = createDaemonHttpServer({
      authToken,
      backend,
      host: "127.0.0.1",
      onClientConnected: (clientId) => {
        connected.push(clientId);
      },
      onClientDisconnected: (clientId) => {
        disconnected.push(clientId);
      },
      port: 0,
    });

    await server.start();
    try {
      const response = await fetchEvents(server.url, "client_a");
      expect(response.status).toBe(200);
      const reader = response.body?.getReader();
      await reader?.read();
      await reader?.cancel();

      expect(connected).toEqual(["client_a"]);
      await vi.waitUntil(() => disconnected.length === 1);
      expect(disconnected).toEqual(["client_a"]);
    } finally {
      await server.stop();
    }
  });

  it("closes the listening socket if event subscription fails during start", async () => {
    const port = await reservePort();
    const backend = new FakeBackend();
    backend.subscribeError = new Error("subscribe failed");
    const server = createDaemonHttpServer({
      authToken,
      backend,
      host: "127.0.0.1",
      port,
    });

    await expect(server.start()).rejects.toThrow("subscribe failed");
    await server.stop();

    const nextServer = createDaemonHttpServer({
      authToken,
      backend: new FakeBackend(),
      host: "127.0.0.1",
      port,
    });
    await nextServer.start();
    await nextServer.stop();
  });
});

it("does not send unchanged binding hellos for repeated REST prompts or another page's selection", async () => {
  const backend = new FakeBackend();
  backend.emitOnSubmit = false;
  await withServer(backend, async (url) => {
    const observer = createSseFrameReader(await fetchEvents(url, "client_b"));
    await observer.read();
    for (let index = 0; index < 6; index += 1) {
      const response = await fetch(`${url}/v1/prompts`, {
        method: "POST",
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
          "x-ohbaby-client-id": "client_b",
        },
        body: JSON.stringify({
          text: "continue",
          sessionId: "session_1",
          clientRequestId: `repeat_${String(index)}`,
        }),
      });
      expect(response.status).toBe(202);
    }
    await postRpc(url, {
      id: "command",
      clientId: "client_a",
      method: "executeCommand",
      params: [
        {
          commandId: "sessions",
          path: ["sessions"],
          argv: [],
          raw: "/sessions",
          rawArgs: "",
          surface: "tui",
          clientInvocationId: "invoke_1",
        },
      ],
    });
    backend.emit(commandSessionSelected("session_2"));
    await expect(readSseFrameWithTimeout(observer)).rejects.toThrow(
      "Timed out",
    );
    await observer.cancel();
  });
});

it("transports session and subagent model choices and scoped queries over RPC", async () => {
  const backend = new FakeBackend();
  const selectSubagentModel = vi.fn<UiBackendClient["selectSubagentModel"]>(
    () =>
      Promise.resolve({ ok: true, active: null, models: [], subagent: null }),
  );
  backend.selectSubagentModel = selectSubagentModel;
  const queried: (
    | { readonly sessionId?: string; readonly modelEntryId?: string }
    | undefined
  )[] = [];
  backend.getCurrentModel = (input?: {
    readonly sessionId?: string;
  }): ReturnType<UiBackendClient["getCurrentModel"]> => {
    queried.push(input);
    return Promise.resolve({
      id: "a",
      source: "explicit",
      effectiveContextWindowTokens: 100000,
      effectiveMaxOutputTokens: 4096,
      contextDiscovery: { status: "unknown" },
      provider: "test",
      model: "one",
      baseUrl: "http://localhost",
      interfaceProvider: "openai-compatible",
    });
  };
  const server = createDaemonHttpServer({
    authToken,
    backend,
    host: "127.0.0.1",
    port: 0,
  });
  await server.start();
  const rpc = (method: DaemonRpcMethod, params: unknown[]): Promise<Response> =>
    postRpc(server.url, {
      clientId: "model-client",
      id: "request",
      method,
      params,
    });
  try {
    await rpc("initializeClient", [{ startupSessionMode: { type: "fresh" } }]);
    for (const modelEntryId of ["a", null]) {
      const response = await rpc("updateSessionModel", [
        { sessionId: "s", modelEntryId },
      ]);
      expect(await response.json()).toMatchObject({
        ok: true,
        result: { id: "s" },
      });
    }
    const current = await rpc("getCurrentModel", [{ sessionId: "s" }]);
    expect(await current.json()).toMatchObject({
      ok: true,
      result: { id: "a", source: "explicit" },
    });
    expect(queried.at(-1)).toEqual({ sessionId: "s" });
    await rpc("getCurrentModel", [{ modelEntryId: "a" }]);
    expect(queried.at(-1)).toEqual({ modelEntryId: "a" });
    for (const input of [{ modelEntryId: " " }, { sessionId: "" }, "s"]) {
      expect(
        await (await rpc("getCurrentModel", [input])).json(),
      ).toMatchObject({ ok: false, error: { code: "VALIDATION_FAILED" } });
    }
    expect(await (await rpc("selectDefaultModel", ["a"])).json()).toMatchObject(
      { ok: true },
    );
    const subagent = {
      entryId: "a",
      reasoning: { enabled: true, effort: "low" },
    };
    for (const input of [subagent, { entryId: null }]) {
      expect(
        await (await rpc("selectSubagentModel", [input])).json(),
      ).toMatchObject({ ok: true, result: { ok: true, subagent: null } });
      expect(selectSubagentModel).toHaveBeenLastCalledWith(input);
    }
    for (const input of [{ entryId: "" }, { entryId: "a", reasoning: false }]) {
      expect(
        await (await rpc("selectSubagentModel", [input])).json(),
      ).toMatchObject({ ok: false, error: { code: "VALIDATION_FAILED" } });
    }
    expect(selectSubagentModel).toHaveBeenCalledTimes(2);
    for (const modelEntryId of [undefined, "", 42, {}]) {
      expect(
        await (
          await rpc("updateSessionModel", [{ sessionId: "s", modelEntryId }])
        ).json(),
      ).toMatchObject({ ok: false, error: { code: "VALIDATION_FAILED" } });
    }
    await rpc("submitPromptAccepted", ["hello", { modelEntryId: "a" }]);
    expect(backend.submitted.at(-1)?.options?.modelEntryId).toBe("a");
    for (const modelEntryId of [null, "", 42]) {
      expect(
        await (
          await rpc("submitPromptAccepted", ["invalid", { modelEntryId }])
        ).json(),
      ).toMatchObject({ ok: false, error: { code: "VALIDATION_FAILED" } });
    }
  } finally {
    await server.stop();
  }
});

describe("shared daemon access", () => {
  const packageVersion = "0.1.27";
  const pidToken = "shared-test-host";
  const desktopKey = "a".repeat(64);
  const webKey = "b".repeat(64);
  const desktopHeaders = { "x-ohbaby-desktop-key": desktopKey };
  function control(
    url: string,
    action: string,
    body: Record<string, unknown> = {},
    headers: Record<string, string> = {},
  ): Promise<Response> {
    return fetch(`${url}/api/service/${action}`, {
      method: "POST",
      headers: {
        ...authHeaders(),
        "content-type": "application/json",
        ...headers,
      },
      body: JSON.stringify({ pidToken, ...body }),
    });
  }
  function attach(
    url: string,
    role: "desktop" | "foreground",
    key = role === "desktop" ? desktopKey : webKey,
  ): Promise<Response> {
    return control(url, "attach", { protocol: 1, role, key, packageVersion });
  }
  async function status(url: string): Promise<SharedServiceStatus> {
    return (
      await control(url, "status")
    ).json() as Promise<SharedServiceStatus>;
  }
  const tuiHeaders = {
    "x-ohbaby-client-kind": "tui",
    "x-ohbaby-version": packageVersion,
  };

  it("grants a single foreground lease and disconnects external clients without dropping desktop work", async () => {
    const onShutdown = vi.fn();
    await withServer(
      new FakeBackend(),
      async (url) => {
        const app = await attach(url, "desktop");
        expect(app.status).toBe(200);
        expect((await fetchHealth(url)).status).toBe(200);
        expect((await fetchHealth(url, tuiHeaders)).status).toBe(403);
        expect((await fetch(url)).status).toBe(403);
        expect((await fetch(url, { headers: desktopHeaders })).status).toBe(
          404,
        );
        const contenders = await Promise.all([
          attach(url, "foreground"),
          attach(url, "foreground", "c".repeat(64)),
        ]);
        expect(contenders.map((res) => res.status).sort()).toEqual([200, 409]);
        expect(
          (
            await fetchHealth(url, {
              ...tuiHeaders,
              "x-ohbaby-version": "0.1.26",
            })
          ).status,
        ).toBe(200);
        expect((await fetch(url)).status).toBe(404);
        expect(
          (
            await fetch(url + "/api/events?clientId=tui", {
              headers: {
                ...authHeaders(),
                ...tuiHeaders,
                "x-ohbaby-version": "0.1.26",
              },
            })
          ).status,
        ).toBe(409);
        const tui = await fetchEvents(url, "shared-remote", tuiHeaders);
        expect(tui.status).toBe(200);
        const before = await status(url);
        expect(before).toMatchObject({
          desktop: true,
          foreground: true,
          tui: 1,
          web: 0,
        });
        expect(
          (await control(url, "stop", { mode: "maintenance" })).status,
        ).toBe(409);
        expect((await control(url, "stop", { mode: "manual" })).status).toBe(
          409,
        );
        expect((await postShutdown(url)).status).toBe(409);
        await contenders.find((res) => res.ok)?.body?.cancel();
        expect(await tui.text()).toContain(": ohbaby-disconnect");
        expect((await fetchHealth(url, tuiHeaders)).status).toBe(403);
        expect(await status(url)).toMatchObject({
          desktop: true,
          foreground: false,
          tui: 0,
        });
        expect((await fetch(url)).status).toBe(403);
        expect((await fetch(url, { headers: desktopHeaders })).status).toBe(
          404,
        );
        expect(onShutdown).not.toHaveBeenCalled();
        const foreground = await attach(url, "foreground");
        expect(foreground.ok).toBe(true);
        expect(
          (
            await control(url, "stop", {
              mode: "manual",
              confirmation: before.confirmation,
            })
          ).status,
        ).toBe(409);
        const current = await status(url);
        expect(
          (
            await control(url, "stop", {
              mode: "manual",
              confirmation: current.confirmation,
            })
          ).ok,
        ).toBe(true);
        expect(await app.text()).toContain('"stopped":true');
        await vi.waitFor(() => {
          expect(onShutdown).toHaveBeenCalledOnce();
        });
        await foreground.body?.cancel();
      },
      { onShutdown, packageVersion, pidToken, shared: true },
    );
  });

  it("rechecks work and clients before accepting an update and refuses old instance credentials", async () => {
    const onShutdown = vi.fn();
    const reasons: string[] = [];
    await withServer(
      Object.assign(new FakeBackend(), { getActivityReasons: () => reasons }),
      async (url) => {
        expect(
          (
            await control(url, "attach", {
              role: "desktop",
              key: desktopKey,
              protocol: 1,
              packageVersion,
              pidToken: "other",
            })
          ).status,
        ).toBe(409);
        const app = await attach(url, "desktop");
        const foreground = await attach(url, "foreground");
        expect(foreground.ok).toBe(true);
        const update = (confirmation?: string): Promise<Response> =>
          control(
            url,
            "stop",
            { mode: "update", confirmation },
            desktopHeaders,
          );
        expect((await update()).status).toBe(409);
        const before = await status(url);
        const stream = await fetchEvents(url, "added-tui", tuiHeaders);
        expect((await update(before.confirmation)).status).toBe(409);
        const current = await status(url);
        reasons.push("Active prompt 1", "Queued prompt 2", "Open terminal 3");
        expect((await update(current.confirmation)).status).toBe(409);
        expect((await update((await status(url)).confirmation)).status).toBe(
          409,
        );
        expect(onShutdown).not.toHaveBeenCalled();
        reasons.length = 0;
        expect((await update((await status(url)).confirmation)).ok).toBe(true);
        expect(await app.text()).toContain('"stopped":true');
        expect(await stream.text()).toContain(": ohbaby-disconnect");
        await foreground.body?.cancel();
      },
      { onShutdown, packageVersion, pidToken, shared: true },
    );
  });

  it.each([true, false])(
    "checks for busy work when desktop quits without another frontend (foreground %s)",
    async (foreground) => {
      const onShutdown = vi.fn();
      const reasons = ["Active prompt", "Open terminal"];
      await withServer(
        Object.assign(new FakeBackend(), { getActivityReasons: () => reasons }),
        async (url) => {
          const app = await attach(url, "desktop");
          const web = foreground ? await attach(url, "foreground") : undefined;
          if (web) expect(web.ok).toBe(true);
          const release = (): Promise<Response> =>
            control(url, "release", { role: "desktop", key: desktopKey });
          if (!foreground) {
            const denied = await release();
            expect(denied.status).toBe(409);
            // This backend only knows reasons, so there is nothing to confirm.
            const refusal: unknown = await denied.json();
            expect(refusal).toMatchObject({
              busy: true,
              reasons,
              checkFailed: true,
            });
            expect(refusal).not.toHaveProperty("confirmation");
            expect((await status(url)).desktop).toBe(true);
            expect(onShutdown).not.toHaveBeenCalled();
            reasons.length = 0;
          }
          const released = await release();
          expect(released.ok).toBe(true);
          expect(
            ((await released.json()) as { stopping?: boolean }).stopping ===
              true,
          ).toBe(!foreground);
          await app.text();
          if (foreground) {
            expect(await status(url)).toMatchObject({
              desktop: false,
              foreground: true,
              reasons,
            });
            expect(onShutdown).not.toHaveBeenCalled();
          } else {
            await vi.waitFor(() => {
              expect(onShutdown).toHaveBeenCalledOnce();
            });
          }
          await web?.body?.cancel();
        },
        { onShutdown, packageVersion, pidToken, shared: true },
      );
    },
  );

  type Release = (
    confirmation?: unknown,
  ) => Promise<{ status: number; body: Record<string, unknown> }>;
  const choice = { interactionId: "choice_1", commandRunId: "run_1" };
  function openChoice(backend: FakeBackend): void {
    backend.emit({
      type: "interaction.requested",
      request: { ...choice, kind: "select-one", subject: "model" },
      timestamp: 1,
    });
  }
  /** Two loaded workspaces, with the desktop as the only frontend. */
  async function withLastDesktop(
    first: FakeBackend,
    second: FakeBackend,
    check: (context: {
      release: Release;
      onShutdown: ReturnType<typeof vi.fn>;
      showTerminals: (...ids: string[]) => void;
    }) => Promise<void>,
  ): Promise<void> {
    const root = await mkdtemp(join(tmpdir(), "ohbaby-desktop-exit-"));
    const workspace = await realpath(root);
    const terminals = vi.spyOn(TerminalManager.prototype, "list");
    const onShutdown = vi.fn();
    try {
      await withServer(
        first,
        async (url) => {
          // Keep the desktop lease alive until the check finishes.
          const desktop = await attach(url, "desktop");
          await fetch(`${url}/v1/snapshot`, {
            headers: {
              ...authHeaders(),
              ...desktopHeaders,
              [REQUEST_DIRECTORY_HEADER]: encodeURIComponent(workspace),
              [REQUEST_DIRECTORY_ENCODING_HEADER]:
                REQUEST_DIRECTORY_ENCODING_PERCENT_UTF8,
            },
          });
          await check({
            onShutdown,
            showTerminals: (...ids) => {
              terminals.mockReturnValue(
                ids.map((id) => ({
                  id,
                  title: "~",
                  directory: workspace,
                  shell: "sh",
                  createdAt: 1,
                  state: "running",
                })),
              );
            },
            release: async (confirmation) => {
              const response = await control(url, "release", {
                role: "desktop",
                key: desktopKey,
                confirmation,
              });
              return {
                status: response.status,
                body: (await response.json()) as Record<string, unknown>,
              };
            },
          });
          await desktop.body?.cancel();
        },
        {
          onShutdown,
          packageVersion,
          pidToken,
          shared: true,
          scopeRoot: process.cwd(),
          createWorkspaceBackend: () => second,
        },
      );
    } finally {
      terminals.mockRestore();
      await rm(root, { recursive: true, force: true });
    }
  }

  it("asks the last desktop about every workspace, terminal and open choice", async () => {
    const firstItems: ExitItem[] = [{ id: "1", category: "runs" }];
    // The same ID in another workspace is other work.
    const secondItems: ExitItem[] = [
      { id: "1", category: "runs" },
      { id: "2", category: "queued" },
    ];
    let known = true;
    const first = Object.assign(new FakeBackend(), {
      prepareExitItems: () => Promise.resolve(() => firstItems),
    });
    const second = Object.assign(new FakeBackend(), {
      prepareExitItems: () =>
        Promise.resolve(() => (known ? secondItems : undefined)),
    });
    await withLastDesktop(
      first,
      second,
      async ({ release, onShutdown, showTerminals }) => {
        showTerminals("terminal_1");
        openChoice(second);
        const asked = await release();
        expect(asked.status).toBe(409);
        expect(asked.body.impact).toEqual({
          runs: 2,
          backgroundJobs: 0,
          terminals: 1,
          interactions: 1,
          queued: 1,
        });

        // One workspace that cannot answer makes the whole answer unknown.
        known = false;
        const unknown = await release(asked.body.confirmation);
        expect(unknown.status).toBe(409);
        expect(unknown.body).toMatchObject({ checkFailed: true });
        expect(unknown.body).not.toHaveProperty("confirmation");
        known = true;

        const { confirmation } = (await release()).body;
        second.emit({
          type: "interaction.resolved",
          ...choice,
          status: "accepted",
          timestamp: 2,
        });
        showTerminals();
        firstItems.length = 0;
        expect(onShutdown).not.toHaveBeenCalled();
        expect(await release(confirmation)).toEqual({
          status: 200,
          body: { ok: true, stopping: true },
        });
        await vi.waitFor(() => {
          expect(onShutdown).toHaveBeenCalledOnce();
        });
      },
    );
  });

  it.each([
    { started: "queued message", impact: { runs: 1, queued: 0 } },
    { started: "background job", impact: { backgroundJobs: 1, queued: 1 } },
    { started: "choice", impact: { interactions: 1, queued: 1 } },
    { started: "terminal", impact: { terminals: 1, queued: 1 } },
    // This workspace cannot list its work, so there is nothing to confirm.
    { started: "unlisted work", impact: undefined },
  ])(
    "does not stop a $started that begins while another workspace is checked",
    async ({ started, impact }) => {
      const message: ExitItem = { id: "prompt:1", category: "queued" };
      const items = [message];
      const reasons: string[] = [];
      const first = Object.assign(
        new FakeBackend(),
        started === "unlisted work"
          ? { getActivityReasons: (): string[] => reasons }
          : {
              prepareExitItems: (): Promise<() => ExitItem[]> =>
                Promise.resolve(() => [...items]),
            },
      );
      let waiting = Promise.resolve();
      const running: ExitItem[] = [{ id: "run:1", category: "runs" }];
      const prepareExitItems = vi.fn(async (): Promise<() => ExitItem[]> => {
        await waiting;
        return () => running;
      });
      const second = Object.assign(new FakeBackend(), { prepareExitItems });
      await withLastDesktop(
        first,
        second,
        async ({ release, onShutdown, showTerminals }) => {
          showTerminals();
          const { confirmation } = (await release()).body;
          expect(confirmation).toEqual(expect.any(String));
          const slow = deferred();
          waiting = slow.promise;
          const answer = release(confirmation);
          await vi.waitFor(() => {
            expect(prepareExitItems).toHaveBeenCalledTimes(2);
          });
          // The first workspace has long finished preparing by now.
          await delay(5);
          if (started === "queued message")
            items[0] = { ...message, category: "runs" };
          else if (started === "background job")
            items.push({ id: "shell:1", category: "backgroundJobs" });
          else if (started === "choice") openChoice(first);
          else if (started === "terminal") showTerminals("terminal_1");
          else reasons.push("Active prompt 1");
          slow.resolve();
          const { status, body } = await answer;
          expect(status).toBe(409);
          if (impact)
            expect(body).toMatchObject({
              changed: true,
              impact: { ...impact, runs: 1 + (impact.runs ?? 0) },
            });
          else {
            expect(body).toMatchObject({ checkFailed: true });
            expect(body).not.toHaveProperty("confirmation");
          }
          await delay(20);
          expect(onShutdown).not.toHaveBeenCalled();
        },
      );
    },
  );

  it("does not take a late activity answer for an idle workspace", async () => {
    const first = Object.assign(new FakeBackend(), {
      getActivityReasons: () => Promise.resolve([]),
    });
    await withLastDesktop(
      first,
      new FakeBackend(),
      async ({ release, onShutdown }) => {
        const { status, body } = await release();
        expect(status).toBe(409);
        expect(body).toMatchObject({ checkFailed: true });
        await delay(20);
        expect(onShutdown).not.toHaveBeenCalled();
      },
    );
  });

  it.each(["web-before-stream", "rpc-only", "tui-reconnecting"])(
    "releases a %s owner's session immediately on Ctrl+C",
    async (owner) => {
      const backend = new FakeBackend();
      backend.holdSubmits = true;
      await withServer(
        backend,
        async (url) => {
          const desktop = await attach(url, "desktop");
          expect(desktop.ok).toBe(true);
          const foreground = await attach(url, "foreground");
          const web = (
            clientId: string,
            path: string,
            body: Record<string, unknown>,
          ): Promise<Response> =>
            fetch(url + path, {
              method: "POST",
              headers: {
                ...authHeaders(),
                ...(clientId === "app" ? desktopHeaders : {}),
                "x-ohbaby-client-id": clientId,
                "content-type": "application/json",
              },
              body: JSON.stringify(body),
            });
          const startupIntent = { resumeSessionId: "session_1" };
          const prompt = (clientId: string): Promise<Response> =>
            web(clientId, "/v1/prompts", {
              sessionId: "session_1",
              clientRequestId: clientId + "-1",
              text: clientId,
            });
          expect((await web("app", "/v1/clients", { startupIntent })).ok).toBe(
            true,
          );
          const remote =
            owner === "tui-reconnecting"
              ? await fetchEvents(url, owner, tuiHeaders)
              : undefined;
          if (owner === "web-before-stream") {
            expect(
              (await web(owner, "/v1/clients", { startupIntent })).ok,
            ).toBe(true);
            expect((await prompt(owner)).ok).toBe(true);
          } else {
            const accepted = await postRpc(
              url,
              {
                id: "start",
                method: "submitPromptAccepted",
                clientId: owner,
                params: [owner, { sessionId: "session_1" }],
              },
              tuiHeaders,
            );
            expect(await accepted.json()).toHaveProperty("result");
          }
          if (remote) {
            expect(remote.ok).toBe(true);
            await remote.body?.cancel();
            await vi.waitFor(async () => {
              expect((await status(url)).tui).toBe(0);
            });
          }
          const blocked = await prompt("app");
          expect(blocked.status).toBe(409);
          expect(await blocked.json()).toMatchObject({
            error: { code: "SESSION_OCCUPIED" },
          });
          await foreground.body?.cancel();
          await vi.waitFor(async () => {
            expect((await status(url)).foreground).toBe(false);
          });
          expect((await prompt("app")).ok).toBe(true);
          expect(backend.submitted.map(({ text }) => text)).toEqual([
            owner,
            "app",
          ]);
          backend.resolveHeldSubmits();
          await desktop.body?.cancel();
        },
        {
          onShutdown: vi.fn(),
          packageVersion,
          pidToken,
          shared: true,
          clientDisconnectRetentionMs: 5000,
        },
      );
    },
  );

  it("keeps a headless busy daemon available for reattachment, exiting only after the final release and idle check", async () => {
    const onShutdown = vi.fn();
    const reasons = ["Active prompt"];
    await withServer(
      Object.assign(new FakeBackend(), { getActivityReasons: () => reasons }),
      async (url) => {
        const app = await attach(url, "desktop");
        const foreground = await attach(url, "foreground");
        await app.body?.cancel();
        await vi.waitFor(async () => {
          expect((await status(url)).desktop).toBe(false);
        });
        expect((await fetch(url)).status).toBe(404);
        await foreground.body?.cancel();
        await delay(550);
        expect(onShutdown).not.toHaveBeenCalled();
        const next = await attach(url, "foreground");
        expect(next.ok).toBe(true);
        reasons.length = 0;
        await next.body?.cancel();
        await vi.waitFor(
          () => {
            expect(onShutdown).toHaveBeenCalledOnce();
          },
          { timeout: 2500 },
        );
      },
      { onShutdown, packageVersion, pidToken, shared: true },
    );
  });
});
