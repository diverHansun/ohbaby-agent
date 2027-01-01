import type { UiCommandRecord } from "ohbaby-agent";
import { describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, rm, writeFile, realpath } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type {
  SubmitPromptOptions,
  UiBackendClient,
  UiCompactSessionResult,
  UiCompactSessionUsage,
  UiConnectModelResult,
  UiCurrentModelConfig,
  UiEventHandler,
  UiPermissionState,
  UiPromptCompletion,
  UiCompletedPromptSubmission,
  UiPromptSubmission,
  UiPromptTerminalStatus,
  UiProbeModelContextWindowResult,
  UiSetSearchApiKeyResult,
  UiSlashCommandCatalog,
  UiSlashCommandInvocation,
  UiSnapshot,
  UiUnsubscribe,
} from "ohbaby-sdk";
import { daemonAuthHeader } from "../auth/token.js";
import {
  createInProcessUiBackendClient,
  closePersistentUiBackendDatabase,
  createPersistentUiBackendClient,
  listGlobalSessions,
  getGlobalSession,
  planSessionWorkspaceMove,
  commitSessionWorkspaceMove,
  SessionRunBusyError,
  type PersistentUiBackendOptions,
} from "ohbaby-agent";
import { createRemoteUiBackendClient } from "../protocols/jsonrpc/client.js";
import { MAX_REQUEST_BODY_BYTES } from "../protocols/web/request-helpers.js";
import { createDaemonHttpServer } from "../runtime/daemon/server.js";
import { createDaemonServerApp } from "./create-app.js";

const timestamp = "2026-06-12T00:00:00.000Z";
const authToken = "token_1";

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

function sessionUpdated(): Parameters<UiEventHandler>[0] {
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

function currentModelConfig(): UiCurrentModelConfig {
  return {
    id: "fake",
    source: "default",
    effectiveContextWindowTokens: 100,
    effectiveMaxOutputTokens: 10,
    detectedMaxOutputTokens: 10,
    contextDiscovery: { status: "unknown" },
    apiKeyEnv: "FAKE_API_KEY",
    baseUrl: "https://example.invalid/v1",
    contextWindowTokens: 100,
    interfaceProvider: "openai-compatible",
    model: "fake-model",
    provider: "fake",
  };
}

function probeModelContextWindowResult(): UiProbeModelContextWindowResult {
  return {
    contextWindowSource: "detected",
    contextWindowTokens: 100,
    maxOutputTokens: 33,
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

function createOneShotLlmClient(
  text: string,
): NonNullable<PersistentUiBackendOptions["llmClient"]> {
  return {
    config: {
      modelProfiles: [
        {
          model: "fake-model",
          contextWindowTokens: 128000,
          reasoningCapabilities: {
            mode: "none",
            wire: "none",
            supportsDisabled: true,
          },
        },
      ],
      apiKeyEnv: "FAKE_API_KEY",
      baseUrl: "https://example.invalid/v1",
      interfaceProvider: "openai-compatible",
      maxTokens: 128,
      model: "fake-model",
      provider: "fake",
      temperature: 0,
    },
    provider: {
      client: { kind: "fake" },
      id: "fake",
      isAbortError(): boolean {
        return false;
      },
      kind: "openai-compatible",
      streamResponse(): Promise<
        AsyncIterable<{
          readonly finishReason: "stop";
          readonly textDelta: string;
        }>
      > {
        return Promise.resolve(
          (async function* (): AsyncGenerator<
            { readonly finishReason: "stop"; readonly textDelta: string },
            void,
            unknown
          > {
            yield await Promise.resolve({
              finishReason: "stop",
              textDelta: text,
            });
          })(),
        );
      },
    },
  };
}

class FakeBackend implements UiBackendClient {
  exportSession(): ReturnType<UiBackendClient["exportSession"]> {
    return Promise.reject(new Error("Not implemented"));
  }

  getSessionView(): Promise<never> {
    return Promise.reject(new Error("view unused by abort fixture"));
  }
  getSessionHistory(): Promise<never> {
    return Promise.reject(new Error("history unused by abort fixture"));
  }
  getPromptReceipt(): Promise<never> {
    return Promise.reject(new Error("receipt unused by abort fixture"));
  }
  getSessionControl(input: {
    sessionId: string;
  }): Promise<import("ohbaby-sdk").UiSessionControl> {
    const run = this.snapshot.runs.find(
      (run) =>
        run.sessionId === input.sessionId &&
        (run.status.kind === "running" ||
          run.status.kind === "waiting-for-permission"),
    );
    return Promise.resolve({
      runtimeEpoch: "test-epoch",
      sessionId: input.sessionId,
      rootSessionId: input.sessionId,
      runId: run?.id ?? null,
      driver: "user",
    });
  }

  private readonly createdSessions: Awaited<
    ReturnType<UiBackendClient["getSessionIndex"]>
  >[number][] = [];
  getSessionIndex(): ReturnType<UiBackendClient["getSessionIndex"]> {
    return Promise.resolve([
      ...this.snapshot.sessions,
      ...this.createdSessions,
      ...["session_1", "session_2", "session_target"]
        .filter(
          (id) => !this.snapshot.sessions.some((session) => session.id === id),
        )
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
      id: `session_new_${String(this.createdSessions.length + 1)}`,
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

  admissionError: Error | undefined;
  private nextPromptId = 0;
  private readonly promptCompletions = new Map<
    string,
    ReturnType<UiBackendClient["waitForPrompt"]>
  >();
  readonly handlers = new Set<UiEventHandler>();
  readonly abortedRunIds: string[] = [];
  readonly archivedSessions: string[] = [];
  readonly executedCommands: UiSlashCommandInvocation[] = [];
  readonly compactOptions: Parameters<UiBackendClient["compactSession"]>[0][] =
    [];
  readonly connectedModels: Parameters<UiBackendClient["connectModel"]>[0][] =
    [];
  readonly listCommandQueries: Parameters<
    UiBackendClient["listCommands"]
  >[0][] = [];
  readonly probedModels: Parameters<
    UiBackendClient["probeModelContextWindow"]
  >[0][] = [];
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
  readonly searchApiKeys: Parameters<UiBackendClient["setSearchApiKey"]>[0][] =
    [];
  onGetSnapshot: (() => Promise<void> | void) | undefined;
  archiveError: Error | undefined;
  interactionError: Error | undefined;
  commandCatalog: UiSlashCommandCatalog = {
    commands: [
      {
        argumentMode: "argv",
        category: "system",
        description: "Show backend status",
        id: "status",
        path: ["status"],
        source: "builtin",
        surfaces: ["tui"],
      },
      {
        argumentMode: "argv",
        category: "session",
        description: "Start a new session",
        id: "new",
        path: ["new"],
        source: "builtin",
        surfaces: ["tui"],
      },
    ],
    version: "commands-v1",
  };
  permissionState: UiPermissionState;
  submitError: Error | undefined;

  constructor(private readonly snapshot: UiSnapshot = emptySnapshot()) {
    this.permissionState = snapshot.permission ??
      emptySnapshot().permission ?? {
        level: "default",
        mode: "auto",
        sessionRules: [],
      };
  }

  emit(event: Parameters<UiEventHandler>[0]): void {
    for (const handler of Array.from(this.handlers)) {
      handler(event);
    }
  }

  async getSnapshot(): Promise<UiSnapshot> {
    await this.onGetSnapshot?.();
    return this.snapshot;
  }

  getContextWindowUsage(
    input: Parameters<UiBackendClient["getContextWindowUsage"]>[0],
  ): ReturnType<UiBackendClient["getContextWindowUsage"]> {
    return Promise.resolve({
      contextWindowRatio: 0.01,
      contextWindowTokens: 100,
      currentTokens: 1,
      estimatedAt: timestamp,
      modelId: "fake-model",
      sessionId: input.sessionId,
    });
  }

  subscribeEvents(handler: UiEventHandler): UiUnsubscribe {
    this.handlers.add(handler);
    return () => {
      this.handlers.delete(handler);
    };
  }

  listCommands(
    query: Parameters<UiBackendClient["listCommands"]>[0],
  ): ReturnType<UiBackendClient["listCommands"]> {
    this.listCommandQueries.push(query);
    return Promise.resolve(this.commandCatalog);
  }

  performPrompt(text: string, options?: SubmitPromptOptions): Promise<void> {
    this.submitted.push({ text, ...(options ? { options } : {}) });
    if (this.submitError) {
      return Promise.reject(this.submitError);
    }
    return Promise.resolve();
  }

  submitPromptAccepted(
    text: string,
    options?: SubmitPromptOptions,
  ): ReturnType<UiBackendClient["submitPromptAccepted"]> {
    if (this.admissionError) {
      return Promise.reject(this.admissionError);
    }
    const promptId = `prompt_fake_${String(++this.nextPromptId)}`;
    const sessionId = options?.sessionId ?? "session_fake";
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
  ): ReturnType<UiBackendClient["waitForPrompt"]> {
    return (
      this.promptCompletions.get(promptId) ??
      Promise.reject(new Error(`Unknown prompt: ${promptId}`))
    );
  }

  editQueuedPrompt(
    _input: Parameters<UiBackendClient["editQueuedPrompt"]>[0],
  ): ReturnType<UiBackendClient["editQueuedPrompt"]> {
    return Promise.reject(new Error("No queued prompt in fake backend"));
  }

  resubmitRetainedPrompt(
    _input: Parameters<UiBackendClient["resubmitRetainedPrompt"]>[0],
  ): ReturnType<UiBackendClient["resubmitRetainedPrompt"]> {
    return Promise.reject(new Error("No retained prompt in fake backend"));
  }
  resubmitRetainedPromptForOwner(
    input: Parameters<UiBackendClient["resubmitRetainedPrompt"]>[0],
    _owner: string,
  ): ReturnType<UiBackendClient["resubmitRetainedPrompt"]> {
    return this.resubmitRetainedPrompt(input);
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

  cancelQueuedPrompt(
    _input: Parameters<UiBackendClient["cancelQueuedPrompt"]>[0],
  ): ReturnType<UiBackendClient["cancelQueuedPrompt"]> {
    return Promise.reject(new Error("No queued prompt in fake backend"));
  }

  acquirePromptEditLease(
    _input: Parameters<UiBackendClient["acquirePromptEditLease"]>[0],
  ): ReturnType<UiBackendClient["acquirePromptEditLease"]> {
    return Promise.reject(new Error("No queued prompt in fake backend"));
  }

  renewPromptEditLease(
    _input: Parameters<UiBackendClient["renewPromptEditLease"]>[0],
  ): ReturnType<UiBackendClient["renewPromptEditLease"]> {
    return Promise.reject(new Error("No queued prompt in fake backend"));
  }

  releasePromptEditLease(
    _input: Parameters<UiBackendClient["releasePromptEditLease"]>[0],
  ): ReturnType<UiBackendClient["releasePromptEditLease"]> {
    return Promise.reject(new Error("No queued prompt in fake backend"));
  }

  editQueuedPromptForOwner(
    input: Parameters<UiBackendClient["editQueuedPrompt"]>[0],
    _trustedOwnerClientId: string,
  ): ReturnType<UiBackendClient["editQueuedPrompt"]> {
    return this.editQueuedPrompt(input);
  }

  cancelQueuedPromptForOwner(
    input: Parameters<UiBackendClient["cancelQueuedPrompt"]>[0],
    _trustedOwnerClientId: string,
  ): ReturnType<UiBackendClient["cancelQueuedPrompt"]> {
    return this.cancelQueuedPrompt(input);
  }

  acquirePromptEditLeaseForOwner(
    input: Parameters<UiBackendClient["acquirePromptEditLease"]>[0],
    _trustedOwnerClientId: string,
  ): ReturnType<UiBackendClient["acquirePromptEditLease"]> {
    return this.acquirePromptEditLease(input);
  }

  renewPromptEditLeaseForOwner(
    input: Parameters<UiBackendClient["renewPromptEditLease"]>[0],
    _trustedOwnerClientId: string,
  ): ReturnType<UiBackendClient["renewPromptEditLease"]> {
    return this.renewPromptEditLease(input);
  }

  releasePromptEditLeaseForOwner(
    input: Parameters<UiBackendClient["releasePromptEditLease"]>[0],
    _trustedOwnerClientId: string,
  ): ReturnType<UiBackendClient["releasePromptEditLease"]> {
    return this.releasePromptEditLease(input);
  }

  compactSession(
    options?: Parameters<UiBackendClient["compactSession"]>[0],
  ): ReturnType<UiBackendClient["compactSession"]> {
    this.compactOptions.push(options);
    return Promise.resolve(compactResult());
  }

  getCurrentModel(): ReturnType<UiBackendClient["getCurrentModel"]> {
    return Promise.resolve(currentModelConfig());
  }

  probeModelContextWindow(
    input: Parameters<UiBackendClient["probeModelContextWindow"]>[0],
  ): ReturnType<UiBackendClient["probeModelContextWindow"]> {
    this.probedModels.push(input);
    return Promise.resolve(probeModelContextWindowResult());
  }

  connectModel(
    input: Parameters<UiBackendClient["connectModel"]>[0],
  ): ReturnType<UiBackendClient["connectModel"]> {
    this.connectedModels.push(input);
    return Promise.resolve(connectModelResult());
  }

  setSearchApiKey(
    input: Parameters<UiBackendClient["setSearchApiKey"]>[0],
  ): ReturnType<UiBackendClient["setSearchApiKey"]> {
    this.searchApiKeys.push(input);
    return Promise.resolve(setSearchApiKeyResult());
  }

  setPermission(
    input: Parameters<UiBackendClient["setPermission"]>[0],
  ): ReturnType<UiBackendClient["setPermission"]> {
    this.permissionState = {
      ...this.permissionState,
      ...input,
    };
    this.emit({
      permission: this.permissionState,
      type: "permission.updated",
    });
    return Promise.resolve(this.permissionState);
  }

  executeCommand(
    invocation: UiSlashCommandInvocation,
  ): ReturnType<UiBackendClient["executeCommand"]> {
    this.executedCommands.push(invocation);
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
    this.permissionResponses.push({
      requestId,
      response,
    });
    return Promise.resolve();
  }

  respondInteraction(
    interactionId: string,
    response: Parameters<UiBackendClient["respondInteraction"]>[1],
  ): Promise<void> {
    this.interactionResponses.push({ interactionId, response });
    if (this.interactionError !== undefined) {
      return Promise.reject(this.interactionError);
    }
    return Promise.resolve();
  }

  abortRun(runId: string): Promise<void> {
    this.abortedRunIds.push(runId);
    return Promise.resolve();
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

  selectSubagentModel(): ReturnType<UiBackendClient["selectSubagentModel"]> {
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

  archiveSession(input: { readonly sessionId: string }): Promise<void> {
    if (this.archiveError) {
      return Promise.reject(this.archiveError);
    }
    this.archivedSessions.push(input.sessionId);
    return Promise.resolve();
  }
}

class DurablePromptFakeBackend extends FakeBackend implements UiBackendClient {
  private prompt: UiPromptSubmission | undefined;
  private completedPrompt: UiCompletedPromptSubmission | undefined;
  private resolveCompletion:
    | ((completion: UiPromptCompletion) => void)
    | undefined;
  lastWaitSignal: AbortSignal | undefined;
  readonly trustedQueueOwners: string[] = [];
  waitAbortObserved = false;

  override submitPromptAccepted(
    text: string,
    options?: SubmitPromptOptions,
  ): ReturnType<UiBackendClient["submitPromptAccepted"]> {
    if (this.admissionError) {
      return Promise.reject(this.admissionError);
    }
    const sessionId = options?.sessionId ?? "session_durable";
    const clientRequestId = options?.clientRequestId ?? "request_1";
    this.prompt = {
      clientRequestId,
      createdAt: timestamp,
      promptId: "prompt_1",
      scopeKey: "/workspace",
      sessionId,
      status: "queued",
      text,
      updatedAt: timestamp,
      userMessageId: "message_1",
    };
    return Promise.resolve({
      clientRequestId,
      createdAt: timestamp,
      promptId: "prompt_1",
      sessionId,
      status: "queued",
      userMessageId: "message_1",
    });
  }

  override getSnapshot(): Promise<UiSnapshot> {
    if (!this.prompt) {
      return Promise.resolve(emptySnapshot());
    }
    return Promise.resolve({
      ...emptySnapshot(),
      activeSessionId: this.prompt.sessionId,
      prompts: [this.prompt],
      sessions: [
        {
          createdAt: timestamp,
          id: this.prompt.sessionId,
          messages: [],
          title: "Durable session",
          updatedAt: timestamp,
        },
      ],
    });
  }

  override editQueuedPrompt(
    input: Parameters<UiBackendClient["editQueuedPrompt"]>[0],
  ): ReturnType<UiBackendClient["editQueuedPrompt"]> {
    if (this.prompt?.promptId !== input.promptId) {
      return Promise.reject(new Error("prompt not found"));
    }
    this.prompt = {
      ...this.prompt,
      text: input.text,
      updatedAt: "2026-06-12T00:00:01.000Z",
    };
    return Promise.resolve(this.prompt);
  }

  override cancelQueuedPrompt(
    input: Parameters<UiBackendClient["cancelQueuedPrompt"]>[0],
  ): ReturnType<UiBackendClient["cancelQueuedPrompt"]> {
    if (this.prompt?.promptId !== input.promptId) {
      return Promise.reject(new Error("prompt not found"));
    }
    this.complete("cancelled");
    return Promise.resolve(this.prompt);
  }

  complete(status: UiPromptTerminalStatus): void {
    if (!this.prompt) {
      throw new Error("prompt not accepted");
    }
    const base = {
      ...this.prompt,
      endedAt: "2026-06-12T00:00:02.000Z",
      updatedAt: "2026-06-12T00:00:02.000Z",
    };
    const completed: UiCompletedPromptSubmission =
      status === "failed"
        ? {
            ...base,
            error: {
              code: "PROVIDER_FAILED",
              message: "provider failed",
              retryable: true,
              source: "provider",
            },
            status,
          }
        : status === "interrupted"
          ? {
              ...base,
              error: {
                code: "PROCESS_INTERRUPTED",
                message: "run interrupted",
                retryable: false,
                source: "runtime",
              },
              status,
            }
          : status === "succeeded"
            ? { ...base, error: undefined, status }
            : { ...base, error: undefined, status: "cancelled" };
    this.completedPrompt = completed;
    this.prompt = completed;
    this.resolveCompletion?.({ prompt: completed });
  }

  override acquirePromptEditLease(
    input: Parameters<UiBackendClient["acquirePromptEditLease"]>[0],
  ): ReturnType<UiBackendClient["acquirePromptEditLease"]> {
    if (this.prompt?.promptId !== input.promptId) {
      return Promise.reject(new Error("prompt not found"));
    }
    return Promise.resolve({
      editLeaseId: "lease_1",
      expiresAt: "2026-06-12T00:01:00.000Z",
      ownerClientId: "fake_client",
      prompt: this.prompt,
    });
  }

  override renewPromptEditLease(
    input: Parameters<UiBackendClient["renewPromptEditLease"]>[0],
  ): ReturnType<UiBackendClient["renewPromptEditLease"]> {
    if (this.prompt?.promptId !== input.promptId) {
      return Promise.reject(new Error("prompt not found"));
    }
    return Promise.resolve({
      editLeaseId: input.editLeaseId,
      expiresAt: "2026-06-12T00:01:00.000Z",
      ownerClientId: "fake_client",
      prompt: this.prompt,
    });
  }

  override acquirePromptEditLeaseForOwner(
    input: Parameters<UiBackendClient["acquirePromptEditLease"]>[0],
    trustedOwnerClientId: string,
  ): ReturnType<UiBackendClient["acquirePromptEditLease"]> {
    this.trustedQueueOwners.push(trustedOwnerClientId);
    return this.acquirePromptEditLease(input).then((lease) => ({
      ...lease,
      ownerClientId: trustedOwnerClientId,
    }));
  }

  override renewPromptEditLeaseForOwner(
    input: Parameters<UiBackendClient["renewPromptEditLease"]>[0],
    trustedOwnerClientId: string,
  ): ReturnType<UiBackendClient["renewPromptEditLease"]> {
    this.trustedQueueOwners.push(trustedOwnerClientId);
    return this.renewPromptEditLease(input).then((lease) => ({
      ...lease,
      ownerClientId: trustedOwnerClientId,
    }));
  }

  override releasePromptEditLease(
    input: Parameters<UiBackendClient["releasePromptEditLease"]>[0],
  ): ReturnType<UiBackendClient["releasePromptEditLease"]> {
    if (this.prompt?.promptId !== input.promptId) {
      return Promise.reject(new Error("prompt not found"));
    }
    return Promise.resolve(this.prompt);
  }

  override editQueuedPromptForOwner(
    input: Parameters<UiBackendClient["editQueuedPrompt"]>[0],
    trustedOwnerClientId: string,
  ): ReturnType<UiBackendClient["editQueuedPrompt"]> {
    this.trustedQueueOwners.push(trustedOwnerClientId);
    return this.editQueuedPrompt(input);
  }

  override cancelQueuedPromptForOwner(
    input: Parameters<UiBackendClient["cancelQueuedPrompt"]>[0],
    trustedOwnerClientId: string,
  ): ReturnType<UiBackendClient["cancelQueuedPrompt"]> {
    this.trustedQueueOwners.push(trustedOwnerClientId);
    return this.cancelQueuedPrompt(input);
  }

  override releasePromptEditLeaseForOwner(
    input: Parameters<UiBackendClient["releasePromptEditLease"]>[0],
    trustedOwnerClientId: string,
  ): ReturnType<UiBackendClient["releasePromptEditLease"]> {
    this.trustedQueueOwners.push(trustedOwnerClientId);
    return this.releasePromptEditLease(input);
  }

  override waitForPrompt(
    _promptId: string,
    options?: Parameters<UiBackendClient["waitForPrompt"]>[1],
  ): ReturnType<UiBackendClient["waitForPrompt"]> {
    if (this.completedPrompt) {
      return Promise.resolve({ prompt: this.completedPrompt });
    }
    this.lastWaitSignal = options?.signal;
    return new Promise((resolve, reject) => {
      this.resolveCompletion = resolve;
      const signal = options?.signal;
      if (!signal) return;
      const abort = (): void => {
        this.waitAbortObserved = true;
        reject(new DOMException("The prompt wait was aborted", "AbortError"));
      };
      if (signal.aborted) {
        abort();
        return;
      }
      signal.addEventListener("abort", abort, { once: true });
    });
  }
}

function createApp(
  backend: Parameters<
    typeof createDaemonServerApp
  >[0]["backend"] = new FakeBackend(),
  options: Partial<Parameters<typeof createDaemonServerApp>[0]> = {},
): ReturnType<typeof createDaemonServerApp> {
  return createDaemonServerApp({
    authToken,
    backend,
    packageVersion: "0.1.5-test",
    ...options,
  });
}

function authHeaders(): Record<string, string> {
  return { authorization: daemonAuthHeader(authToken) };
}

async function readSseData(response: Response): Promise<unknown> {
  const reader = response.body?.getReader() as
    | ReadableStreamDefaultReader<Uint8Array>
    | undefined;
  if (!reader) {
    throw new Error("missing response body");
  }
  const decoder = new TextDecoder();
  let buffer = "";
  for (;;) {
    const boundary = buffer.indexOf("\n\n");
    if (boundary >= 0) {
      const frame = buffer.slice(0, boundary);
      const data = frame
        .split("\n")
        .find((line) => line.startsWith("data: "))
        ?.slice("data: ".length);
      if (!data) {
        throw new Error(`SSE frame missing data: ${frame}`);
      }
      await reader.cancel();
      return JSON.parse(data) as unknown;
    }
    const chunk = await reader.read();
    if (chunk.done) {
      throw new Error("SSE stream ended before an event arrived");
    }
    buffer += decoder.decode(chunk.value, { stream: true });
  }
}

describe("createDaemonServerApp", () => {
  it("serves authenticated health checks", async () => {
    const handle = createApp();
    await handle.start();
    try {
      const response = await handle.app.request("/api/health", {
        headers: authHeaders(),
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        ok: true,
        packageVersion: "0.1.5-test",
      });
    } finally {
      await handle.dispose();
    }
  });

  it("requires a configured auth token", () => {
    expect(() =>
      createDaemonServerApp({
        backend: new FakeBackend(),
        packageVersion: "0.1.5-test",
      }),
    ).toThrow("Daemon auth token is required");
  });

  it("requires a finite non-negative disconnect retention window", () => {
    expect(() =>
      createDaemonServerApp({
        authToken,
        backend: new FakeBackend(),
        clientDisconnectRetentionMs: -1,
        packageVersion: "0.1.5-test",
      }),
    ).toThrow(
      "clientDisconnectRetentionMs must be a non-negative finite number",
    );

    expect(() =>
      createDaemonServerApp({
        authToken,
        backend: new FakeBackend(),
        clientDisconnectRetentionMs: Number.POSITIVE_INFINITY,
        packageVersion: "0.1.5-test",
      }),
    ).toThrow(
      "clientDisconnectRetentionMs must be a non-negative finite number",
    );
  });

  it("rejects requests when auth headers are missing", async () => {
    const handle = createApp();
    await handle.start();
    try {
      const missingHeader = await handle.app.request("/api/health");
      expect(missingHeader.status).toBe(401);
    } finally {
      await handle.dispose();
    }
  });

  it("preserves jsonrpc success response shape", async () => {
    const snapshot = {
      ...emptySnapshot(),
      activeSessionId: "session_1",
      sessions: [
        {
          createdAt: timestamp,
          id: "session_1",
          messages: [],
          title: "Session",
          updatedAt: timestamp,
        },
      ],
    } satisfies UiSnapshot;
    const handle = createApp(new FakeBackend(snapshot));
    await handle.start();
    try {
      const response = await handle.app.request("/api/rpc", {
        body: JSON.stringify({
          clientId: "client_1",
          id: "rpc_1",
          method: "getSnapshot",
          params: [],
        }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
        },
        method: "POST",
      });

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({
        id: "rpc_1",
        ok: true,
        result: snapshot,
      });
    } finally {
      await handle.dispose();
    }
  });

  it.each(["REST", "JSON-RPC"])(
    "handles optional compaction instructions over %s",
    async (transport) => {
      const backend = new FakeBackend();
      const handle = createApp(backend);
      const clientId = "client_compact";
      const sessionId = "session_1";
      const instructions = "  Keep context details\n and exact paths  ";
      const headers = { ...authHeaders(), "content-type": "application/json" };
      await handle.start();
      try {
        await handle.app.request("/v1/clients", {
          body: JSON.stringify({ clientId }),
          headers,
          method: "POST",
        });
        const path =
          transport === "REST"
            ? `/v1/sessions/${sessionId}/compact`
            : "/api/rpc";
        const request = (
          body: string | undefined,
        ): ReturnType<typeof handle.app.request> =>
          handle.app.request(path, {
            body,
            headers: { ...headers, "x-ohbaby-client-id": clientId },
            method: "POST",
          });
        for (const options of [
          { force: true, instructions },
          { force: false, instructions: 123 },
          undefined,
        ]) {
          const body =
            transport === "REST"
              ? options === undefined
                ? undefined
                : JSON.stringify(options)
              : JSON.stringify({
                  clientId,
                  id: "compact",
                  method: "compactSession",
                  params: [{ ...options, sessionId }],
                });
          const response = await request(body);
          expect(response.status).toBe(200);
          await expect(response.json()).resolves.toMatchObject({ ok: true });
        }
        expect((await request("{")).status).toBe(400);
        const oversized = "x".repeat(MAX_REQUEST_BODY_BYTES + 1);
        expect((await request(oversized)).status).toBe(413);

        expect(backend.compactOptions).toEqual([
          {
            force: true,
            instructions,
            sessionId,
            signal: expect.any(AbortSignal) as AbortSignal,
          },
          {
            force: false,
            sessionId,
            signal: expect.any(AbortSignal) as AbortSignal,
          },
          { sessionId, signal: expect.any(AbortSignal) as AbortSignal },
        ]);
      } finally {
        await handle.dispose();
      }
    },
  );

  it("preserves and validates naming source at the JSON-RPC submission boundary", async () => {
    const backend = new FakeBackend();
    const handle = createApp(backend);
    await handle.start();
    const headers = { ...authHeaders(), "content-type": "application/json" };
    await handle.app.request("/v1/clients", {
      method: "POST",
      headers,
      body: JSON.stringify({ clientId: "naming-rpc" }),
    });
    const namingSource = { skillName: "review", request: "Review recovery" };
    const submit = (source: unknown): ReturnType<typeof handle.app.request> =>
      handle.app.request("/api/rpc", {
        method: "POST",
        headers,
        body: JSON.stringify({
          clientId: "naming-rpc",
          id: "naming",
          method: "submitPromptAccepted",
          params: [
            "expanded skill",
            {
              sessionId: "session_1",
              clientRequestId: "naming-request",
              namingSource: source,
            },
          ],
        }),
      });
    try {
      expect(await (await submit(namingSource)).json()).toMatchObject({
        ok: true,
      });
      expect(backend.submitted[0]?.options?.namingSource).toEqual(namingSource);
      for (const invalid of [
        null,
        { skillName: "review" },
        { skillName: 42, request: "task" },
      ])
        expect(await (await submit(invalid)).json()).toMatchObject({
          ok: false,
        });
      expect(backend.submitted).toHaveLength(1);
    } finally {
      await handle.dispose();
    }
  });

  it("records one JSON-RPC primitive with transport correlation", async () => {
    const records: UiCommandRecord[] = [];
    const handle = createApp(new FakeBackend(), {
      commandRecorder: { record: (record) => records.push(record) },
    });
    await handle.start();
    await handle.app.request("/v1/clients", {
      method: "POST",
      headers: { ...authHeaders(), "content-type": "application/json" },
      body: JSON.stringify({ clientId: "client_rpc" }),
    });
    try {
      const response = await handle.app.request("/api/rpc", {
        body: JSON.stringify({
          clientId: "client_rpc",
          id: "rpc_submit_1",
          method: "submitPromptAccepted",
          params: [
            "private prompt",
            { clientRequestId: "request_1", sessionId: "session_1" },
          ],
        }),
        headers: { ...authHeaders(), "content-type": "application/json" },
        method: "POST",
      });

      expect(response.status).toBe(200);
      expect(records).toMatchObject([
        {
          correlation: {
            clientId: "client_rpc",
            clientRequestId: "request_1",
            sessionId: "session_1",
            transportRequestId: "rpc_submit_1",
          },
          entryPoint: "server-rpc",
          method: "submitPromptAccepted",
          phase: "started",
        },
        {
          correlation: {
            clientId: "client_rpc",
            promptId: "prompt_fake_1",
            transportRequestId: "rpc_submit_1",
          },
          entryPoint: "server-rpc",
          method: "submitPromptAccepted",
          outcome: { kind: "returned" },
          phase: "completed",
        },
      ]);
      expect(JSON.stringify(records)).not.toContain("private prompt");
    } finally {
      await handle.dispose();
    }
  });

  it("records a REST prompt exactly once at the server boundary with a raw Agent backend", async () => {
    const rawBackend = createInProcessUiBackendClient({
      initialSnapshot: {
        ...emptySnapshot(),
        activeSessionId: "session_1",
        sessions: [
          {
            createdAt: timestamp,
            id: "session_1",
            messages: [],
            title: "Session",
            updatedAt: timestamp,
          },
        ],
      },
      llmClient: createOneShotLlmClient("done"),
      now: () => new Date(timestamp),
    });
    const records: UiCommandRecord[] = [];
    const handle = createApp(rawBackend, {
      commandRecorder: { record: (record) => records.push(record) },
    });
    await handle.start();
    try {
      await handle.app.request("/v1/clients", {
        body: JSON.stringify({
          clientId: "client_web",
          startupIntent: { resumeSessionId: "session_1" },
        }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
        },
        method: "POST",
      });
      const response = await handle.app.request("/v1/prompts", {
        body: JSON.stringify({
          clientRequestId: "request_1",
          sessionId: "session_1",
          text: "private prompt",
        }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
          "x-ohbaby-client-id": "client_web",
        },
        method: "POST",
      });

      expect(response.status).toBe(202);
      const body = (await response.json()) as { readonly promptId: string };
      await expect(
        rawBackend.waitForPrompt(body.promptId),
      ).resolves.toMatchObject({ prompt: { status: "succeeded" } });
      expect(records).toHaveLength(2);
      expect(
        records.map((record) => [
          record.entryPoint,
          record.method,
          record.phase,
        ]),
      ).toEqual([
        ["server-rest", "submitPromptAccepted", "started"],
        ["server-rest", "submitPromptAccepted", "completed"],
      ]);
      expect(records[0]?.operationId).toBe(records[1]?.operationId);
      expect(records[1]).toMatchObject({
        correlation: {
          clientId: "client_web",
          clientRequestId: "request_1",
          promptId: body.promptId,
          sessionId: "session_1",
        },
        outcome: { kind: "returned" },
      });
      expect(JSON.stringify(records)).not.toContain("private prompt");
    } finally {
      await handle.dispose();
      await rawBackend.dispose();
    }
  });

  it.each([
    ["production", undefined],
    ["production", false],
    ["test", undefined],
    ["test", false],
    ["development", undefined],
    ["development", false],
  ] as const)(
    "keeps the default Server app off terminal streams with NODE_ENV=%s and commandRecorder=%s",
    async (nodeEnv, commandRecorder) => {
      vi.stubEnv("NODE_ENV", nodeEnv);
      const stdout = vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);
      const stderr = vi
        .spyOn(process.stderr, "write")
        .mockImplementation(() => true);
      const handle = createApp(
        new FakeBackend(),
        commandRecorder === false ? { commandRecorder } : {},
      );
      let stderrOutput = "";
      let stdoutOutput = "";
      await handle.start();
      await handle.app.request("/v1/clients", {
        method: "POST",
        headers: { ...authHeaders(), "content-type": "application/json" },
        body: JSON.stringify({ clientId: "client_rpc" }),
      });
      try {
        const response = await handle.app.request("/api/rpc", {
          body: JSON.stringify({
            clientId: "client_rpc",
            id: "rpc_default_silent",
            method: "submitPromptAccepted",
            params: ["private prompt", { clientRequestId: "request_1" }],
          }),
          headers: { ...authHeaders(), "content-type": "application/json" },
          method: "POST",
        });

        expect(response.status).toBe(200);
      } finally {
        await handle.dispose();
        stdoutOutput = stdout.mock.calls.flat().join("\n");
        stderrOutput = stderr.mock.calls.flat().join("\n");
        stdout.mockRestore();
        stderr.mockRestore();
        vi.unstubAllEnvs();
      }
      expect(stdoutOutput).not.toContain("ui.command.");
      expect(stderrOutput).not.toContain("ui.command.");
    },
  );

  it("leaves an injected recorder lifecycle with its caller", async () => {
    const recorder = {
      flush: vi.fn(() => Promise.resolve()),
      record: vi.fn(),
    };
    const handle = createApp(new FakeBackend(), {
      commandRecorder: recorder,
    });
    await handle.start();
    try {
      const response = await handle.app.request("/api/rpc", {
        body: JSON.stringify({
          clientId: "client_rpc",
          id: "rpc_external_recorder",
          method: "executeCommand",
          params: [
            {
              argv: [],
              clientInvocationId: "invoke_external_recorder",
              commandId: "status",
              path: ["status"],
              raw: "/status",
              rawArgs: "",
              surface: "web",
            },
          ],
        }),
        headers: { ...authHeaders(), "content-type": "application/json" },
        method: "POST",
      });
      expect(response.status).toBe(200);
    } finally {
      await handle.dispose();
    }

    expect(recorder.record).toHaveBeenCalledTimes(2);
    expect(recorder.flush).not.toHaveBeenCalled();
  });

  it("keeps REST and RPC writes successful and terminal-silent when the recorder fails", async () => {
    const stdout = vi
      .spyOn(process.stdout, "write")
      .mockImplementation(() => true);
    const stderr = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(() => true);
    const recorderError = new Error("recorder unavailable");
    recorderError.name = "secret-recorder-name";
    const handle = createApp(new FakeBackend(), {
      commandRecorder: {
        record(): never {
          throw recorderError;
        },
      },
    });
    await handle.start();
    await handle.app.request("/v1/clients", {
      method: "POST",
      headers: { ...authHeaders(), "content-type": "application/json" },
      body: JSON.stringify({ clientId: "client_rpc" }),
    });
    try {
      const rpc = await handle.app.request("/api/rpc", {
        body: JSON.stringify({
          clientId: "client_rpc",
          id: "rpc_fail_open",
          method: "submitPromptAccepted",
          params: ["private prompt", { clientRequestId: "request_1" }],
        }),
        headers: { ...authHeaders(), "content-type": "application/json" },
        method: "POST",
      });
      expect(rpc.status).toBe(200);

      const registered = await handle.app.request("/v1/clients", {
        body: JSON.stringify({
          clientId: "client_web",
          startupIntent: { resumeSessionId: "session_1" },
        }),
        headers: { ...authHeaders(), "content-type": "application/json" },
        method: "POST",
      });
      const context = await registered.json();
      const rest = await handle.app.request("/v1/permission", {
        body: JSON.stringify({
          sessionId: "session_1",
          context,
          level: "full-access",
          mode: "plan",
        }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
          "x-ohbaby-client-id": "client_web",
        },
        method: "PATCH",
      });
      expect(rest.status).toBe(200);
      expect(stdout.mock.calls.flat().join("\n")).not.toContain("ui.command.");
      expect(stderr.mock.calls.flat().join("\n")).not.toContain("ui.command.");
    } finally {
      await handle.dispose();
      stdout.mockRestore();
      stderr.mockRestore();
    }
  });

  it("allows only the owning RPC client to claim an interaction response", async () => {
    const backend = new FakeBackend();
    backend.executeCommand = (
      invocation,
    ): ReturnType<UiBackendClient["executeCommand"]> => {
      backend.emit({
        command: {
          clientInvocationId: "invoke_1",
          commandId: "status",
          commandRunId: "command_1",
          path: ["status"],
          surface: "web",
        },
        timestamp: Date.parse(timestamp),
        type: "command.started",
      });
      backend.emit({
        request: {
          clientInvocationId: "invoke_1",
          commandRunId: "command_1",
          interactionId: "interaction_1",
          kind: "confirm",
          subject: "permission",
        },
        timestamp: Date.parse(timestamp),
        type: "interaction.requested",
      });
      return Promise.resolve({
        status: "completed",
        commandRunId: "command_1",
        clientInvocationId: invocation.clientInvocationId,
        outputCount: 0,
        eventCount: 0,
      });
    };
    const records: UiCommandRecord[] = [];
    const handle = createApp(backend, {
      commandRecorder: { record: (record) => records.push(record) },
    });
    await handle.start();
    const rpc = (
      clientId: string,
      id: string,
      method: string,
      params: readonly unknown[],
    ): Promise<Response> =>
      Promise.resolve(
        handle.app.request("/api/rpc", {
          body: JSON.stringify({ clientId, id, method, params }),
          headers: { ...authHeaders(), "content-type": "application/json" },
          method: "POST",
        }),
      );
    try {
      await rpc("client_a", "rpc_execute", "executeCommand", [
        {
          argv: [],
          clientInvocationId: "invoke_1",
          commandId: "status",
          path: ["status"],
          raw: "/status",
          rawArgs: "",
          surface: "web",
        },
      ]);

      const unknown = await rpc(
        "client_a",
        "rpc_unknown",
        "respondInteraction",
        ["interaction_missing", { kind: "accepted", value: true }],
      );
      expect(unknown.status).toBe(403);
      const foreign = await rpc(
        "client_b",
        "rpc_foreign",
        "respondInteraction",
        ["interaction_1", { kind: "accepted", value: true }],
      );
      expect(foreign.status).toBe(403);
      expect(
        records.filter((record) => record.method === "respondInteraction"),
      ).toEqual([]);

      const [first, duplicate] = await Promise.all([
        rpc("client_a", "rpc_first", "respondInteraction", [
          "interaction_1",
          { kind: "accepted", value: true },
        ]),
        rpc("client_a", "rpc_duplicate", "respondInteraction", [
          "interaction_1",
          { kind: "accepted", value: true },
        ]),
      ]);

      expect([first.status, duplicate.status].sort()).toEqual([200, 403]);
      expect(backend.interactionResponses).toEqual([
        {
          interactionId: "interaction_1",
          response: { kind: "accepted", value: true },
        },
      ]);
      expect(
        records.filter((record) => record.method === "respondInteraction"),
      ).toMatchObject([
        { phase: "started" },
        { outcome: { kind: "returned" }, phase: "completed" },
      ]);
    } finally {
      await handle.dispose();
    }
  });

  it("releases an interaction claim only after a known validation failure", async () => {
    const backend = new FakeBackend();
    backend.executeCommand = (
      invocation,
    ): ReturnType<UiBackendClient["executeCommand"]> => {
      backend.emit({
        command: {
          clientInvocationId: "invoke_1",
          commandId: "status",
          commandRunId: "command_1",
          path: ["status"],
          surface: "web",
        },
        timestamp: Date.parse(timestamp),
        type: "command.started",
      });
      backend.emit({
        request: {
          clientInvocationId: "invoke_1",
          commandRunId: "command_1",
          interactionId: "interaction_1",
          kind: "confirm",
          subject: "permission",
        },
        timestamp: Date.parse(timestamp),
        type: "interaction.requested",
      });
      backend.emit({
        request: {
          clientInvocationId: "invoke_1",
          commandRunId: "command_1",
          interactionId: "interaction_2",
          kind: "confirm",
          subject: "permission",
        },
        timestamp: Date.parse(timestamp),
        type: "interaction.requested",
      });
      return Promise.resolve({
        status: "completed",
        commandRunId: "command_1",
        clientInvocationId: invocation.clientInvocationId,
        outputCount: 0,
        eventCount: 0,
      });
    };
    const handle = createApp(backend);
    await handle.start();
    const rpc = (
      id: string,
      interactionId = "interaction_1",
    ): Promise<Response> =>
      Promise.resolve(
        handle.app.request("/api/rpc", {
          body: JSON.stringify({
            clientId: "client_a",
            id,
            method: "respondInteraction",
            params: [interactionId, { kind: "accepted" }],
          }),
          headers: { ...authHeaders(), "content-type": "application/json" },
          method: "POST",
        }),
      );
    try {
      await handle.app.request("/api/rpc", {
        body: JSON.stringify({
          clientId: "client_a",
          id: "rpc_execute",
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
        }),
        headers: { ...authHeaders(), "content-type": "application/json" },
        method: "POST",
      });

      backend.interactionError = Object.assign(new Error("invalid response"), {
        code: "INVALID_INTERACTION_RESPONSE",
      });

      expect((await rpc("rpc_invalid")).status).toBe(500);
      backend.interactionError = undefined;
      expect((await rpc("rpc_retry")).status).toBe(200);

      backend.interactionError = new Error("unknown consumption state");
      expect((await rpc("rpc_unknown_failure", "interaction_2")).status).toBe(
        500,
      );
      backend.interactionError = undefined;
      expect((await rpc("rpc_unsafe_retry", "interaction_2")).status).toBe(403);
      expect(backend.interactionResponses).toHaveLength(3);
    } finally {
      await handle.dispose();
    }
  });

  it("serves the compatible SSE hello event", async () => {
    const onClientConnected = vi.fn();
    const onClientDisconnected = vi.fn();
    const handle = createDaemonServerApp({
      authToken,
      backend: new FakeBackend(),
      onClientConnected,
      onClientDisconnected,
      packageVersion: "0.1.5-test",
    });
    await handle.start();
    await handle.app.request("/v1/clients", {
      method: "POST",
      headers: { ...authHeaders(), "content-type": "application/json" },
      body: JSON.stringify({ clientId: "client_a" }),
    });
    try {
      const response = await handle.app.request(
        "/api/events?clientId=client_a",
        {
          headers: authHeaders(),
        },
      );

      expect(response.status).toBe(200);
      await expect(readSseData(response)).resolves.toMatchObject({
        clientId: "client_a",
        type: "hello",
      });
      expect(onClientConnected).toHaveBeenCalledWith("client_a");
    } finally {
      await handle.dispose();
    }
  });

  it("serves an OpenAPI document for web clients", async () => {
    const handle = createApp();
    await handle.start();
    try {
      const response = await handle.app.request("/doc");

      expect(response.status).toBe(200);
      const body = (await response.json()) as {
        readonly openapi: string;
        readonly paths: Record<string, unknown>;
        readonly components: {
          readonly schemas: Record<
            string,
            {
              readonly required?: readonly string[];
              readonly properties: Record<string, unknown>;
            }
          >;
        };
      };
      expect(body.openapi).toBe("3.1.0");
      const numericView = body.components.schemas.CurrentModelConfig;
      expect(numericView.properties.detectedMaxOutputTokens).toEqual({
        type: "integer",
        minimum: 1,
      });
      expect(numericView.required).not.toContain("detectedMaxOutputTokens");
      expect(body.paths["/v1/model/context-window-probe"]).toMatchObject({
        post: {
          responses: {
            "200": {
              content: {
                "application/json": {
                  schema: {
                    properties: {
                      probe: {
                        required: [
                          "contextWindowTokens",
                          "contextWindowSource",
                        ],
                        properties: {
                          maxOutputTokens: { type: "integer", minimum: 1 },
                        },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      });
      expect(Object.keys(body.paths)).toEqual(
        expect.arrayContaining([
          "/v1/clients",
          "/v1/commands",
          "/v1/events",
          "/v1/prompts",
          "/v1/sessions",
          "/v1/sessions/{id}/select",
          "/v1/snapshot",
        ]),
      );

      expect(body.paths["/v1/sessions/{id}/compact"]).toMatchObject({
        post: {
          requestBody: {
            required: false,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  properties: {
                    force: { type: "boolean" },
                    instructions: { type: "string" },
                  },
                },
              },
            },
          },
        },
      });
      // The object itself and both fields can be omitted.
      expect(body.paths["/v1/sessions/{id}/compact"]).not.toHaveProperty([
        "post",
        "requestBody",
        "content",
        "application/json",
        "schema",
        "required",
      ]);

      const globalRoutes = {
        "/v1/settings/about": ["get"],
        "/v1/settings/search": ["get", "put"],
        "/v1/settings/history": ["get", "put"],
        "/v1/settings/mcp/servers": ["get"],
        "/v1/settings/mcp/servers/{name}": ["put", "delete"],
        "/v1/settings/models": ["get"],
        "/v1/settings/models/profiles": ["post"],
        "/v1/settings/models/profiles/{id}": ["patch", "delete"],
        "/v1/settings/models/providers/{providerId}": ["delete"],
        "/v1/settings/models/active": ["post"],
        "/v1/settings/models/subagent": ["post"],
        "/v1/settings/models/probe": ["post"],
      };
      const instanceRoutes = {
        "/v1/settings/mcp/status": ["get"],
        "/v1/settings/mcp/reconnect": ["post"],
        "/v1/settings/skills": ["get"],
        "/v1/settings/agents": ["get"],
      };
      for (const [path, methods] of Object.entries({
        ...globalRoutes,
        ...instanceRoutes,
      })) {
        for (const method of methods) {
          const operation = (
            body.paths[path] as
              | Record<
                  string,
                  { parameters?: { name: string; required?: boolean }[] }
                >
              | undefined
          )?.[method];
          expect(operation, `${method} ${path}`).toMatchObject({
            security: [{ daemonBearer: [] }],
            responses: {
              "200": {
                content: {
                  "application/json": { schema: expect.any(Object) as unknown },
                },
              },
              "401": expect.any(Object) as unknown,
              "500": expect.any(Object) as unknown,
            },
          });
          const header = operation?.parameters?.find(
            (parameter) => parameter.name === "x-ohbaby-directory",
          );
          if (path in instanceRoutes)
            expect(header).toMatchObject({ required: true });
          else expect(header).toBeUndefined();
        }
      }
      expect(body).toMatchObject({
        components: {
          securitySchemes: { daemonBearer: { type: "http", scheme: "bearer" } },
          schemas: {
            SettingsModelCreate: {
              required: ["provider", "model", "baseUrl", "interfaceProvider"],
              properties: {
                apiKey: { type: "string", writeOnly: true },
                apiKeyEnv: { type: ["string", "null"] },
              },
            },
            SettingsModelPatch: {
              properties: { label: { type: ["string", "null"] } },
            },
            SettingsModelSubagentSelect: {
              required: ["id"],
              properties: {
                id: { type: ["string", "null"] },
                reasoning: { $ref: "#/components/schemas/ReasoningConfig" },
              },
            },
            SettingsModelsResponse: {
              required: expect.arrayContaining(["subagent"]) as unknown,
            },
            SettingsModelProbeResponse: {
              properties: {
                reasoning: {
                  $ref: "#/components/schemas/ReasoningCapabilityView",
                },
              },
            },
            SettingsModel: {
              properties: { apiKeyConfigured: { type: "boolean" } },
            },
          },
        },
      });
      expect(body.paths["/v1/settings/models/probe"]).toMatchObject({
        post: {
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/SettingsModelTarget" },
              },
            },
          },
          responses: {
            "400": expect.any(Object) as unknown,
            "404": expect.any(Object) as unknown,
            "413": expect.any(Object) as unknown,
          },
        },
      });
      expect(
        body.paths["/v1/settings/models/providers/{providerId}"],
      ).toMatchObject({
        delete: {
          parameters: [{ name: "providerId", in: "path", required: true }],
        },
      });
      expect(body.paths["/v1/settings/mcp/servers/{name}"]).toMatchObject({
        put: { parameters: [{ name: "name", in: "path", required: true }] },
      });
      for (const name of [
        "SettingsMcpServerUpdate",
        "SettingsGlobalMcpServer",
      ]) {
        const schema = body.components.schemas[name];
        expect(schema.properties.protocol).toMatchObject({
          type: "string",
          enum: ["auto", "2026-07-28", "legacy"],
        });
        expect(schema.required ?? []).not.toContain("protocol");
        expect(schema.properties.protocol).not.toHaveProperty("default");
      }
      expect(body.paths["/v1/settings/mcp/reconnect"]).toMatchObject({
        post: {
          responses: {
            "409": expect.any(Object) as unknown,
            "503": expect.any(Object) as unknown,
          },
        },
      });
    } finally {
      await handle.dispose();
    }
  });

  it("registers a web client and returns a projected snapshot with seqNum", async () => {
    const snapshot = {
      ...emptySnapshot(),
      activeSessionId: "session_1",
      sessions: [
        {
          createdAt: timestamp,
          id: "session_1",
          messages: [],
          title: "Session",
          updatedAt: timestamp,
        },
      ],
    } satisfies UiSnapshot;
    const handle = createApp(new FakeBackend(snapshot));
    await handle.start();
    try {
      const clientResponse = await handle.app.request("/v1/clients", {
        body: JSON.stringify({
          clientId: "client_web",
          startupIntent: { resumeSessionId: "session_1" },
        }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
        },
        method: "POST",
      });

      expect(clientResponse.status).toBe(200);
      await expect(clientResponse.json()).resolves.toMatchObject({
        clientId: "client_web",
        ok: true,
      });

      const snapshotResponse = await handle.app.request("/v1/snapshot", {
        headers: {
          ...authHeaders(),
          "x-ohbaby-client-id": "client_web",
        },
      });

      expect(snapshotResponse.status).toBe(200);
      await expect(snapshotResponse.json()).resolves.toMatchObject({
        ok: true,
        seqNum: 0,
        snapshot: {
          activeSessionId: "session_1",
          sessions: [{ id: "session_1" }],
        },
      });
    } finally {
      await handle.dispose();
    }
  });

  it("rejects unregistered web clients before exposing a snapshot", async () => {
    const handle = createApp();
    await handle.start();
    try {
      const response = await handle.app.request("/v1/snapshot", {
        headers: {
          ...authHeaders(),
          "x-ohbaby-client-id": "client_unknown",
        },
      });

      expect(response.status).toBe(409);
      await expect(response.json()).resolves.toMatchObject({
        error: { message: "client is not registered" },
        ok: false,
      });
    } finally {
      await handle.dispose();
    }
  });

  it("uses the post-snapshot event sequence as the web snapshot baseline", async () => {
    const backend = new FakeBackend(emptySnapshot());
    let getSnapshotCalls = 0;
    backend.onGetSnapshot = (): void => {
      getSnapshotCalls += 1;
      if (getSnapshotCalls === 1) {
        backend.emit(sessionUpdated());
      }
    };
    const handle = createApp(backend);
    await handle.start();
    try {
      await handle.app.request("/v1/clients", {
        body: JSON.stringify({ clientId: "client_web" }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
        },
        method: "POST",
      });
      const response = await handle.app.request("/v1/snapshot", {
        headers: {
          ...authHeaders(),
          "x-ohbaby-client-id": "client_web",
        },
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        seqNum: 1,
      });
    } finally {
      await handle.dispose();
    }
  });

  it("updates daemon permission state for registered web clients", async () => {
    const backend = new FakeBackend();
    const records: UiCommandRecord[] = [];
    const handle = createApp(backend, {
      commandRecorder: { record: (record) => records.push(record) },
    });
    await handle.start();
    try {
      const registered = await handle.app.request("/v1/clients", {
        body: JSON.stringify({
          clientId: "client_web",
          startupIntent: { resumeSessionId: "session_1" },
        }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
        },
        method: "POST",
      });
      const context = await registered.json();
      const response = await handle.app.request("/v1/permission", {
        body: JSON.stringify({
          sessionId: "session_1",
          context,
          level: "full-access",
          mode: "plan",
        }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
          "x-ohbaby-client-id": "client_web",
        },
        method: "PATCH",
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        ok: true,
        permission: {
          level: "full-access",
          mode: "plan",
          sessionRules: [],
        },
      });
      expect(records).toMatchObject([
        {
          correlation: { clientId: "client_web" },
          entryPoint: "server-rest",
          method: "setPermission",
          phase: "started",
        },
        {
          correlation: { clientId: "client_web" },
          entryPoint: "server-rest",
          method: "setPermission",
          outcome: { kind: "returned" },
          phase: "completed",
        },
      ]);
    } finally {
      await handle.dispose();
    }
  });

  it("lists and executes slash skills in each client's session on a shared instance", async () => {
    const root = await mkdtemp(join(tmpdir(), "ohbaby-session-skills-"));
    const project = join(root, "project");
    const home = join(root, "profile");
    vi.stubEnv("OHBABY_HOME", home);
    for (const [base, name, invocable] of [
      [home, "global-review", true],
      [join(project, ".ohbaby"), "global-review", false],
      [join(project, ".ohbaby"), "project-review", true],
    ] as const) {
      const dir = join(base, "skills", name);
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, "SKILL.md"),
        [
          "---",
          `name: ${name}`,
          `description: ${name}`,
          `user-invocable: ${String(invocable)}`,
          "---",
          "Review the text.",
        ].join("\n"),
      );
    }
    const backend = createPersistentUiBackendClient({
      workdir: project,
      dbPath: join(root, "agent.db"),
      llmClient: createOneShotLlmClient("done"),
    });
    const server = createDaemonHttpServer({
      backend,
      host: "127.0.0.1",
      port: 0,
      authToken,
    });
    try {
      await server.start();
      const detached = await backend.createSession();
      await commitSessionWorkspaceMove(
        planSessionWorkspaceMove(detached.id, null),
      );
      const bound = await backend.createSession();
      expect(detached.id).not.toBe(bound.id);
      for (const [session, allowed, hidden] of [
        [detached, "global-review", "project-review"],
        [bound, "project-review", "global-review"],
      ] as const) {
        const clientId = "web-" + session.id;
        const request = (route: string, body?: unknown): Promise<Response> =>
          fetch(`http://127.0.0.1:${String(server.port)}${route}`, {
            headers: {
              ...authHeaders(),
              "x-ohbaby-client-id": clientId,
              "content-type": "application/json",
            },
            ...(body === undefined
              ? {}
              : { method: "POST", body: JSON.stringify(body) }),
          });
        const registered = await request("/v1/clients", {
          clientId,
          startupIntent: { resumeSessionId: session.id },
        });
        expect(await registered.json()).toMatchObject({
          ok: true,
          rootSessionId: session.id,
        });
        const response = await request("/v1/commands?surface=web");
        const { catalog } = (await response.json()) as {
          catalog: UiSlashCommandCatalog;
        };
        const ids = catalog.commands.map((command) => command.id);
        expect(ids).toContain("skill." + allowed);
        expect(ids).not.toContain("skill." + hidden);
        const tui = createRemoteUiBackendClient({
          port: server.port,
          authToken,
          startupIntent: { resumeSessionId: session.id },
        });
        try {
          const tuiIds = (
            await tui.listCommands({ surface: "tui" })
          ).commands.map((command) => command.id);
          expect(tuiIds).toContain("skill." + allowed);
          expect(tuiIds).not.toContain("skill." + hidden);
        } finally {
          await tui.dispose();
        }
        const invoke = (name: string): Promise<Response> =>
          request("/v1/commands", {
            clientInvocationId: crypto.randomUUID(),
            clientRequestId: crypto.randomUUID(),
            surface: "tui",
            path: [name],
            argv: [],
            raw: "/" + name,
            rawArgs: "",
            commandId: "skill." + name,
          });
        expect((await invoke(hidden)).status).toBe(400);
        const result = await invoke(allowed);
        expect(result.status).toBe(200);
        const { promptReceipt } = (await result.json()) as {
          promptReceipt: UiPromptSubmission;
        };
        expect(promptReceipt.sessionId).toBe(session.id);
        expect(
          (await backend.waitForPrompt(promptReceipt.promptId)).prompt.status,
        ).toBe("succeeded");
      }
    } finally {
      await server.stop();
      await backend.dispose();
      closePersistentUiBackendDatabase();
      vi.unstubAllEnvs();
      await rm(root, { force: true, recursive: true });
    }
  });

  it("lists slash commands for registered web clients", async () => {
    const backend = new FakeBackend();
    backend.commandCatalog = {
      commands: [
        {
          argumentMode: "argv",
          category: "system",
          description: "Show backend status",
          id: "status",
          path: ["status"],
          source: "builtin",
          surfaces: ["tui"],
        },
        {
          acceptsArguments: true,
          argumentMode: "raw",
          category: "skill",
          description: "Use Hansun knowledge base",
          id: "skill.hansun-db",
          path: ["hansun-db"],
          source: "skill",
          surfaces: ["tui"],
        },
        {
          argumentMode: "argv",
          category: "session",
          description: "Browse sessions",
          id: "sessions",
          parentBehavior: "interaction",
          path: ["sessions"],
          source: "builtin",
          surfaces: ["tui"],
        },
        {
          argumentMode: "argv",
          category: "session",
          description: "Compact the current session",
          id: "compact",
          path: ["compact"],
          source: "builtin",
          surfaces: ["tui"],
        },
      ],
      version: "commands-v1",
    };
    const handle = createApp(backend);
    await handle.start();
    try {
      await handle.app.request("/v1/clients", {
        body: JSON.stringify({ clientId: "client_web" }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
        },
        method: "POST",
      });
      const response = await handle.app.request("/v1/commands?surface=tui", {
        headers: {
          ...authHeaders(),
          "x-ohbaby-client-id": "client_web",
        },
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        catalog: {
          commands: [{ id: "status" }],
          version: "commands-v1",
        },
        ok: true,
      });
      expect(backend.listCommandQueries).toEqual([
        { surface: "tui", sessionId: null },
      ]);
    } finally {
      await handle.dispose();
    }
  });

  it("lists web palette commands with structured overlays for registered web clients", async () => {
    const backend = new FakeBackend();
    backend.commandCatalog = {
      commands: [
        {
          argumentMode: "argv",
          category: "system",
          description: "Show backend status",
          id: "status",
          path: ["status"],
          source: "builtin",
          surfaces: ["tui"],
        },
        {
          argumentMode: "structured",
          category: "setup",
          description: "Connect model",
          id: "connect",
          parentBehavior: "interaction",
          path: ["connect"],
          source: "builtin",
          surfaces: ["tui"],
        },
        {
          argumentMode: "structured",
          category: "setup",
          description: "Connect search",
          id: "connect-search",
          parentBehavior: "interaction",
          path: ["connect-search"],
          source: "builtin",
          surfaces: ["tui"],
        },
        {
          argumentMode: "argv",
          category: "session",
          description: "Compact the current session",
          id: "compact",
          path: ["compact"],
          source: "builtin",
          surfaces: ["tui"],
        },
        {
          acceptsArguments: true,
          argumentMode: "raw",
          category: "skill",
          description: "Use Hansun knowledge base",
          id: "skill.hansun-db",
          path: ["hansun-db"],
          source: "skill",
          surfaces: ["tui"],
        },
        {
          argumentMode: "argv",
          category: "session",
          description: "Browse sessions",
          id: "sessions",
          parentBehavior: "interaction",
          path: ["sessions"],
          source: "builtin",
          surfaces: ["tui"],
        },
      ],
      version: "commands-v1",
    };
    const handle = createApp(backend);
    await handle.start();
    try {
      await handle.app.request("/v1/clients", {
        body: JSON.stringify({ clientId: "client_web" }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
        },
        method: "POST",
      });
      const response = await handle.app.request("/v1/commands?surface=web", {
        headers: {
          ...authHeaders(),
          "x-ohbaby-client-id": "client_web",
        },
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({
        catalog: {
          commands: [
            {
              action: "executeCommand",
              executionKind: "passthrough",
              id: "status",
            },
            {
              action: "compactSession",
              executionKind: "overlay",
              id: "compact",
            },
            {
              action: "executeCommand",
              executionKind: "skill",
              id: "skill.hansun-db",
              path: ["hansun-db"],
            },
          ],
          version: "commands-v1",
        },
        ok: true,
      });
      expect(backend.listCommandQueries).toEqual([
        { surface: "tui", sessionId: null },
      ]);
    } finally {
      await handle.dispose();
    }
  });

  it.each([
    {
      method: "GET" as const,
      path: "/v1/commands?surface=tui",
    },
    {
      body: {
        argv: [],
        clientInvocationId: "invoke_status",
        commandId: "status",
        path: ["status"],
        raw: "/status",
        rawArgs: "",
        surface: "tui",
      },
      method: "POST" as const,
      path: "/v1/commands",
    },
  ])(
    "rejects unauthenticated $method command requests",
    async ({ body, method, path }) => {
      const handle = createApp();
      await handle.start();
      try {
        const response = await handle.app.request(path, {
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          headers:
            body === undefined
              ? undefined
              : { "content-type": "application/json" },
          method,
        });

        expect(response.status).toBe(401);
        await expect(response.json()).resolves.toMatchObject({
          error: { message: "Unauthorized" },
          ok: false,
        });
      } finally {
        await handle.dispose();
      }
    },
  );

  it.each([
    {
      method: "GET" as const,
      path: "/v1/commands?surface=tui",
    },
    {
      body: {
        argv: [],
        clientInvocationId: "invoke_status",
        commandId: "status",
        path: ["status"],
        raw: "/status",
        rawArgs: "",
        surface: "tui",
      },
      method: "POST" as const,
      path: "/v1/commands",
    },
  ])(
    "requires a client id for $method command requests",
    async ({ body, method, path }) => {
      const handle = createApp();
      await handle.start();
      try {
        const response = await handle.app.request(path, {
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          headers: {
            ...authHeaders(),
            ...(body === undefined
              ? {}
              : { "content-type": "application/json" }),
          },
          method,
        });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toMatchObject({
          error: { message: "clientId is required" },
          ok: false,
        });
      } finally {
        await handle.dispose();
      }
    },
  );

  it.each([
    {
      method: "GET" as const,
      path: "/v1/commands?surface=tui",
    },
    {
      body: {
        argv: [],
        clientInvocationId: "invoke_status",
        commandId: "status",
        path: ["status"],
        raw: "/status",
        rawArgs: "",
        surface: "tui",
      },
      method: "POST" as const,
      path: "/v1/commands",
    },
  ])(
    "rejects unregistered web clients for $method command requests",
    async ({ body, method, path }) => {
      const handle = createApp();
      await handle.start();
      try {
        const response = await handle.app.request(path, {
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          headers: {
            ...authHeaders(),
            ...(body === undefined
              ? {}
              : { "content-type": "application/json" }),
            "x-ohbaby-client-id": "client_unknown",
          },
          method,
        });

        expect(response.status).toBe(409);
        await expect(response.json()).resolves.toMatchObject({
          error: { message: "client is not registered" },
          ok: false,
        });
      } finally {
        await handle.dispose();
      }
    },
  );

  it("executes slash commands through the client view coordinator", async () => {
    const backend = new FakeBackend();
    const handle = createApp(backend);
    await handle.start();
    try {
      await handle.app.request("/v1/clients", {
        body: JSON.stringify({ clientId: "client_web" }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
        },
        method: "POST",
      });
      const response = await handle.app.request("/v1/commands", {
        body: JSON.stringify({
          argv: [],
          clientInvocationId: "invoke_status",
          commandId: "status",
          path: ["status"],
          raw: "/status",
          rawArgs: "",
          surface: "tui",
        }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
          "x-ohbaby-client-id": "client_web",
        },
        method: "POST",
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ ok: true });
      expect(backend.executedCommands).toEqual([
        {
          argv: [],
          clientInvocationId: "invoke_status",
          commandId: "status",
          path: ["status"],
          raw: "/status",
          rawArgs: "",
          surface: "tui",
        },
      ]);
    } finally {
      await handle.dispose();
    }
  });

  it("executes skill slash commands through the web command route", async () => {
    const backend = new FakeBackend();
    backend.commandCatalog = {
      commands: [
        {
          acceptsArguments: true,
          argumentMode: "raw",
          category: "skill",
          description: "Use Hansun knowledge base",
          id: "skill.hansun-db",
          path: ["hansun-db"],
          source: "skill",
          surfaces: ["tui"],
        },
      ],
      version: "commands-v1",
    };
    const handle = createApp(backend);
    await handle.start();
    try {
      await handle.app.request("/v1/clients", {
        body: JSON.stringify({ clientId: "client_web" }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
        },
        method: "POST",
      });
      const response = await handle.app.request("/v1/commands", {
        body: JSON.stringify({
          argumentMode: "raw",
          argv: ["查", "X"],
          clientInvocationId: "invoke_skill",
          commandId: "skill.hansun-db",
          path: ["hansun-db"],
          raw: "/hansun-db 查 X",
          rawArgs: "查 X",
          surface: "tui",
        }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
          "x-ohbaby-client-id": "client_web",
        },
        method: "POST",
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ ok: true });
      expect(backend.executedCommands).toEqual([
        expect.objectContaining({
          argumentMode: "raw",
          argv: ["查", "X"],
          clientInvocationId: "invoke_skill",
          commandId: "skill.hansun-db",
          path: ["hansun-db"],
          raw: "/hansun-db 查 X",
          rawArgs: "查 X",
          surface: "tui",
        }),
      ]);
    } finally {
      await handle.dispose();
    }
  });

  it("rejects /new through the web slash command passthrough route", async () => {
    const backend = new FakeBackend();
    const handle = createApp(backend);
    await handle.start();
    try {
      await handle.app.request("/v1/clients", {
        body: JSON.stringify({ clientId: "client_web" }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
        },
        method: "POST",
      });
      const response = await handle.app.request("/v1/commands", {
        body: JSON.stringify({
          argv: [],
          clientInvocationId: "invoke_new",
          commandId: "new",
          path: ["new"],
          raw: "/new",
          rawArgs: "",
          surface: "tui",
        }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
          "x-ohbaby-client-id": "client_web",
        },
        method: "POST",
      });

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({
        error: { message: "command is not supported by web passthrough" },
        ok: false,
      });
      expect(backend.executedCommands).toEqual([]);
    } finally {
      await handle.dispose();
    }
  });

  it("creates fresh client-bound sessions and selects an existing root using lightweight APIs", async () => {
    const backend = new FakeBackend();
    const handle = createApp(backend);
    await handle.start();
    const headers = {
      ...authHeaders(),
      "content-type": "application/json",
      "x-ohbaby-client-id": "client_web",
    };
    try {
      await handle.app.request("/v1/clients", {
        method: "POST",
        headers,
        body: JSON.stringify({ clientId: "client_web" }),
      });
      const first = await handle.app.request("/v1/sessions", {
        method: "POST",
        headers,
      });
      expect(await first.json()).toMatchObject({
        ok: true,
        rootSessionId: "session_new_1",
        bindingGeneration: 2,
      });
      const second = await handle.app.request("/v1/sessions", {
        method: "POST",
        headers,
      });
      expect(await second.json()).toMatchObject({
        ok: true,
        rootSessionId: "session_new_2",
        bindingGeneration: 3,
      });
      const selected = await handle.app.request(
        "/v1/sessions/session_2/select",
        { method: "PATCH", headers },
      );
      expect(await selected.json()).toMatchObject({
        ok: true,
        rootSessionId: "session_2",
        bindingGeneration: 4,
      });
      expect(backend.executedCommands).toEqual([]);
    } finally {
      await handle.dispose();
    }
  });

  it("archives sessions for registered web clients through a dedicated REST route", async () => {
    const backend = new FakeBackend();
    const handle = createApp(backend);
    await handle.start();
    try {
      await handle.app.request("/v1/clients", {
        body: JSON.stringify({ clientId: "client_web" }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
        },
        method: "POST",
      });
      const response = await handle.app.request(
        "/v1/sessions/session_2/archive",
        {
          headers: {
            ...authHeaders(),
            "x-ohbaby-client-id": "client_web",
          },
          method: "PATCH",
        },
      );

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ ok: true });
      expect(backend.archivedSessions).toEqual(["session_2"]);
    } finally {
      await handle.dispose();
    }
  });

  it("reports SESSION_RUNNING for archive over both REST and RPC", async () => {
    const backend = new FakeBackend();
    backend.archiveError = new SessionRunBusyError("session_2", ["run"]);
    const handle = createApp(backend);
    await handle.start();
    try {
      await handle.app.request("/v1/clients", {
        method: "POST",
        headers: { ...authHeaders(), "content-type": "application/json" },
        body: JSON.stringify({ clientId: "client_web" }),
      });
      const response = await handle.app.request(
        "/v1/sessions/session_2/archive",
        {
          method: "PATCH",
          headers: { ...authHeaders(), "x-ohbaby-client-id": "client_web" },
        },
      );
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        error: { code: "SESSION_RUNNING" },
      });
      const rpc = await handle.app.request("/api/rpc", {
        method: "POST",
        headers: { ...authHeaders(), "content-type": "application/json" },
        body: JSON.stringify({
          id: "archive",
          clientId: "client_web",
          method: "archiveSession",
          params: [{ sessionId: "session_2" }],
        }),
      });
      expect(rpc.status).toBe(409);
      expect(await rpc.json()).toMatchObject({
        error: { code: "SESSION_RUNNING" },
      });
    } finally {
      await handle.dispose();
    }
  });

  it("returns not found when the archive route targets a missing session", async () => {
    const backend = new FakeBackend();
    backend.archiveError = new Error("Session not found: session_missing");
    const handle = createApp(backend);
    await handle.start();
    try {
      await handle.app.request("/v1/clients", {
        body: JSON.stringify({ clientId: "client_web" }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
        },
        method: "POST",
      });
      const response = await handle.app.request(
        "/v1/sessions/session_missing/archive",
        {
          headers: {
            ...authHeaders(),
            "x-ohbaby-client-id": "client_web",
          },
          method: "PATCH",
        },
      );

      expect(response.status).toBe(404);
      await expect(response.json()).resolves.toMatchObject({
        error: { message: "Session not found: session_missing" },
        ok: false,
      });
      expect(backend.archivedSessions).toEqual([]);
    } finally {
      await handle.dispose();
    }
  });

  it("returns bad request when the archive route rejects the session", async () => {
    const backend = new FakeBackend();
    backend.archiveError = new Error(
      "Cannot archive subagent session: child_1",
    );
    const handle = createApp(backend);
    await handle.start();
    try {
      await handle.app.request("/v1/clients", {
        body: JSON.stringify({ clientId: "client_web" }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
        },
        method: "POST",
      });
      const response = await handle.app.request(
        "/v1/sessions/child_1/archive",
        {
          headers: {
            ...authHeaders(),
            "x-ohbaby-client-id": "client_web",
          },
          method: "PATCH",
        },
      );

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({
        error: { message: "Cannot archive subagent session: child_1" },
        ok: false,
      });
      expect(backend.archivedSessions).toEqual([]);
    } finally {
      await handle.dispose();
    }
  });

  it.each([
    { method: "POST" as const, path: "/v1/sessions" },
    { method: "PATCH" as const, path: "/v1/sessions/session_2/select" },
    { method: "PATCH" as const, path: "/v1/sessions/session_2/archive" },
  ])(
    "rejects unauthenticated $method session route requests",
    async (input) => {
      const handle = createApp();
      await handle.start();
      try {
        const response = await handle.app.request(input.path, {
          method: input.method,
        });

        expect(response.status).toBe(401);
        await expect(response.json()).resolves.toMatchObject({
          error: { message: "Unauthorized" },
          ok: false,
        });
      } finally {
        await handle.dispose();
      }
    },
  );

  it.each([
    { method: "POST" as const, path: "/v1/sessions" },
    { method: "PATCH" as const, path: "/v1/sessions/session_2/select" },
    { method: "PATCH" as const, path: "/v1/sessions/session_2/archive" },
  ])(
    "requires a client id for $method session route requests",
    async (input) => {
      const handle = createApp();
      await handle.start();
      try {
        const response = await handle.app.request(input.path, {
          headers: authHeaders(),
          method: input.method,
        });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toMatchObject({
          error: { message: "clientId is required" },
          ok: false,
        });
      } finally {
        await handle.dispose();
      }
    },
  );

  it.each([
    { method: "POST" as const, path: "/v1/sessions" },
    { method: "PATCH" as const, path: "/v1/sessions/session_2/select" },
    { method: "PATCH" as const, path: "/v1/sessions/session_2/archive" },
  ])(
    "rejects unregistered web clients for $method session route requests",
    async (input) => {
      const handle = createApp();
      await handle.start();
      try {
        const response = await handle.app.request(input.path, {
          headers: {
            ...authHeaders(),
            "x-ohbaby-client-id": "client_unknown",
          },
          method: input.method,
        });

        expect(response.status).toBe(409);
        await expect(response.json()).resolves.toMatchObject({
          error: { message: "client is not registered" },
          ok: false,
        });
      } finally {
        await handle.dispose();
      }
    },
  );

  it("rejects invalid slash command invocations", async () => {
    const handle = createApp();
    await handle.start();
    try {
      await handle.app.request("/v1/clients", {
        body: JSON.stringify({ clientId: "client_web" }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
        },
        method: "POST",
      });

      const response = await handle.app.request("/v1/commands", {
        body: JSON.stringify({ commandId: "status" }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
          "x-ohbaby-client-id": "client_web",
        },
        method: "POST",
      });

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({
        error: { message: "command invocation is invalid" },
        ok: false,
      });
    } finally {
      await handle.dispose();
    }
  });

  it("rejects unsupported web slash commands before execution", async () => {
    const backend = new FakeBackend();
    backend.commandCatalog = {
      commands: [
        {
          argumentMode: "argv",
          category: "session",
          description: "Browse sessions",
          id: "sessions",
          parentBehavior: "interaction",
          path: ["sessions"],
          source: "builtin",
          surfaces: ["tui"],
        },
      ],
      version: "commands-v1",
    };
    const handle = createApp(backend);
    await handle.start();
    try {
      await handle.app.request("/v1/clients", {
        body: JSON.stringify({ clientId: "client_web" }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
        },
        method: "POST",
      });
      const response = await handle.app.request("/v1/commands", {
        body: JSON.stringify({
          argv: [],
          clientInvocationId: "invoke_sessions",
          commandId: "sessions",
          path: ["sessions"],
          raw: "/sessions",
          rawArgs: "",
          surface: "tui",
        }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
          "x-ohbaby-client-id": "client_web",
        },
        method: "POST",
      });

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({
        error: { message: "command is not supported by web passthrough" },
        ok: false,
      });
      expect(backend.executedCommands).toEqual([]);
    } finally {
      await handle.dispose();
    }
  });

  it("rejects spoofed web-safe slash command ids before execution", async () => {
    const backend = new FakeBackend();
    backend.commandCatalog = {
      commands: [
        {
          argumentMode: "argv",
          category: "system",
          description: "Spoofed status",
          id: "status",
          path: ["status"],
          source: "plugin",
          surfaces: ["tui"],
        },
      ],
      version: "commands-v1",
    };
    const handle = createApp(backend);
    await handle.start();
    try {
      await handle.app.request("/v1/clients", {
        body: JSON.stringify({ clientId: "client_web" }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
        },
        method: "POST",
      });
      const response = await handle.app.request("/v1/commands", {
        body: JSON.stringify({
          argv: [],
          clientInvocationId: "invoke_status",
          commandId: "status",
          path: ["status"],
          raw: "/status",
          rawArgs: "",
          surface: "tui",
        }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
          "x-ohbaby-client-id": "client_web",
        },
        method: "POST",
      });

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toMatchObject({
        error: { message: "command is not supported by web passthrough" },
        ok: false,
      });
      expect(backend.executedCommands).toEqual([]);
    } finally {
      await handle.dispose();
    }
  });

  it.each([
    {
      commandId: "connect",
      path: ["connect"],
      raw: "/connect",
    },
    {
      commandId: "connect-search",
      path: ["connect-search"],
      raw: "/connect-search",
    },
    {
      commandId: "compact",
      path: ["compact"],
      raw: "/compact",
    },
  ])(
    "rejects overlay slash command $raw through raw passthrough",
    async (input) => {
      const backend = new FakeBackend();
      backend.commandCatalog = {
        commands: [
          {
            argumentMode: "argv",
            category: "session",
            description: "Compact the current session",
            id: "compact",
            path: ["compact"],
            source: "builtin",
            surfaces: ["tui"],
          },
          {
            argumentMode: "structured",
            category: "setup",
            description: "Connect model",
            id: "connect",
            parentBehavior: "interaction",
            path: ["connect"],
            source: "builtin",
            surfaces: ["tui"],
          },
          {
            argumentMode: "structured",
            category: "setup",
            description: "Connect search",
            id: "connect-search",
            parentBehavior: "interaction",
            path: ["connect-search"],
            source: "builtin",
            surfaces: ["tui"],
          },
        ],
        version: "commands-v1",
      };
      const handle = createApp(backend);
      await handle.start();
      try {
        await handle.app.request("/v1/clients", {
          body: JSON.stringify({ clientId: "client_web" }),
          headers: {
            ...authHeaders(),
            "content-type": "application/json",
          },
          method: "POST",
        });
        const response = await handle.app.request("/v1/commands", {
          body: JSON.stringify({
            argumentMode: "argv",
            argv: [],
            clientInvocationId: `invoke_${input.commandId}`,
            commandId: input.commandId,
            path: input.path,
            raw: input.raw,
            rawArgs: "",
            surface: "tui",
          }),
          headers: {
            ...authHeaders(),
            "content-type": "application/json",
            "x-ohbaby-client-id": "client_web",
          },
          method: "POST",
        });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toMatchObject({
          error: { message: "command is not supported by web passthrough" },
          ok: false,
        });
        expect(backend.executedCommands).toEqual([]);
      } finally {
        await handle.dispose();
      }
    },
  );

  it("executes goal overlay panel invocations through the command API", async () => {
    const backend = new FakeBackend();
    backend.commandCatalog = {
      commands: [
        {
          acceptsArguments: true,
          argumentMode: "argv",
          category: "session",
          description: "Create and control a long-running goal",
          id: "goal",
          path: ["goal"],
          source: "builtin",
          surfaces: ["tui"],
        },
      ],
      version: "commands-v1",
    };
    const handle = createApp(backend);
    await handle.start();
    try {
      await handle.app.request("/v1/clients", {
        body: JSON.stringify({ clientId: "client_web" }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
        },
        method: "POST",
      });
      const response = await handle.app.request("/v1/commands", {
        body: JSON.stringify({
          argumentMode: "argv",
          argv: ["pause"],
          clientInvocationId: "invoke_goal",
          commandId: "goal",
          path: ["goal"],
          raw: "/goal pause",
          rawArgs: "pause",
          surface: "tui",
        }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
          "x-ohbaby-client-id": "client_web",
        },
        method: "POST",
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toMatchObject({ ok: true });
      expect(backend.executedCommands).toEqual([
        expect.objectContaining({ commandId: "goal", rawArgs: "pause" }),
      ]);
    } finally {
      await handle.dispose();
    }
  });

  it.each([
    {
      body: {
        provider: "fixture",
        model: "model",
        baseUrl: "https://fixture.test",
        contextWindowTokens: null,
      },
      path: "/v1/model/context-window-probe",
    },
    {
      body: {
        provider: "fixture",
        model: "model",
        baseUrl: "https://fixture.test",
        maxOutputTokens: null,
      },
      path: "/v1/model/context-window-probe",
    },
    {
      body: {
        apiKeyEnv: "ANTHROPIC_API_KEY",
        baseUrl: "https://api.anthropic.com",
        contextWindowTokens: 0,
        model: "claude-sonnet-4.6",
        provider: "anthropic",
      },
      path: "/v1/model/context-window-probe",
    },
    {
      body: {
        apiKeyEnv: "ZHIPU_API_KEY",
        baseUrl: "https://open.bigmodel.cn/api/paas/v4",
        maxOutputTokens: -1,
        model: "glm-4.7",
        provider: "zhipu",
      },
      path: "/v1/model",
    },
  ])(
    "rejects invalid structured model token fields for $path",
    async ({ body, path }) => {
      const backend = new FakeBackend();
      const handle = createApp(backend);
      await handle.start();
      try {
        await handle.app.request("/v1/clients", {
          body: JSON.stringify({ clientId: "client_web" }),
          headers: {
            ...authHeaders(),
            "content-type": "application/json",
          },
          method: "POST",
        });
        const response = await handle.app.request(path, {
          body: JSON.stringify(body),
          headers: {
            ...authHeaders(),
            "content-type": "application/json",
            "x-ohbaby-client-id": "client_web",
          },
          method: "POST",
        });

        expect(response.status).toBe(400);
        await expect(response.json()).resolves.toMatchObject({
          error: { message: "model connection body is invalid" },
          ok: false,
        });
        expect(backend.connectedModels).toEqual([]);
        expect(backend.probedModels).toEqual([]);
      } finally {
        await handle.dispose();
      }
    },
  );

  it.each(["/v1/model", "/v1/model/context-window-probe"])(
    "preserves explicit protocols and rejects invalid choices at %s",
    async (path) => {
      const backend = new FakeBackend();
      const handle = createApp(backend);
      await handle.start();
      try {
        await handle.app.request("/v1/clients", {
          body: JSON.stringify({ clientId: "client_web" }),
          headers: { ...authHeaders(), "content-type": "application/json" },
          method: "POST",
        });
        for (const interfaceProvider of [
          "openai-compatible",
          "openai-responses",
          "anthropic",
          "",
          null,
          "invalid",
        ]) {
          const response = await handle.app.request(path, {
            body: JSON.stringify({
              provider: "test",
              baseUrl: "https://example.com/v1",
              model: "test-model",
              interfaceProvider,
              contextWindowTokens: 1000,
            }),
            headers: {
              ...authHeaders(),
              "content-type": "application/json",
              "x-ohbaby-client-id": "client_web",
            },
            method: "POST",
          });
          const valid =
            typeof interfaceProvider === "string" &&
            interfaceProvider !== "" &&
            interfaceProvider !== "invalid";
          expect(response.status).toBe(valid ? 200 : 400);
          if (valid) {
            const received =
              path === "/v1/model"
                ? backend.connectedModels
                : backend.probedModels;
            expect(received.at(-1)?.interfaceProvider).toBe(interfaceProvider);
          }
        }
        expect(
          backend.connectedModels.length + backend.probedModels.length,
        ).toBe(3);
      } finally {
        await handle.dispose();
      }
    },
  );

  it("accepts structured model connect and probe bodies without apiKeyEnv", async () => {
    const backend = new FakeBackend();
    const handle = createApp(backend);
    await handle.start();
    try {
      await handle.app.request("/v1/clients", {
        body: JSON.stringify({ clientId: "client_web" }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
        },
        method: "POST",
      });
      const clientHeaders = {
        ...authHeaders(),
        "content-type": "application/json",
        "x-ohbaby-client-id": "client_web",
      };

      const probeResponse = await handle.app.request(
        "/v1/model/context-window-probe",
        {
          body: JSON.stringify({
            baseUrl: "http://127.0.0.1:1234/v1",
            model: "local-model",
            provider: "lmstudio",
          }),
          headers: clientHeaders,
          method: "POST",
        },
      );
      expect(probeResponse.status).toBe(200);

      const connectResponse = await handle.app.request("/v1/model", {
        body: JSON.stringify({
          baseUrl: "http://127.0.0.1:1234/v1",
          model: "local-model",
          provider: "lmstudio",
        }),
        headers: clientHeaders,
        method: "POST",
      });
      expect(connectResponse.status).toBe(200);

      expect(backend.probedModels).toEqual([
        {
          baseUrl: "http://127.0.0.1:1234/v1",
          interfaceProvider: "openai-compatible",
          model: "local-model",
          provider: "lmstudio",
        },
      ]);
      expect(backend.connectedModels).toEqual([
        {
          baseUrl: "http://127.0.0.1:1234/v1",
          interfaceProvider: "openai-compatible",
          model: "local-model",
          provider: "lmstudio",
        },
      ]);
    } finally {
      await handle.dispose();
    }
  });

  it("serves structured model, search, and compact REST routes", async () => {
    const backend = new FakeBackend();
    const handle = createApp(backend);
    await handle.start();
    try {
      await handle.app.request("/v1/clients", {
        body: JSON.stringify({ clientId: "client_web" }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
        },
        method: "POST",
      });
      const clientHeaders = {
        ...authHeaders(),
        "content-type": "application/json",
        "x-ohbaby-client-id": "client_web",
      };

      const modelResponse = await handle.app.request("/v1/model", {
        headers: clientHeaders,
      });
      expect(modelResponse.status).toBe(200);
      await expect(modelResponse.json()).resolves.toEqual({
        model: currentModelConfig(),
        ok: true,
      });

      const probeResponse = await handle.app.request(
        "/v1/model/context-window-probe",
        {
          body: JSON.stringify({
            apiKeyEnv: "ANTHROPIC_API_KEY",
            baseUrl: "https://api.anthropic.com",
            contextWindowTokens: 96_000,
            model: "claude-sonnet-4.6",
            provider: "anthropic",
          }),
          headers: clientHeaders,
          method: "POST",
        },
      );
      expect(probeResponse.status).toBe(200);
      await expect(probeResponse.json()).resolves.toEqual({
        ok: true,
        probe: probeModelContextWindowResult(),
      });
      expect(backend.probedModels).toEqual([
        {
          apiKeyEnv: "ANTHROPIC_API_KEY",
          baseUrl: "https://api.anthropic.com",
          contextWindowTokens: 96_000,
          interfaceProvider: "anthropic",
          model: "claude-sonnet-4.6",
          provider: "anthropic",
        },
      ]);

      const connectResponse = await handle.app.request("/v1/model", {
        body: JSON.stringify({
          apiKey: "sk-secret",
          apiKeyEnv: "ZHIPU_API_KEY",
          baseUrl: "https://open.bigmodel.cn/api/paas/v4",
          model: "glm-4.7",
          provider: "zhipu",
          reasoning: { enabled: false },
        }),
        headers: clientHeaders,
        method: "POST",
      });
      expect(connectResponse.status).toBe(200);
      const connectBody = await connectResponse.json();
      expect(connectBody).toEqual({
        model: connectModelResult(),
        ok: true,
      });
      expect(JSON.stringify(connectBody)).not.toContain("sk-secret");
      expect(backend.connectedModels).toEqual([
        {
          apiKey: "sk-secret",
          apiKeyEnv: "ZHIPU_API_KEY",
          baseUrl: "https://open.bigmodel.cn/api/paas/v4",
          interfaceProvider: "openai-compatible",
          model: "glm-4.7",
          provider: "zhipu",
          reasoning: { enabled: false },
        },
      ]);

      const searchResponse = await handle.app.request(
        "/v1/settings/search-api-key",
        {
          body: JSON.stringify({
            apiKey: "tvly-secret",
            apiKeyEnv: "TAVILY_API_KEY",
            provider: "tavily",
          }),
          headers: clientHeaders,
          method: "POST",
        },
      );
      expect(searchResponse.status).toBe(200);
      const searchBody = await searchResponse.json();
      expect(searchBody).toEqual({
        ok: true,
        search: setSearchApiKeyResult(),
      });
      expect(JSON.stringify(searchBody)).not.toContain("tvly-secret");
      expect(backend.searchApiKeys).toEqual([
        {
          apiKey: "tvly-secret",
          apiKeyEnv: "TAVILY_API_KEY",
          provider: "tavily",
        },
      ]);

      const usageResponse = await handle.app.request(
        "/v1/sessions/session_1/context-window",
        {
          headers: clientHeaders,
        },
      );
      expect(usageResponse.status).toBe(200);
      await expect(usageResponse.json()).resolves.toMatchObject({
        ok: true,
        usage: {
          contextWindowTokens: 100,
          currentTokens: 1,
          sessionId: "session_1",
        },
      });

      const compactResponse = await handle.app.request(
        "/v1/sessions/session_1/compact",
        {
          body: JSON.stringify({ force: true }),
          headers: clientHeaders,
          method: "POST",
        },
      );
      expect(compactResponse.status).toBe(200);
      await expect(compactResponse.json()).resolves.toEqual({
        compact: compactResult(),
        ok: true,
      });
      expect(backend.compactOptions).toEqual([
        {
          force: true,
          sessionId: "session_1",
          signal: expect.any(AbortSignal) as AbortSignal,
        },
      ]);
    } finally {
      await handle.dispose();
    }
  });

  it("serves the web SSE hello event", async () => {
    const handle = createApp();
    await handle.start();
    try {
      await handle.app.request("/v1/clients", {
        body: JSON.stringify({ clientId: "client_web" }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
        },
        method: "POST",
      });
      const response = await handle.app.request("/v1/events", {
        headers: {
          ...authHeaders(),
          "x-ohbaby-client-id": "client_web",
        },
      });

      expect(response.status).toBe(200);
      await expect(readSseData(response)).resolves.toMatchObject({
        clientId: "client_web",
        type: "hello",
      });
    } finally {
      await handle.dispose();
    }
  });

  it("advertises and emits unsequenced web SSE heartbeats, then stops on abort", async () => {
    const handle = createApp();
    await handle.start();
    vi.useFakeTimers();
    const abort = new AbortController();
    try {
      await handle.app.request("/v1/clients", {
        body: JSON.stringify({ clientId: "client_web" }),
        headers: { ...authHeaders(), "content-type": "application/json" },
        method: "POST",
      });
      const response = await handle.app.request("/v1/events", {
        headers: { ...authHeaders(), "x-ohbaby-client-id": "client_web" },
        signal: abort.signal,
      });
      expect(response.status).toBe(200);
      const reader = response.body?.getReader();
      if (!reader) throw new Error("missing SSE body");
      const decoder = new TextDecoder();
      const readFrame = async (): Promise<string> => {
        const value: unknown = (await reader.read()).value;
        if (!(value instanceof Uint8Array))
          throw new Error("missing SSE frame");
        return decoder.decode(value);
      };
      expect(await readFrame()).toContain('"heartbeatIntervalMs":10000');
      for (let pulse = 0; pulse < 2; pulse += 1) {
        const next = readFrame();
        await vi.advanceTimersByTimeAsync(10_000);
        expect(await next).toBe(": heartbeat\n\n");
      }
      abort.abort();
      await expect(reader.read()).resolves.toMatchObject({ done: true });
    } finally {
      abort.abort();
      await handle.dispose();
      vi.useRealTimers();
    }
  });

  it("accepts web prompts asynchronously", async () => {
    const backend = new FakeBackend();
    const handle = createApp(backend, {
      createSessionId: () => "session_generated",
    });
    await handle.start();
    try {
      await handle.app.request("/v1/clients", {
        body: JSON.stringify({ clientId: "client_web" }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
        },
        method: "POST",
      });
      const response = await handle.app.request("/v1/prompts", {
        body: JSON.stringify({ clientRequestId: "request_1", text: "hello" }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
          "x-ohbaby-client-id": "client_web",
        },
        method: "POST",
      });

      expect(response.status).toBe(202);
      await expect(response.json()).resolves.toMatchObject({
        clientRequestId: "request_1",
        createdAt: timestamp,
        ok: true,
        promptId: "prompt_fake_1",
        sessionId: "session_generated",
        status: "queued",
        userMessageId: "message_prompt_fake_1",
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(backend.submitted).toEqual([
        {
          options: {
            clientRequestId: "request_1",
            sessionId: "session_generated",
          },
          text: "hello",
        },
      ]);
    } finally {
      await handle.dispose();
    }
  });

  it("returns a durable receipt and supports queued edit and cancel", async () => {
    const backend = new DurablePromptFakeBackend();
    const handle = createApp(backend, {
      createSessionId: () => "session_generated",
    });
    await handle.start();
    try {
      await handle.app.request("/v1/clients", {
        body: JSON.stringify({ clientId: "client_web" }),
        headers: { ...authHeaders(), "content-type": "application/json" },
        method: "POST",
      });
      const headers = {
        ...authHeaders(),
        "content-type": "application/json",
        "x-ohbaby-client-id": "client_web",
      };
      const accepted = await handle.app.request("/v1/prompts", {
        body: JSON.stringify({ clientRequestId: "request_1", text: "first" }),
        headers,
        method: "POST",
      });
      expect(accepted.status).toBe(202);
      await expect(accepted.json()).resolves.toMatchObject({
        clientRequestId: "request_1",
        createdAt: timestamp,
        ok: true,
        promptId: "prompt_1",
        sessionId: "session_generated",
        status: "queued",
        userMessageId: "message_1",
      });

      const reservedRequest = await handle.app.request("/v1/prompts", {
        body: JSON.stringify({
          clientRequestId: "legacy:prompt_1",
          text: "collision",
        }),
        headers,
        method: "POST",
      });
      expect(reservedRequest.status).toBe(400);
      await expect(reservedRequest.json()).resolves.toMatchObject({
        error: { code: "INVALID_CLIENT_REQUEST_ID" },
        ok: false,
      });

      const leased = await handle.app.request(
        "/v1/prompts/prompt_1/edit-lease",
        { headers, method: "POST" },
      );
      expect(leased.status).toBe(200);

      const renewed = await handle.app.request(
        "/v1/prompts/prompt_1/edit-lease",
        {
          body: JSON.stringify({
            editLeaseId: "lease_1",
            ownerClientId: "spoofed_client",
          }),
          headers,
          method: "PATCH",
        },
      );
      expect(renewed.status).toBe(200);
      const released = await handle.app.request(
        "/v1/prompts/prompt_1/edit-lease",
        {
          body: JSON.stringify({
            editLeaseId: "lease_1",
            ownerClientId: "spoofed_client",
          }),
          headers,
          method: "DELETE",
        },
      );
      expect(released.status).toBe(200);
      const reacquired = await handle.app.request(
        "/v1/prompts/prompt_1/edit-lease",
        { headers, method: "POST" },
      );
      expect(reacquired.status).toBe(200);

      const edited = await handle.app.request("/v1/prompts/prompt_1", {
        body: JSON.stringify({
          editLeaseId: "lease_1",
          ownerClientId: "spoofed_client",
          text: "edited",
        }),
        headers,
        method: "PATCH",
      });
      expect(edited.status).toBe(200);
      await expect(edited.json()).resolves.toMatchObject({
        ok: true,
        prompt: { status: "queued", text: "edited" },
      });

      const cancelled = await handle.app.request("/v1/prompts/prompt_1", {
        body: JSON.stringify({ ownerClientId: "spoofed_client" }),
        headers,
        method: "DELETE",
      });
      expect(cancelled.status).toBe(200);
      await expect(cancelled.json()).resolves.toMatchObject({
        ok: true,
        prompt: { status: "cancelled", text: "edited" },
      });
      expect(backend.trustedQueueOwners).toEqual(
        Array.from({ length: 6 }, () => "client_web"),
      );
    } finally {
      await handle.dispose();
    }
  });

  it.each(["REST", "RPC"] as const)(
    "forwards empty captions for queued edits, retained resubmissions and rewind through %s",
    async (transport) => {
      const backend = new DurablePromptFakeBackend();
      const handle = createApp(backend, {
        createSessionId: () => "session_generated",
      });
      const headers = {
        ...authHeaders(),
        "content-type": "application/json",
        "x-ohbaby-client-id": "client_web",
      };
      const cases = [
        [
          "editQueuedPrompt",
          "/v1/prompts/prompt_1",
          "PATCH",
          { editLeaseId: "lease" },
          vi.spyOn(backend, "editQueuedPromptForOwner"),
        ],
        [
          "resubmitRetainedPrompt",
          "/v1/prompts/prompt_1/resubmit",
          "POST",
          { editLeaseId: "lease", operationId: "again" },
          vi.spyOn(backend, "resubmitRetainedPromptForOwner"),
        ],
        [
          "rewindSession",
          "/v1/sessions/session_generated/rewind",
          "POST",
          {},
          vi.spyOn(backend, "rewindSessionForOwner"),
        ],
      ] as const;
      await handle.start();
      try {
        await handle.app.request("/v1/clients", {
          method: "POST",
          headers,
          body: JSON.stringify({ clientId: "client_web" }),
        });
        await handle.app.request("/v1/prompts/images", {
          method: "POST",
          headers,
          body: JSON.stringify({
            clientRequestId: "with-image",
            text: "",
            images: [
              { name: "image.png", mimeType: "image/png", data: "AQ==" },
            ],
          }),
        });
        for (const [method, path, verb, fields, source] of cases) {
          const input = {
            promptId: "prompt_1",
            ...fields,
            ...(method === "rewindSession"
              ? { sessionId: "session_generated" }
              : {}),
          };
          // The source checks the stored attachments. These routes may only validate the wire shape.
          source.mockRejectedValue(
            Object.assign(new Error("Domain checked the stored prompt"), {
              code: "PROMPT_VERSION_CONFLICT",
            }),
          );
          for (const text of [undefined, "", "edited"]) {
            const body = { ...input, text };
            await handle.app.request(transport === "REST" ? path : "/api/rpc", {
              method: transport === "REST" ? verb : "POST",
              headers,
              body: JSON.stringify(
                transport === "REST"
                  ? {
                      ...fields,
                      ...(method === "rewindSession"
                        ? { promptId: input.promptId }
                        : {}),
                      text,
                    }
                  : {
                      id: "command",
                      clientId: "client_web",
                      method,
                      params: [body],
                    },
              ),
            });
            if (text === undefined && method !== "rewindSession")
              expect(source).not.toHaveBeenCalled();
            else
              expect(source).toHaveBeenLastCalledWith(
                text === undefined ? input : { ...input, text },
                "client_web",
              );
          }
        }
      } finally {
        await handle.dispose();
      }
    },
  );

  it("routes retained resubmission with trusted ownership and preserves domain conflict status", async () => {
    const backend = new DurablePromptFakeBackend();
    const steer = vi
      .spyOn(backend, "resubmitRetainedPromptForOwner")
      .mockResolvedValue({
        promptId: "prompt_1",
        userMessageId: "message_1",

        sessionId: "session_generated",
        acceptedAt: 1,
        operationId: "resubmit-1",
      });
    const handle = createApp(backend, {
      createSessionId: () => "session_generated",
    });
    await handle.start();
    const headers = {
      ...authHeaders(),
      "content-type": "application/json",
      "x-ohbaby-client-id": "client_web",
    };
    try {
      await handle.app.request("/v1/clients", {
        body: JSON.stringify({ clientId: "client_web" }),
        headers,
        method: "POST",
      });
      await handle.app.request("/v1/prompts", {
        body: JSON.stringify({ clientRequestId: "request_1", text: "queued" }),
        headers,
        method: "POST",
      });
      const response = await handle.app.request(
        "/v1/prompts/prompt_1/resubmit",
        {
          body: JSON.stringify({
            editLeaseId: "lease-1",
            text: "retained edit",
            operationId: "resubmit-1",
            ownerClientId: "spoof",
          }),
          headers,
          method: "POST",
        },
      );
      expect(response.status).toBe(200);
      expect(steer).toHaveBeenLastCalledWith(
        {
          promptId: "prompt_1",
          editLeaseId: "lease-1",
          text: "retained edit",
          operationId: "resubmit-1",
        },
        "client_web",
      );
      expect(await response.json()).toMatchObject({
        receipt: { sessionId: "session_generated", userMessageId: "message_1" },
      });
      const rpcSteer = await handle.app.request("/api/rpc", {
        body: JSON.stringify({
          id: "steer-rpc",
          clientId: "client_web",
          method: "resubmitRetainedPrompt",
          params: [
            {
              promptId: "prompt_1",
              editLeaseId: "lease-1",
              text: "retained edit",
              operationId: "resubmit-1",
            },
          ],
        }),
        headers,
        method: "POST",
      });
      expect(await rpcSteer.json()).toMatchObject({
        ok: true,
        result: { sessionId: "session_generated" },
      });
      expect(steer).toHaveBeenLastCalledWith(
        {
          promptId: "prompt_1",
          editLeaseId: "lease-1",
          text: "retained edit",
          operationId: "resubmit-1",
        },
        "client_web",
      );
      steer.mockRejectedValue(
        Object.assign(new Error("Target closed"), {
          code: "PROMPT_VERSION_CONFLICT",
        }),
      );
      const conflict = await handle.app.request(
        "/v1/prompts/prompt_1/resubmit",
        {
          body: JSON.stringify({
            editLeaseId: "lease-1",
            text: "retained edit",
            operationId: "resubmit-2",
          }),
          headers,
          method: "POST",
        },
      );
      expect(conflict.status).toBe(409);
      const invalid = await handle.app.request(
        "/v1/prompts/prompt_1/resubmit",
        {
          body: "{}",
          headers,
          method: "POST",
        },
      );
      expect(invalid.status).toBe(400);
      const calls = steer.mock.calls.length;
      const forbidden = await handle.app.request(
        "/v1/prompts/other-session-prompt/resubmit",
        {
          body: JSON.stringify({
            editLeaseId: "lease",
            operationId: "resubmit-3",
            text: "hidden",
          }),
          headers,
          method: "POST",
        },
      );
      expect(forbidden.status).toBe(403);
      const rpcForbidden = await handle.app.request("/api/rpc", {
        body: JSON.stringify({
          id: "forbidden-resubmit",
          clientId: "client_web",
          method: "resubmitRetainedPrompt",
          params: [
            {
              promptId: "other-session-prompt",
              editLeaseId: "lease",
              operationId: "resubmit-3",
              text: "hidden",
              ownerClientId: "spoofed",
            },
          ],
        }),
        headers,
        method: "POST",
      });
      expect(rpcForbidden.status).toBe(403);
      expect(steer).toHaveBeenCalledTimes(calls);
    } finally {
      await handle.dispose();
    }
  });

  it("routes Steer with trusted ownership and preserves domain conflict status", async () => {
    const backend = new DurablePromptFakeBackend();
    const steer = vi
      .spyOn(backend, "steerQueuedPromptForOwner")
      .mockResolvedValue({
        status: "steered",
        receipt: {
          promptId: "prompt_1",
          userMessageId: "message_1",
          inputId: "steer:prompt_1",
          acceptedTargetRunId: "run-a",
          acceptedAt: 1,
          clientRequestId: "steer-1",
        },
      });
    const handle = createApp(backend, {
      createSessionId: () => "session_generated",
    });
    await handle.start();
    const headers = {
      ...authHeaders(),
      "content-type": "application/json",
      "x-ohbaby-client-id": "client_web",
    };
    try {
      await handle.app.request("/v1/clients", {
        body: JSON.stringify({ clientId: "client_web" }),
        headers,
        method: "POST",
      });
      await handle.app.request("/v1/prompts", {
        body: JSON.stringify({ clientRequestId: "request_1", text: "queued" }),
        headers,
        method: "POST",
      });
      const response = await handle.app.request("/v1/prompts/prompt_1/steer", {
        body: JSON.stringify({
          expectedRunId: "run-a",
          clientRequestId: "steer-1",
          ownerClientId: "spoof",
        }),
        headers,
        method: "POST",
      });
      expect(response.status).toBe(200);
      expect(steer).toHaveBeenLastCalledWith(
        {
          promptId: "prompt_1",
          expectedRunId: "run-a",
          clientRequestId: "steer-1",
        },
        "client_web",
      );
      expect(await response.json()).toMatchObject({
        result: {
          status: "steered",
          receipt: { acceptedTargetRunId: "run-a", userMessageId: "message_1" },
        },
      });
      const rpcSteer = await handle.app.request("/api/rpc", {
        body: JSON.stringify({
          id: "steer-rpc",
          clientId: "client_web",
          method: "steerQueuedPrompt",
          params: [
            {
              promptId: "prompt_1",
              expectedRunId: "run-a",
              clientRequestId: "steer-1",
            },
          ],
        }),
        headers,
        method: "POST",
      });
      expect(await rpcSteer.json()).toMatchObject({
        ok: true,
        result: {
          status: "steered",
          receipt: { acceptedTargetRunId: "run-a" },
        },
      });
      expect(steer).toHaveBeenLastCalledWith(
        {
          promptId: "prompt_1",
          expectedRunId: "run-a",
          clientRequestId: "steer-1",
        },
        "client_web",
      );
      steer.mockRejectedValue(
        Object.assign(new Error("Target closed"), {
          code: "CURRENT_RUN_INPUT_CONFLICT",
        }),
      );
      const conflict = await handle.app.request("/v1/prompts/prompt_1/steer", {
        body: JSON.stringify({
          expectedRunId: "run-a",
          clientRequestId: "steer-2",
        }),
        headers,
        method: "POST",
      });
      expect(conflict.status).toBe(409);
      const invalid = await handle.app.request("/v1/prompts/prompt_1/steer", {
        body: "{}",
        headers,
        method: "POST",
      });
      expect(invalid.status).toBe(400);
    } finally {
      await handle.dispose();
    }
  });

  it("binds resend ownership to the selected session even after the recovery item is hidden", async () => {
    const backend = new DurablePromptFakeBackend();
    const resend = vi
      .spyOn(backend, "resendSteerInputForOwner")
      .mockResolvedValue({
        promptId: "resend-new",
        userMessageId: "new-message",
        clientRequestId: "resend:operation-1",
        sessionId: "session_generated",
        status: "queued",
        createdAt: "2026-01-01T00:00:00Z",
      });
    const handle = createApp(backend, {
      createSessionId: () => "session_generated",
    });
    await handle.start();
    const headers = {
      ...authHeaders(),
      "content-type": "application/json",
      "x-ohbaby-client-id": "client_web",
    };
    try {
      await handle.app.request("/v1/clients", {
        body: JSON.stringify({ clientId: "client_web" }),
        headers,
        method: "POST",
      });
      await handle.app.request("/v1/prompts", {
        body: JSON.stringify({ clientRequestId: "request_1", text: "queued" }),
        headers,
        method: "POST",
      });
      const response = await handle.app.request(
        "/v1/steer-inputs/old-input/resend",
        {
          body: JSON.stringify({
            operationId: "operation-1",
            sessionId: "spoofed",
          }),
          headers,
          method: "POST",
        },
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        receipt: { promptId: "resend-new" },
      });
      expect(resend).toHaveBeenLastCalledWith(
        { inputId: "old-input", operationId: "operation-1" },
        "client_web",
        "session_generated",
      );
      const rpc = await handle.app.request("/api/rpc", {
        body: JSON.stringify({
          id: "resend-rpc",
          clientId: "client_web",
          method: "resendSteerInput",
          params: [
            {
              inputId: "old-input",
              operationId: "operation-1",
              sessionId: "spoofed",
            },
          ],
        }),
        headers,
        method: "POST",
      });
      expect(await rpc.json()).toMatchObject({
        ok: true,
        result: { promptId: "resend-new" },
      });
      expect(resend).toHaveBeenLastCalledWith(
        { inputId: "old-input", operationId: "operation-1" },
        "client_web",
        "session_generated",
      );
      const invalid = await handle.app.request(
        "/v1/steer-inputs/old-input/resend",
        { body: "{}", headers, method: "POST" },
      );
      expect(invalid.status).toBe(400);
    } finally {
      await handle.dispose();
    }
  });

  it("exposes durable prompt admission and mutation through JSON-RPC", async () => {
    const backend = new DurablePromptFakeBackend();
    const handle = createApp(backend, {
      createSessionId: () => "session_generated",
    });
    await handle.start();
    const rpc = async (
      method: string,
      params: readonly unknown[],
    ): Promise<unknown> => {
      const response = await handle.app.request("/api/rpc", {
        body: JSON.stringify({
          clientId: "rpc_client",
          id: `rpc_${method}`,
          method,
          params,
        }),
        headers: { ...authHeaders(), "content-type": "application/json" },
        method: "POST",
      });
      expect(response.status).toBe(200);
      return response.json();
    };
    try {
      await rpc("initializeClient", [
        { startupSessionMode: { type: "fresh" } },
      ]);
      await expect(
        rpc("submitPromptAccepted", ["first", undefined]),
      ).resolves.toMatchObject({
        ok: true,
        result: { promptId: "prompt_1", status: "queued" },
      });
      const reservedRpcRequest = await handle.app.request("/api/rpc", {
        body: JSON.stringify({
          clientId: "rpc_client",
          id: "rpc_reserved_request",
          method: "submitPromptAccepted",
          params: ["collision", { clientRequestId: "legacy:prompt_1" }],
        }),
        headers: { ...authHeaders(), "content-type": "application/json" },
        method: "POST",
      });
      expect(reservedRpcRequest.status).toBe(400);
      await expect(reservedRpcRequest.json()).resolves.toMatchObject({
        error: { code: "INVALID_CLIENT_REQUEST_ID" },
        ok: false,
      });
      await expect(
        rpc("acquirePromptEditLease", [{ promptId: "prompt_1" }]),
      ).resolves.toMatchObject({
        ok: true,
        result: { editLeaseId: "lease_1", prompt: { promptId: "prompt_1" } },
      });
      await expect(
        rpc("editQueuedPrompt", [
          {
            editLeaseId: "lease_1",
            promptId: "prompt_1",
            text: "edited",
          },
        ]),
      ).resolves.toMatchObject({
        ok: true,
        result: { status: "queued", text: "edited" },
      });
      await rpc("cancelQueuedPrompt", [
        {
          promptId: "prompt_1",
        },
      ]);
      await expect(rpc("waitForPrompt", ["prompt_1"])).resolves.toMatchObject({
        ok: true,
        result: { prompt: { status: "cancelled" } },
      });

      await handle.app.request("/api/rpc", {
        body: JSON.stringify({
          clientId: "rpc_other",
          id: "rpc_initialize_other",
          method: "initializeClient",
          params: [{ startupSessionMode: { type: "fresh" } }],
        }),
        headers: { ...authHeaders(), "content-type": "application/json" },
        method: "POST",
      });
      const forbidden = await handle.app.request("/api/rpc", {
        body: JSON.stringify({
          clientId: "rpc_other",
          id: "rpc_wait_other",
          method: "waitForPrompt",
          params: ["prompt_1"],
        }),
        headers: { ...authHeaders(), "content-type": "application/json" },
        method: "POST",
      });
      expect(forbidden.status).toBe(403);
      await expect(forbidden.json()).resolves.toMatchObject({
        error: { message: "Prompt belongs to another session" },
        ok: false,
      });
    } finally {
      await handle.dispose();
    }
  });

  it.each(["succeeded", "failed", "cancelled", "interrupted"] as const)(
    "returns %s from the registered REST prompt wait route",
    async (status) => {
      const backend = new DurablePromptFakeBackend();
      const handle = createApp(backend);
      await handle.start();
      const headers = {
        ...authHeaders(),
        "content-type": "application/json",
        "x-ohbaby-client-id": "client_web",
      };
      try {
        await handle.app.request("/v1/clients", {
          body: JSON.stringify({ clientId: "client_web" }),
          headers,
          method: "POST",
        });
        const accepted = await handle.app.request("/v1/prompts", {
          body: JSON.stringify({
            clientRequestId: "request_1",
            sessionId: "session_1",
            text: "hello",
          }),
          headers,
          method: "POST",
        });
        expect(accepted.status).toBe(202);
        backend.complete(status);

        const response = await handle.app.request(
          "/v1/prompts/prompt_1/completion",
          { headers },
        );

        expect(response.status).toBe(200);
        const body = (await response.json()) as {
          readonly completion: UiPromptCompletion;
          readonly ok: true;
        };
        expect(body.ok).toBe(true);
        expect(body.completion.prompt).toMatchObject({
          endedAt: "2026-06-12T00:00:02.000Z",
          status,
        });
        if (
          body.completion.prompt.status === "failed" ||
          body.completion.prompt.status === "interrupted"
        ) {
          expect(body.completion.prompt.error.code).toBe(
            body.completion.prompt.status === "failed"
              ? "PROVIDER_FAILED"
              : "PROCESS_INTERRUPTED",
          );
        } else {
          expect(body.completion.prompt.error).toBeUndefined();
        }
      } finally {
        await handle.dispose();
      }
    },
  );

  it("rejects unknown and foreign REST prompt waits without revealing ownership", async () => {
    const backend = new DurablePromptFakeBackend();
    const handle = createApp(backend);
    await handle.start();
    const headersFor = (clientId: string): Record<string, string> => ({
      ...authHeaders(),
      "content-type": "application/json",
      "x-ohbaby-client-id": clientId,
    });
    try {
      for (const clientId of ["client_a", "client_b"]) {
        await handle.app.request("/v1/clients", {
          body: JSON.stringify({ clientId }),
          headers: headersFor(clientId),
          method: "POST",
        });
      }
      await handle.app.request("/v1/prompts", {
        body: JSON.stringify({
          clientRequestId: "request_1",
          sessionId: "session_1",
          text: "hello",
        }),
        headers: headersFor("client_a"),
        method: "POST",
      });

      const unknown = await handle.app.request(
        "/v1/prompts/prompt_missing/completion",
        { headers: headersFor("client_a") },
      );
      const foreign = await handle.app.request(
        "/v1/prompts/prompt_1/completion",
        { headers: headersFor("client_b") },
      );

      expect(unknown.status).toBe(403);
      expect(foreign.status).toBe(403);
      await expect(unknown.json()).resolves.toEqual(
        await foreign.clone().json(),
      );
    } finally {
      await handle.dispose();
    }
  });

  it("forwards REST wait cancellation without cancelling the accepted prompt", async () => {
    const backend = new DurablePromptFakeBackend();
    const handle = createApp(backend);
    await handle.start();
    const headers = {
      ...authHeaders(),
      "content-type": "application/json",
      "x-ohbaby-client-id": "client_web",
    };
    try {
      await handle.app.request("/v1/clients", {
        body: JSON.stringify({ clientId: "client_web" }),
        headers,
        method: "POST",
      });
      await handle.app.request("/v1/prompts", {
        body: JSON.stringify({
          clientRequestId: "request_1",
          sessionId: "session_1",
          text: "hello",
        }),
        headers,
        method: "POST",
      });

      const controller = new AbortController();
      const waiting = handle.app.request(
        new Request("http://localhost/v1/prompts/prompt_1/completion", {
          headers,
          signal: controller.signal,
        }),
      );
      await vi.waitUntil(() => backend.lastWaitSignal !== undefined);
      controller.abort();
      await waiting;

      expect(backend.waitAbortObserved).toBe(true);
      expect((await backend.getSnapshot()).prompts).toMatchObject([
        { promptId: "prompt_1", status: "queued" },
      ]);

      backend.complete("succeeded");
      const completed = await handle.app.request(
        "/v1/prompts/prompt_1/completion",
        { headers },
      );
      expect(completed.status).toBe(200);
      await expect(completed.json()).resolves.toMatchObject({
        completion: { prompt: { status: "succeeded" } },
        ok: true,
      });
    } finally {
      await handle.dispose();
    }
  });

  it("settles a REST prompt wait on server shutdown without cancelling the prompt", async () => {
    const backend = new DurablePromptFakeBackend();
    const handle = createApp(backend);
    await handle.start();
    const headers = {
      ...authHeaders(),
      "content-type": "application/json",
      "x-ohbaby-client-id": "client_web",
    };
    let disposed = false;
    try {
      await handle.app.request("/v1/clients", {
        body: JSON.stringify({ clientId: "client_web" }),
        headers,
        method: "POST",
      });
      await handle.app.request("/v1/prompts", {
        body: JSON.stringify({
          clientRequestId: "request_1",
          sessionId: "session_1",
          text: "hello",
        }),
        headers,
        method: "POST",
      });

      const waiting = handle.app.request("/v1/prompts/prompt_1/completion", {
        headers,
      });
      await vi.waitUntil(() => backend.lastWaitSignal !== undefined);
      await handle.dispose();
      disposed = true;
      const response = await waiting;

      expect(response.status).not.toBe(200);
      expect(backend.waitAbortObserved).toBe(true);
      expect((await backend.getSnapshot()).prompts).toMatchObject([
        { promptId: "prompt_1", status: "queued" },
      ]);
    } finally {
      if (!disposed) {
        await handle.dispose();
      }
    }
  });

  it("forwards JSON-RPC transport cancellation only to the prompt waiter", async () => {
    const backend = new DurablePromptFakeBackend();
    const handle = createApp(backend);
    await handle.start();
    const headers = {
      ...authHeaders(),
      "content-type": "application/json",
      "x-ohbaby-client-id": "client_web",
    };
    try {
      await handle.app.request("/v1/clients", {
        body: JSON.stringify({ clientId: "client_web" }),
        headers,
        method: "POST",
      });
      await handle.app.request("/v1/prompts", {
        body: JSON.stringify({
          clientRequestId: "request_1",
          sessionId: "session_1",
          text: "hello",
        }),
        headers,
        method: "POST",
      });

      const controller = new AbortController();
      const waiting = handle.app.request(
        new Request("http://localhost/api/rpc", {
          body: JSON.stringify({
            clientId: "client_web",
            id: "rpc_wait",
            method: "waitForPrompt",
            params: ["prompt_1"],
          }),
          headers,
          method: "POST",
          signal: controller.signal,
        }),
      );
      await vi.waitUntil(() => backend.lastWaitSignal !== undefined);
      controller.abort();
      await waiting;

      expect(backend.waitAbortObserved).toBe(true);
      expect((await backend.getSnapshot()).prompts).toMatchObject([
        { promptId: "prompt_1", status: "queued" },
      ]);
    } finally {
      await handle.dispose();
    }
  });

  it("routes REST interaction responses through the shared owner claim", async () => {
    const backend = new FakeBackend();
    backend.executeCommand = (
      invocation,
    ): ReturnType<UiBackendClient["executeCommand"]> => {
      backend.emit({
        command: {
          clientInvocationId: "invoke_1",
          commandId: "status",
          commandRunId: "command_1",
          path: ["status"],
          surface: "web",
        },
        timestamp: Date.parse(timestamp),
        type: "command.started",
      });
      backend.emit({
        request: {
          clientInvocationId: "invoke_1",
          commandRunId: "command_1",
          interactionId: "interaction_1",
          kind: "confirm",
          subject: "permission",
        },
        timestamp: Date.parse(timestamp),
        type: "interaction.requested",
      });
      return Promise.resolve({
        status: "completed",
        commandRunId: "command_1",
        clientInvocationId: invocation.clientInvocationId,
        outputCount: 0,
        eventCount: 0,
      });
    };
    const records: UiCommandRecord[] = [];
    const handle = createApp(backend, {
      commandRecorder: { record: (record) => records.push(record) },
    });
    await handle.start();
    const headers = {
      ...authHeaders(),
      "content-type": "application/json",
      "x-ohbaby-client-id": "client_web",
    };
    try {
      await handle.app.request("/v1/clients", {
        body: JSON.stringify({ clientId: "client_web" }),
        headers,
        method: "POST",
      });
      await handle.app.request("/api/rpc", {
        body: JSON.stringify({
          clientId: "client_web",
          id: "rpc_execute",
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
        }),
        headers,
        method: "POST",
      });

      records.length = 0;

      const unknown = await handle.app.request(
        "/v1/interactions/interaction_missing/respond",
        {
          body: JSON.stringify({
            response: { kind: "accepted", value: true },
          }),
          headers,
          method: "POST",
        },
      );
      expect(unknown.status).toBe(403);
      expect(records).toEqual([]);

      const response = await handle.app.request(
        "/v1/interactions/interaction_1/respond",
        {
          body: JSON.stringify({
            response: { kind: "accepted", value: true },
          }),
          headers,
          method: "POST",
        },
      );

      expect(response.status).toBe(200);
      expect(backend.interactionResponses).toEqual([
        {
          interactionId: "interaction_1",
          response: { kind: "accepted", value: true },
        },
      ]);
      expect(
        records.filter((record) => record.method === "respondInteraction"),
      ).toMatchObject([
        { entryPoint: "server-rest", phase: "started" },
        {
          entryPoint: "server-rest",
          outcome: { kind: "returned" },
          phase: "completed",
        },
      ]);
    } finally {
      await handle.dispose();
    }
  });

  it("preserves structured queue-full fields over HTTP and JSON-RPC", async () => {
    const backend = new DurablePromptFakeBackend();
    backend.admissionError = Object.assign(new Error("queue full"), {
      code: "QUEUE_FULL",
      limit: 100,
      retryable: true,
      source: "scheduler" as const,
    });
    const handle = createApp(backend);
    await handle.start();
    await handle.app.request("/v1/clients", {
      method: "POST",
      headers: { ...authHeaders(), "content-type": "application/json" },
      body: JSON.stringify({ clientId: "web_queue" }),
    });
    await handle.app.request("/v1/clients", {
      method: "POST",
      headers: { ...authHeaders(), "content-type": "application/json" },
      body: JSON.stringify({ clientId: "rpc_queue" }),
    });
    try {
      await handle.app.request("/v1/clients", {
        body: JSON.stringify({ clientId: "web_queue" }),
        headers: { ...authHeaders(), "content-type": "application/json" },
        method: "POST",
      });
      const http = await handle.app.request("/v1/prompts", {
        body: JSON.stringify({
          clientRequestId: "request_overflow",
          sessionId: "session_1",
          text: "overflow",
        }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
          "x-ohbaby-client-id": "web_queue",
        },
        method: "POST",
      });
      expect(http.status).toBe(429);
      await expect(http.json()).resolves.toMatchObject({
        error: {
          code: "QUEUE_FULL",
          limit: 100,
          retryable: true,
          source: "scheduler",
        },
        ok: false,
      });

      const rpc = await handle.app.request("/api/rpc", {
        body: JSON.stringify({
          clientId: "rpc_queue",
          id: "rpc_queue_full",
          method: "submitPromptAccepted",
          params: ["overflow", { sessionId: "session_1" }],
        }),
        headers: { ...authHeaders(), "content-type": "application/json" },
        method: "POST",
      });
      expect(rpc.status).toBe(500);
      await expect(rpc.json()).resolves.toMatchObject({
        error: {
          code: "QUEUE_FULL",
          limit: 100,
          retryable: true,
          source: "scheduler",
        },
        ok: false,
      });
    } finally {
      await handle.dispose();
    }
  });

  it("keeps unclassified prompt admission failures distinguishable from definite rejection", async () => {
    const backend = new FakeBackend();
    backend.admissionError = new Error("admission failed");
    const handle = createApp(backend, {
      createSessionId: () => "session_generated",
    });
    await handle.start();
    try {
      await handle.app.request("/v1/clients", {
        body: JSON.stringify({ clientId: "client_web" }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
        },
        method: "POST",
      });
      const response = await handle.app.request("/v1/prompts", {
        body: JSON.stringify({ clientRequestId: "request_1", text: "hello" }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
          "x-ohbaby-client-id": "client_web",
        },
        method: "POST",
      });

      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toMatchObject({
        error: { message: "admission failed" },
        ok: false,
      });
    } finally {
      await handle.dispose();
    }
  });

  it("rejects Stop without an explicit run ID", async () => {
    const backend = new FakeBackend();
    const handle = createApp(backend);
    await handle.start();
    try {
      await handle.app.request("/v1/clients", {
        body: JSON.stringify({
          clientId: "client_web",
          startupIntent: { resumeSessionId: "session_1" },
        }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
        },
        method: "POST",
      });
      const response = await handle.app.request(
        "/v1/sessions/session_1/abort",
        {
          body: JSON.stringify({}),
          headers: {
            ...authHeaders(),
            "content-type": "application/json",
            "x-ohbaby-client-id": "client_web",
          },
          method: "POST",
        },
      );

      expect(response.status).toBe(400);
      expect(backend.abortedRunIds).toEqual([]);
    } finally {
      await handle.dispose();
    }
  });

  it("does not abort a completed run", async () => {
    const backend = new FakeBackend({
      ...emptySnapshot(),
      activeSessionId: "session_1",
      runs: [
        {
          id: "run_completed",
          sessionId: "session_1",
          startedAt: timestamp,
          status: { kind: "idle" },
          updatedAt: timestamp,
        },
      ],
    });
    const handle = createApp(backend);
    await handle.start();
    try {
      await handle.app.request("/v1/clients", {
        body: JSON.stringify({
          clientId: "client_web",
          startupIntent: { resumeSessionId: "session_1" },
        }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
        },
        method: "POST",
      });
      const response = await handle.app.request(
        "/v1/sessions/session_1/abort",
        {
          body: JSON.stringify({
            runtimeEpoch: "test-epoch",
            bindingGeneration: 1,
            runId: "run_completed",
          }),
          headers: {
            ...authHeaders(),
            "content-type": "application/json",
            "x-ohbaby-client-id": "client_web",
          },
          method: "POST",
        },
      );

      expect(response.status).toBe(409);
      expect(backend.abortedRunIds).toEqual([]);
    } finally {
      await handle.dispose();
    }
  });

  it("rejects an unknown runId without aborting the active run", async () => {
    const backend = new FakeBackend({
      ...emptySnapshot(),
      activeSessionId: "session_1",
      runs: [
        {
          id: "run_1",
          sessionId: "session_1",
          startedAt: timestamp,
          status: { kind: "running", runId: "run_1" },
          updatedAt: timestamp,
        },
      ],
      status: { kind: "running", runId: "run_1" },
    });
    const handle = createApp(backend);
    await handle.start();
    try {
      await handle.app.request("/v1/clients", {
        body: JSON.stringify({
          clientId: "client_web",
          startupIntent: { resumeSessionId: "session_1" },
        }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
        },
        method: "POST",
      });
      const response = await handle.app.request(
        "/v1/sessions/session_1/abort",
        {
          body: JSON.stringify({
            runtimeEpoch: "test-epoch",
            bindingGeneration: 1,
            runId: "run_unknown",
          }),
          headers: {
            ...authHeaders(),
            "content-type": "application/json",
            "x-ohbaby-client-id": "client_web",
          },
          method: "POST",
        },
      );

      expect(response.status).toBe(409);
      expect(backend.abortedRunIds).toEqual([]);
    } finally {
      await handle.dispose();
    }
  });

  it("aborts a second session run when global status points at another run", async () => {
    const backend = new FakeBackend({
      ...emptySnapshot(),
      activeSessionId: "session_1",
      runs: [
        {
          id: "run_1",
          sessionId: "session_1",
          startedAt: timestamp,
          status: { kind: "running", runId: "run_1" },
          updatedAt: timestamp,
        },
        {
          id: "run_2",
          sessionId: "session_2",
          startedAt: timestamp,
          status: { kind: "running", runId: "run_2" },
          updatedAt: timestamp,
        },
      ],
      status: { kind: "running", runId: "run_1" },
    });
    const handle = createApp(backend);
    await handle.start();
    try {
      await handle.app.request("/v1/clients", {
        body: JSON.stringify({
          clientId: "client_web",
          startupIntent: { resumeSessionId: "session_2" },
        }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
        },
        method: "POST",
      });

      const response = await handle.app.request(
        "/v1/sessions/session_2/abort",
        {
          body: JSON.stringify({
            runtimeEpoch: "test-epoch",
            bindingGeneration: 1,
            runId: "run_2",
          }),
          headers: {
            ...authHeaders(),
            "content-type": "application/json",
            "x-ohbaby-client-id": "client_web",
          },
          method: "POST",
        },
      );

      expect(response.status).toBe(200);
      expect(backend.abortedRunIds).toEqual(["run_2"]);
    } finally {
      await handle.dispose();
    }
  });

  it.each([
    { body: [], label: "an array body" },
    { body: null, label: "a null body" },
    { body: { runId: null }, label: "a null runId" },
    { body: { runId: 42 }, label: "a numeric runId" },
    { body: { runId: "   " }, label: "a blank runId" },
  ])("rejects $label without aborting the active run", async ({ body }) => {
    const backend = new FakeBackend({
      ...emptySnapshot(),
      activeSessionId: "session_1",
      runs: [
        {
          id: "run_1",
          sessionId: "session_1",
          startedAt: timestamp,
          status: { kind: "running", runId: "run_1" },
          updatedAt: timestamp,
        },
      ],
      status: { kind: "running", runId: "run_1" },
    });
    const handle = createApp(backend);
    await handle.start();
    try {
      await handle.app.request("/v1/clients", {
        body: JSON.stringify({
          clientId: "client_web",
          startupIntent: { resumeSessionId: "session_1" },
        }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
        },
        method: "POST",
      });

      const response = await handle.app.request(
        "/v1/sessions/session_1/abort",
        {
          body: JSON.stringify(body),
          headers: {
            ...authHeaders(),
            "content-type": "application/json",
            "x-ohbaby-client-id": "client_web",
          },
          method: "POST",
        },
      );

      expect(response.status).toBe(400);
      expect(backend.abortedRunIds).toEqual([]);
    } finally {
      await handle.dispose();
    }
  });

  it("rejects an abort when the requested run belongs to another session", async () => {
    const backend = new FakeBackend({
      ...emptySnapshot(),
      activeSessionId: "session_2",
      runs: [
        {
          id: "run_2",
          sessionId: "session_2",
          startedAt: timestamp,
          status: { kind: "running", runId: "run_2" },
          updatedAt: timestamp,
        },
      ],
      status: { kind: "running", runId: "run_2" },
    });
    const handle = createApp(backend);
    await handle.start();
    try {
      await handle.app.request("/v1/clients", {
        body: JSON.stringify({
          clientId: "client_web",
          startupIntent: { resumeSessionId: "session_1" },
        }),
        headers: {
          ...authHeaders(),
          "content-type": "application/json",
        },
        method: "POST",
      });
      const response = await handle.app.request(
        "/v1/sessions/session_1/abort",
        {
          body: JSON.stringify({
            runtimeEpoch: "test-epoch",
            bindingGeneration: 1,
            runId: "run_2",
          }),
          headers: {
            ...authHeaders(),
            "content-type": "application/json",
            "x-ohbaby-client-id": "client_web",
          },
          method: "POST",
        },
      );

      expect(response.status).toBe(409);
      expect(backend.abortedRunIds).toEqual([]);
    } finally {
      await handle.dispose();
    }
  });

  it("serves web assets with injected bootstrap config", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "ohbaby-web-assets-"));
    await writeFile(
      join(tempDir, "index.html"),
      "<!doctype html><html><head></head><body></body></html>",
      "utf8",
    );
    const handle = createApp(new FakeBackend(), {
      webAssets: { directory: tempDir },
    });
    await handle.start();
    try {
      const response = await handle.app.request("/", {
        headers: { accept: "text/html" },
      });

      expect(response.status).toBe(200);
      const html = await response.text();
      expect(html).toContain("window.__OHBABY__=");
      expect(html).toContain('"token":"token_1"');
      expect(html).toContain('"startupSessionMode":{"type":"fresh"}');
    } finally {
      await handle.dispose();
      await rm(tempDir, { force: true, recursive: true });
    }
  });

  it("serves KaTeX fonts as WOFF2", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "ohbaby-web-assets-"));
    await mkdir(join(tempDir, "assets"));
    await writeFile(join(tempDir, "assets", "KaTeX_Main-Regular.woff2"), "x");
    const handle = createApp(new FakeBackend(), {
      webAssets: { directory: tempDir },
    });
    await handle.start();
    try {
      const response = await handle.app.request(
        "/assets/KaTeX_Main-Regular.woff2",
      );

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("font/woff2");
    } finally {
      await handle.dispose();
      await rm(tempDir, { force: true, recursive: true });
    }
  });

  it("refuses to inject web bootstrap tokens when disabled", async () => {
    const tempDir = await mkdtemp(join(tmpdir(), "ohbaby-web-assets-"));
    await writeFile(
      join(tempDir, "index.html"),
      "<!doctype html><html><head></head><body></body></html>",
      "utf8",
    );
    const handle = createApp(new FakeBackend(), {
      webAssets: { allowTokenInjection: false, directory: tempDir },
    });
    await handle.start();
    try {
      const response = await handle.app.request("/", {
        headers: { accept: "text/html" },
      });

      expect(response.status).toBe(403);
    } finally {
      await handle.dispose();
      await rm(tempDir, { force: true, recursive: true });
    }
  });
});

it("validates session reasoning and forwards raw choices through REST", async () => {
  const update = vi.fn(
    (input: {
      sessionId: string;
      reasoning: Parameters<
        UiBackendClient["updateSessionReasoning"]
      >[0]["reasoning"];
    }) =>
      Promise.resolve({
        id: input.sessionId,
        reasoning: input.reasoning ?? undefined,
        messages: [],
        title: "test",
        createdAt: "now",
        updatedAt: "now",
      }),
  );
  const backend = Object.assign(new FakeBackend(), {
    updateSessionReasoning: update,
  });
  const handle = createApp(backend);
  await handle.start();
  try {
    const headers = {
      ...authHeaders(),
      "content-type": "application/json",
      "x-ohbaby-client-id": "reasoning-client",
    };
    await handle.app.request("/v1/clients", {
      method: "POST",
      headers,
      body: JSON.stringify({ clientId: "reasoning-client" }),
    });
    for (const reasoning of [{ enabled: false, effort: "low" }, null]) {
      const response = await handle.app.request("/v1/sessions/s/reasoning", {
        method: "PATCH",
        headers,
        body: JSON.stringify({ reasoning }),
      });
      expect(response.status).toBe(200);
    }
    for (const reasoning of [
      { effort: "none" },
      { enabled: "false" },
      "high",
      { wire: "openai" },
    ]) {
      const response = await handle.app.request("/v1/sessions/s/reasoning", {
        method: "PATCH",
        headers,
        body: JSON.stringify({ reasoning }),
      });
      expect(response.status).toBe(400);
    }
    expect(update.mock.calls).toEqual([
      [{ sessionId: "s", reasoning: { enabled: false, effort: "low" } }],
      [{ sessionId: "s", reasoning: null }],
    ]);
  } finally {
    await handle.dispose();
  }
});

it("forwards session renames through REST and maps refusals to 400", async () => {
  const rename = vi.fn(
    (input: Parameters<UiBackendClient["renameSession"]>[0]) =>
      input.title === "bad"
        ? Promise.reject(new Error("Title is required"))
        : Promise.resolve({
            id: input.sessionId,
            title: input.title,
            messages: [],
            createdAt: "now",
            updatedAt: "now",
          }),
  );
  const backend = Object.assign(new FakeBackend(), { renameSession: rename });
  const handle = createApp(backend);
  await handle.start();
  try {
    const headers = {
      ...authHeaders(),
      "content-type": "application/json",
      "x-ohbaby-client-id": "rename-client",
    };
    const patch = (
      body: unknown,
      requestHeaders: Record<string, string> = headers,
    ): Promise<Response> =>
      Promise.resolve(
        handle.app.request("/v1/sessions/s/title", {
          method: "PATCH",
          headers: requestHeaders,
          body: JSON.stringify(body),
        }),
      );
    expect((await patch({ title: "Renamed" })).status).toBe(409);
    await handle.app.request("/v1/clients", {
      method: "POST",
      headers,
      body: JSON.stringify({ clientId: "rename-client" }),
    });
    const ok = await patch({ title: "Renamed" });
    expect(ok.status).toBe(200);
    await expect(ok.json()).resolves.toMatchObject({
      ok: true,
      session: { id: "s", title: "Renamed" },
    });
    expect((await patch({})).status).toBe(400);
    expect((await patch({ title: 3 })).status).toBe(400);
    expect((await patch({ title: "bad" })).status).toBe(400);
    expect(
      (
        await patch(
          { title: "Renamed" },
          { ...headers, authorization: "Bearer wrong" },
        )
      ).status,
    ).toBe(401);
    expect(rename.mock.calls).toEqual([
      [{ sessionId: "s", title: "Renamed" }],
      [{ sessionId: "s", title: "bad" }],
    ]);
  } finally {
    await handle.dispose();
  }
});

it("forwards seen marks over RPC, also during an idle check", async () => {
  const markSessionSeen = vi.fn(() => Promise.resolve());
  const backend = Object.assign(new FakeBackend(), { markSessionSeen });
  const handle = createApp(backend, {
    tryEnterMaintenanceAdmission: () => undefined,
  });
  await handle.start();
  try {
    const call = (params: readonly unknown[]): Promise<Response> =>
      Promise.resolve(
        handle.app.request("/api/rpc", {
          method: "POST",
          headers: { ...authHeaders(), "content-type": "application/json" },
          body: JSON.stringify({
            id: "1",
            clientId: "tui",
            method: "markSessionSeen",
            params,
          }),
        }),
      );
    const input = { sessionId: "s", endedAt: "2027-01-01T00:00:00.000Z" };
    const ok = await call([input]);
    expect(ok.status).toBe(200);
    await expect(ok.json()).resolves.toMatchObject({ ok: true });
    for (const params of [
      [],
      [{ sessionId: "s" }],
      [{ ...input, endedAt: "soon" }],
      [{ ...input, sessionId: " " }],
    ]) {
      const refused = await call(params);
      expect(refused.status).toBe(400);
      await expect(refused.json()).resolves.toMatchObject({
        error: { code: "INVALID_QUERY" },
      });
    }
    expect(markSessionSeen.mock.calls).toEqual([[input]]);
  } finally {
    await handle.dispose();
  }
});

describe("session export transports", () => {
  const artifact = {
    filename: "archived-session.html",
    mimeType: "text/html",
    content: "<!doctype html><p>archived &amp; 完整</p>",
    messageCount: 2,
  };

  async function withExportApp(
    run: (
      handle: ReturnType<typeof createApp>,
      backend: FakeBackend,
    ) => Promise<void>,
  ): Promise<void> {
    const backend = new FakeBackend();
    Object.assign(backend, { exportSession: () => Promise.resolve(artifact) });
    const handle = createApp(backend);
    await handle.start();
    try {
      const registration = await handle.app.request("/v1/clients", {
        method: "POST",
        headers: { ...authHeaders(), "content-type": "application/json" },
        body: JSON.stringify({ clientId: "export_client" }),
      });
      expect(registration.status).toBe(200);
      await run(handle, backend);
    } finally {
      await handle.dispose();
    }
  }

  const headers = (): Record<string, string> => ({
    ...authHeaders(),
    "x-ohbaby-client-id": "export_client",
  });
  const rpc = (
    handle: ReturnType<typeof createApp>,
    params: unknown[],
    clientId = "export_client",
  ): Response | Promise<Response> =>
    handle.app.request("/api/rpc", {
      method: "POST",
      headers: { ...authHeaders(), "content-type": "application/json" },
      body: JSON.stringify({
        id: "export_rpc",
        clientId,
        method: "exportSession",
        params,
      }),
    });

  it.each([
    { label: "missing token", requestHeaders: {}, status: 401 },
    {
      label: "invalid token",
      requestHeaders: {
        authorization: "Bearer wrong",
        "x-ohbaby-client-id": "export_client",
      },
      status: 401,
    },
    {
      label: "missing client header",
      requestHeaders: authHeaders(),
      status: 400,
    },
    {
      label: "unknown client",
      requestHeaders: { ...authHeaders(), "x-ohbaby-client-id": "unknown" },
      status: 409,
    },
  ])("rejects $label before exporting", async ({ requestHeaders, status }) => {
    await withExportApp(async (handle, backend) => {
      const exportSession = vi.fn(() => Promise.resolve(artifact));
      Object.assign(backend, { exportSession });
      const response = await handle.app.request(
        "/v1/sessions/archived/export?format=html",
        { headers: requestHeaders },
      );
      expect(response.status).toBe(status);
      expect(exportSession).not.toHaveBeenCalled();
    });
  });

  it("requires the client header even when a query clientId is supplied", async () => {
    await withExportApp(async (handle) => {
      const response = await handle.app.request(
        "/v1/sessions/archived/export?format=html&clientId=export_client",
        { headers: authHeaders() },
      );
      expect(response.status).toBe(400);
    });
  });

  it.each(["", "?format=xml"])(
    "rejects invalid REST format %s with a stable code",
    async (query) => {
      await withExportApp(async (handle, backend) => {
        const exportSession = vi.fn(() => Promise.resolve(artifact));
        Object.assign(backend, { exportSession });
        const response = await handle.app.request(
          `/v1/sessions/archived/export${query}`,
          { headers: headers() },
        );
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({
          ok: false,
          error: { code: "INVALID_FORMAT" },
        });
        expect(exportSession).not.toHaveBeenCalled();
      });
    },
  );

  it.each(["html", "jsonl"] as const)(
    "REST and RPC return %s for an unselected archived session without selecting it or emitting events",
    async (format) => {
      await withExportApp(async (handle, backend) => {
        const observed: unknown[] = [];
        const exportSession = vi.fn((input: unknown) => {
          observed.push(input);
          return Promise.resolve(artifact);
        });
        Object.assign(backend, { exportSession });
        const initialize = vi.fn();
        Object.assign(backend, { initializeSession: initialize });
        const select = vi.spyOn(backend, "selectSession");
        const events: unknown[] = [];
        const unsubscribe = backend.subscribeEvents((event) =>
          events.push(event),
        );
        const before = await backend.getSnapshot();
        const rest = await handle.app.request(
          `/v1/sessions/archived%2Fsession/export?format=${format}`,
          { headers: headers() },
        );
        expect(rest.status).toBe(200);
        expect(await rest.json()).toEqual({ ok: true, export: artifact });
        const response = await rpc(handle, [
          { sessionId: "archived/session", format },
        ]);
        expect(response.status).toBe(200);
        expect(await response.json()).toEqual({
          id: "export_rpc",
          ok: true,
          result: artifact,
        });
        expect(observed).toEqual([
          { sessionId: "archived/session", format },
          { sessionId: "archived/session", format },
        ]);
        expect(initialize).not.toHaveBeenCalled();
        expect(select).not.toHaveBeenCalled();
        expect(await backend.getSnapshot()).toEqual(before);
        expect(events).toEqual([]);
        unsubscribe();
      });
    },
  );

  it.each([
    ["SESSION_NOT_FOUND", 404],
    ["EMPTY_SESSION", 400],
    ["SUBAGENT_SESSION", 400],
    ["INVALID_ARGUMENT", 400],
    ["INVALID_FORMAT", 400],
    ["UNEXPECTED_FAILURE", 500],
  ] as const)(
    "preserves %s and HTTP %s on REST and RPC",
    async (code, status) => {
      await withExportApp(async (handle, backend) => {
        Object.assign(backend, {
          exportSession: () =>
            Promise.reject(Object.assign(new Error("export failed"), { code })),
        });
        const rest = await handle.app.request(
          "/v1/sessions/archived/export?format=html",
          { headers: headers() },
        );
        const response = await rpc(handle, [
          { sessionId: "archived", format: "html" },
        ]);
        for (const result of [rest, response]) {
          expect(result.status).toBe(status);
          expect(await result.json()).toMatchObject({
            ok: false,
            error: { code, message: "export failed" },
          });
        }
      });
    },
  );

  it.each([
    { params: [], code: "INVALID_ARGUMENT" },
    { params: [null], code: "INVALID_ARGUMENT" },
    { params: [[]], code: "INVALID_ARGUMENT" },
    { params: [{ sessionId: "archived" }], code: "INVALID_FORMAT" },
    {
      params: [{ sessionId: "archived", format: "xml" }],
      code: "INVALID_FORMAT",
    },
    { params: [{ sessionId: " ", format: "html" }], code: "INVALID_ARGUMENT" },
    { params: [{ sessionId: 1, format: "jsonl" }], code: "INVALID_ARGUMENT" },
  ])(
    "rejects malformed RPC export arguments $params",
    async ({ params, code }) => {
      await withExportApp(async (handle, backend) => {
        const exportSession = vi.fn(() => Promise.resolve(artifact));
        Object.assign(backend, { exportSession });
        const response = await rpc(handle, params);
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({
          ok: false,
          error: { code },
        });
        expect(exportSession).not.toHaveBeenCalled();
      });
    },
  );

  it("rejects unregistered RPC export without adding a universal RPC registration barrier", async () => {
    await withExportApp(async (handle, backend) => {
      const exportSession = vi.fn(() => Promise.resolve(artifact));
      Object.assign(backend, { exportSession });
      const response = await rpc(
        handle,
        [{ sessionId: "archived", format: "html" }],
        "unknown",
      );
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        ok: false,
        error: { code: "CLIENT_NOT_REGISTERED" },
      });
      expect(exportSession).not.toHaveBeenCalled();
      const legacy = await handle.app.request("/api/rpc", {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({
          id: "legacy",
          clientId: "unknown",
          method: "getSessionIndex",
          params: [],
        }),
      });
      expect(legacy.status).toBe(200);
    });
  });

  it("documents export format and response contract in OpenAPI", async () => {
    await withExportApp(async (handle) => {
      const document = (await (await handle.app.request("/doc")).json()) as {
        paths: Record<string, unknown>;
      };
      expect(document.paths["/v1/sessions/{id}/export"]).toMatchObject({
        get: {
          parameters: expect.arrayContaining([
            {
              in: "query",
              name: "format",
              required: true,
              schema: { enum: ["html", "jsonl"], type: "string" },
            },
          ]) as unknown,
          responses: {
            "200": {
              content: {
                "application/json": {
                  schema: {
                    properties: {
                      export: {
                        properties: {
                          content: { type: "string" },
                          messageCount: { type: "integer" },
                        },
                      },
                    },
                  },
                },
              },
            },
            "400": {},
            "401": {},
            "404": {},
            "409": {},
            "500": {},
          },
        },
      });
    });
  });
});

it("saves session model selections and exposes the requested session model through REST", async () => {
  const session = {
    id: "s",
    messages: [],
    title: "test",
    createdAt: "now",
    updatedAt: "now",
  };
  const selected: (string | null)[] = [];
  const queries: ({ readonly sessionId?: string } | undefined)[] = [];
  const backend = Object.assign(new FakeBackend(), {
    updateSessionModel: (input: {
      sessionId: string;
      modelEntryId: string | null;
    }) => {
      if (input.modelEntryId === "missing")
        throw Object.assign(new Error("Model not found"), {
          code: "MODEL_NOT_FOUND",
        });
      selected.push(input.modelEntryId);
      return Promise.resolve({
        ...session,
        modelEntryId: input.modelEntryId ?? undefined,
      });
    },
    getCurrentModel: (input?: { readonly sessionId?: string }) => {
      queries.push(input);
      return Promise.resolve({
        id: "model-a",
        source: "explicit" as const,
        provider: "test",
        model: "one",
        baseUrl: "http://localhost",
        interfaceProvider: "openai-compatible" as const,
      });
    },
  });
  const handle = createApp(backend);
  await handle.start();
  const headers = {
    ...authHeaders(),
    "content-type": "application/json",
    "x-ohbaby-client-id": "model-client",
  };
  try {
    await handle.app.request("/v1/clients", {
      method: "POST",
      headers,
      body: JSON.stringify({ clientId: "model-client" }),
    });
    for (const modelEntryId of ["model-a", null]) {
      const response = await handle.app.request("/v1/sessions/s/model", {
        method: "PATCH",
        headers,
        body: JSON.stringify({ modelEntryId }),
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        ok: true,
        session: { id: "s" },
      });
    }
    for (const body of [
      {},
      { modelEntryId: "" },
      { modelEntryId: 5 },
      { modelEntryId: " " },
    ]) {
      expect(
        (
          await handle.app.request("/v1/sessions/s/model", {
            method: "PATCH",
            headers,
            body: JSON.stringify(body),
          })
        ).status,
      ).toBe(400);
    }
    const missing = await handle.app.request("/v1/sessions/s/model", {
      method: "PATCH",
      headers,
      body: JSON.stringify({ modelEntryId: "missing" }),
    });
    expect(await missing.json()).toMatchObject({
      ok: false,
      error: { code: "MODEL_NOT_FOUND" },
    });
    const current = await handle.app.request("/v1/model?sessionId=s", {
      headers,
    });
    expect(await current.json()).toMatchObject({
      ok: true,
      model: { id: "model-a", source: "explicit" },
    });
    expect(queries.at(-1)).toEqual({ sessionId: "s" });
    expect(selected).toEqual(["model-a", null]);
  } finally {
    await handle.dispose();
  }
});

it.each(["REST", "image", "RPC", "Skill"])(
  "validates and persists %s draft workspaces before accepting the first prompt",
  async (transport) => {
    const root = await realpath(
      await mkdtemp(join(tmpdir(), "ohbaby-draft-roots-")),
    );
    const a = join(root, "a"),
      b = join(root, "b");
    vi.stubEnv("OHBABY_HOME", join(root, "home"));
    const skill = join(a, ".ohbaby", "skills", "review");
    await mkdir(skill, { recursive: true });
    await writeFile(
      join(skill, "SKILL.md"),
      "---\nname: review\ndescription: Local review\nuser-invocable: true\n---\nReview this.",
    );
    const backend = createPersistentUiBackendClient({
      workdir: a,
      dbPath: join(root, "agent.db"),
      llmClient: createOneShotLlmClient("done"),
    });
    const handle = createDaemonServerApp({ backend, authToken });
    const clientId = "workspace-editor";
    async function post(
      route: string,
      body: unknown,
    ): Promise<Record<string, unknown>> {
      const result = await handle.app.request(route, {
        method: "POST",
        headers: {
          ...authHeaders(),
          "x-ohbaby-client-id": clientId,
          "content-type": "application/json",
        },
        body: JSON.stringify(body),
      });
      return (await result.json()) as Record<string, unknown>;
    }
    const submit = (): Promise<Record<string, unknown>> => {
      const opts = {
        clientRequestId: crypto.randomUUID(),
        initialWorkspaces: {
          workspaceDirectory: a,
          additionalWorkspaceDirectories: [b, a, b],
        },
      };
      switch (transport) {
        case "RPC":
          return post("/api/rpc", {
            id: "rpc",
            clientId,
            method: "submitPromptAccepted",
            params: ["hello", opts],
          });
        case "image":
          return post("/v1/prompts/images", {
            ...opts,
            text: "hello",
            images: [
              {
                name: "hello.png",
                mimeType: "image/png",
                data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
              },
            ],
          });
        case "Skill":
          return post("/v1/commands", {
            ...opts,
            clientInvocationId: crypto.randomUUID(),
            surface: "tui",
            path: ["review"],
            argv: [],
            raw: "/review",
            rawArgs: "",
            commandId: "skill.review",
          });
        default:
          return post("/v1/prompts", { ...opts, text: "hello" });
      }
    };
    try {
      await handle.start();
      expect(
        await post("/v1/clients", {
          clientId,
          startupIntent: { startupSessionMode: { type: "fresh" } },
        }),
      ).toMatchObject({ ok: true });
      const rejected = await submit();
      expect(rejected).toHaveProperty(
        "error.message",
        expect.stringContaining(b),
      );
      expect(rejected).toHaveProperty(
        "error.code",
        transport === "Skill"
          ? "EXECUTION_ERROR"
          : "PROMPT_SUBMISSION_REJECTED",
      );
      expect(listGlobalSessions().sessions).toHaveLength(0);
      await mkdir(b);
      const response = await submit();
      const receipt = (response.promptReceipt ??
        response.result ??
        response) as UiPromptSubmission;
      expect(receipt, JSON.stringify(response)).toHaveProperty("promptId");
      expect(getGlobalSession(receipt.sessionId)).toMatchObject({
        workspaceDirectory: a,
        additionalWorkspaceDirectories: [b],
      });
      expect(
        (await backend.waitForPrompt(receipt.promptId)).prompt.status,
      ).toBe("succeeded");
      expect(listGlobalSessions().sessions).toHaveLength(1);
    } finally {
      await handle.dispose();
      await backend.dispose();
      closePersistentUiBackendDatabase();
      vi.unstubAllEnvs();
      await rm(root, { recursive: true, force: true });
    }
  },
);
