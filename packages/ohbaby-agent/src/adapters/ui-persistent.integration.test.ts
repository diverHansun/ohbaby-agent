import { contentHash, storeBlob } from "../services/file-history/blobs.js";
import {
  recordFileWrite,
  listFileHistory,
} from "../services/file-history/store.js";
import { rewindWriterReleaseFailed } from "../observability/events.js";
import { readUndo } from "../services/session/rewind-undo.js";
import { ensureDefaultDirectory } from "../paths/default-directory.js";
import { ensureSessionStorage, SCRATCH_DIR } from "../paths/session-storage.js";
import { SandboxManager } from "../sandbox/index.js";
import { SessionSubagentHost } from "../agents/subagent-host.js";
import { DatabasePromptSubmissionStore } from "../runtime/prompt-scheduler/database-store.js";
import { DatabaseCurrentRunInputStore } from "../runtime/prompt-scheduler/current-run-inputs.js";
import { DatabaseSubagentExecutionStore } from "../agents/subagents/execution-store.js";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  chmod,
  readFile,
  realpath,
  symlink,
  stat,
  mkdir,
  mkdtemp,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  latestTurnEnd,
  type UiEvent,
  type UiPromptReceipt,
  type UiRun,
} from "ohbaby-sdk";
import type {
  InterfaceProviderRequest,
  InterfaceProviderStreamEvent,
} from "ohbaby-llm";
import type { LLMClientInstance } from "ohbaby-llm";
import {
  closeDatabase,
  getDatabase,
  schema,
} from "../services/database/index.js";
import { createDatabaseRunLedger } from "../runtime/run-ledger/index.js";
import {
  createDatabaseMessageStore,
  insertMessageRow,
  insertPartRow,
} from "../core/message/database-store.js";
import { createSqliteGoalPersistence, GoalService } from "../goals/index.js";
import {
  goalTodoWorkScopeId,
  recoverTodosFromMessages,
} from "../tools/todo.js";
import type { HookExecutor } from "../runtime/run-manager/index.js";
import type { SnapshotService } from "../snapshot/index.js";
import {
  createTemporarySessionTitle,
  commitSessionWorkspaceMove,
  planSessionWorkspaceMove,
  listGlobalSessions,
  searchGlobalSessions,
} from "../services/session/index.js";
import {
  createPersistentUiBackendClient,
  type PersistentUiBackendClient,
} from "./ui-persistent.js";

import * as uiInProcess from "./ui-inprocess.js";
import { SessionViewOwner } from "./ui-state/session-view.js";

function required<T>(value: T | undefined | null): T {
  if (value === undefined || value === null)
    throw new Error("Missing expected value");
  return value;
}

interface FakeSdkClient {
  readonly kind: "fake";
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  reject(error: unknown): void;
  resolve(value: T | PromiseLike<T>): void;
}

const TITLE_GENERATION_PROMPT_MARKER =
  "Write a short conversation title that identifies the user's task.";

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((innerResolve, innerReject) => {
    resolve = innerResolve;
    reject = innerReject;
  });
  return { promise, reject, resolve };
}

function createProviderStream(
  events: readonly InterfaceProviderStreamEvent[],
): AsyncGenerator<InterfaceProviderStreamEvent, void, unknown> {
  return (async function* (): AsyncGenerator<
    InterfaceProviderStreamEvent,
    void,
    unknown
  > {
    for (const event of events) {
      yield await Promise.resolve(event);
    }
  })();
}

function createFakeLLMClient(
  events: readonly InterfaceProviderStreamEvent[],
): LLMClientInstance<FakeSdkClient> {
  return {
    provider: {
      id: "fake",
      kind: "openai-compatible",
      client: { kind: "fake" },
      streamResponse(
        request: InterfaceProviderRequest,
      ): Promise<AsyncIterable<InterfaceProviderStreamEvent>> {
        if (isSessionTitleGenerationRequest(request)) {
          return Promise.resolve(
            createProviderStream([
              {
                textDelta: titleTextForSessionTitleRequest(request),
                finishReason: "stop",
              },
            ]),
          );
        }
        return Promise.resolve(createProviderStream(events));
      },
      isAbortError(): boolean {
        return false;
      },
    },
    config: {
      provider: "fake",
      model: "fake-model",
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
      temperature: 0,
      maxTokens: 128,
    },
  };
}

function createBlockingLLMClient(input: {
  readonly release: Promise<undefined>;
  readonly started: Deferred<undefined>;
  readonly text: string;
}): LLMClientInstance<FakeSdkClient> {
  return {
    provider: {
      id: "fake",
      kind: "openai-compatible",
      client: { kind: "fake" },
      streamResponse(
        request: InterfaceProviderRequest,
      ): Promise<AsyncIterable<InterfaceProviderStreamEvent>> {
        if (isSessionTitleGenerationRequest(request)) {
          return Promise.resolve(
            createProviderStream([
              {
                textDelta: titleTextForSessionTitleRequest(request),
                finishReason: "stop",
              },
            ]),
          );
        }
        input.started.resolve(undefined);
        return Promise.resolve(
          (async function* (): AsyncGenerator<
            InterfaceProviderStreamEvent,
            void,
            unknown
          > {
            await input.release;
            yield { textDelta: input.text, finishReason: "stop" };
          })(),
        );
      },
      isAbortError(): boolean {
        return false;
      },
    },
    config: {
      provider: "fake",
      model: "fake-model",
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
      temperature: 0,
      maxTokens: 128,
    },
  };
}

function createConcurrentBlockingLLMClient(input: {
  readonly release: Promise<undefined>;
  readonly onStarted: (request: InterfaceProviderRequest) => void;
}): LLMClientInstance<FakeSdkClient> {
  return {
    provider: {
      id: "fake",
      kind: "openai-compatible",
      client: { kind: "fake" },
      streamResponse(
        request: InterfaceProviderRequest,
      ): Promise<AsyncIterable<InterfaceProviderStreamEvent>> {
        if (isSessionTitleGenerationRequest(request)) {
          return Promise.resolve(
            createProviderStream([
              {
                textDelta: titleTextForSessionTitleRequest(request),
                finishReason: "stop",
              },
            ]),
          );
        }
        input.onStarted(request);
        return Promise.resolve(
          (async function* (): AsyncGenerator<
            InterfaceProviderStreamEvent,
            void,
            unknown
          > {
            await input.release;
            yield { textDelta: "done", finishReason: "stop" };
          })(),
        );
      },
      isAbortError(): boolean {
        return false;
      },
    },
    config: {
      provider: "fake",
      model: "fake-model",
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
      temperature: 0,
      maxTokens: 128,
    },
  };
}

function createFailingLLMClient(
  error: Error & { readonly status?: number },
): LLMClientInstance<FakeSdkClient> {
  const client = createFakeLLMClient([]);
  return {
    ...client,
    provider: {
      ...client.provider,
      streamResponse(
        request: InterfaceProviderRequest,
      ): Promise<AsyncIterable<InterfaceProviderStreamEvent>> {
        if (isSessionTitleGenerationRequest(request)) {
          return Promise.resolve(
            createProviderStream([
              { textDelta: "Failure", finishReason: "stop" },
            ]),
          );
        }
        return Promise.reject(error);
      },
    },
  };
}

function createConcurrentMixedOutcomeLLMClient(input: {
  readonly release: Promise<undefined>;
  readonly blockedStarted: Deferred<undefined>;
}): LLMClientInstance<FakeSdkClient> {
  const client = createFakeLLMClient([]);
  return {
    ...client,
    provider: {
      ...client.provider,
      streamResponse(
        request: InterfaceProviderRequest,
      ): Promise<AsyncIterable<InterfaceProviderStreamEvent>> {
        if (isSessionTitleGenerationRequest(request)) {
          return Promise.resolve(
            createProviderStream([
              { textDelta: "Concurrent", finishReason: "stop" },
            ]),
          );
        }
        const text = lastPersistentRequestMessageText(request);
        if (text.includes("fail")) {
          return Promise.reject(
            Object.assign(new Error("Authorization: Bearer secret-token"), {
              status: 401,
            }),
          );
        }
        input.blockedStarted.resolve(undefined);
        return Promise.resolve(
          (async function* (): AsyncGenerator<
            InterfaceProviderStreamEvent,
            void,
            unknown
          > {
            await input.release;
            yield { textDelta: "done", finishReason: "stop" };
          })(),
        );
      },
    },
  };
}

function createAbortableBlockingLLMClient(input: {
  readonly release: Promise<undefined>;
  readonly startedTexts: string[];
  readonly partialText?: string;
}): LLMClientInstance<FakeSdkClient> {
  const abortError = Object.assign(new Error("aborted"), {
    name: "AbortError",
  });
  const client = createFakeLLMClient([]);
  return {
    ...client,
    provider: {
      ...client.provider,
      isAbortError(error: unknown): boolean {
        return error === abortError;
      },
      streamResponse(
        request: InterfaceProviderRequest,
      ): Promise<AsyncIterable<InterfaceProviderStreamEvent>> {
        if (isSessionTitleGenerationRequest(request)) {
          return Promise.resolve(
            createProviderStream([
              { textDelta: "Abort test", finishReason: "stop" },
            ]),
          );
        }
        input.startedTexts.push(lastPersistentRequestMessageText(request));
        return Promise.resolve(
          (async function* (): AsyncGenerator<
            InterfaceProviderStreamEvent,
            void,
            unknown
          > {
            if (input.partialText) yield { textDelta: input.partialText };
            if (request.signal?.aborted) throw abortError;
            await Promise.race([
              input.release,
              new Promise<never>((_resolve, reject) => {
                request.signal?.addEventListener(
                  "abort",
                  () => {
                    reject(abortError);
                  },
                  { once: true },
                );
              }),
            ]);
            if (request.signal?.aborted) {
              throw abortError;
            }
            yield { textDelta: "done", finishReason: "stop" };
          })(),
        );
      },
    },
  };
}

function createDelayedAbortSettlementLLMClient(input: {
  readonly abortObserved: Deferred<undefined>;
  readonly settleAbortedRun: Promise<undefined>;
  readonly startedTexts: string[];
}): LLMClientInstance<FakeSdkClient> {
  const abortError = Object.assign(new Error("aborted"), {
    name: "AbortError",
  });
  const client = createFakeLLMClient([]);
  return {
    ...client,
    provider: {
      ...client.provider,
      isAbortError(error: unknown): boolean {
        return error === abortError;
      },
      streamResponse(
        request: InterfaceProviderRequest,
      ): Promise<AsyncIterable<InterfaceProviderStreamEvent>> {
        if (isSessionTitleGenerationRequest(request)) {
          return Promise.resolve(
            createProviderStream([
              { textDelta: "Abort barrier", finishReason: "stop" },
            ]),
          );
        }
        const text = lastPersistentRequestMessageText(request);
        input.startedTexts.push(text);
        if (input.startedTexts.length > 1) {
          return Promise.resolve(
            createProviderStream([
              { textDelta: "continued", finishReason: "stop" },
            ]),
          );
        }
        return Promise.resolve(
          (async function* (): AsyncGenerator<
            InterfaceProviderStreamEvent,
            void,
            unknown
          > {
            await new Promise<void>((resolve) => {
              if (request.signal?.aborted) {
                resolve();
                return;
              }
              request.signal?.addEventListener(
                "abort",
                () => {
                  resolve();
                },
                { once: true },
              );
            });
            input.abortObserved.resolve(undefined);
            await input.settleAbortedRun;
            yield await Promise.reject<InterfaceProviderStreamEvent>(
              abortError,
            );
          })(),
        );
      },
    },
  };
}

function createPermissionSlotLLMClient(input: {
  readonly onBlockedStarted: () => void;
  readonly releaseBlocked: Promise<undefined>;
}): LLMClientInstance<FakeSdkClient> {
  const client = createFakeLLMClient([]);
  return {
    ...client,
    provider: {
      ...client.provider,
      streamResponse(
        request: InterfaceProviderRequest,
      ): Promise<AsyncIterable<InterfaceProviderStreamEvent>> {
        if (isSessionTitleGenerationRequest(request)) {
          return Promise.resolve(
            createProviderStream([
              { textDelta: "Permission wait", finishReason: "stop" },
            ]),
          );
        }
        if (
          lastPersistentRequestMessageText(request) === "permission prompt 1"
        ) {
          return Promise.resolve(
            createProviderStream([
              {
                finishReason: "tool_calls",
                toolCallDeltas: [
                  {
                    argumentsDelta: JSON.stringify({
                      content: "permission one",
                      file_path: ".env.permission-one",
                    }),
                    id: "call_permission_one",
                    index: 0,
                    name: "write",
                  },
                ],
              },
            ]),
          );
        }
        input.onBlockedStarted();
        return Promise.resolve(
          (async function* (): AsyncGenerator<
            InterfaceProviderStreamEvent,
            void,
            unknown
          > {
            await input.releaseBlocked;
            yield { textDelta: "done", finishReason: "stop" };
          })(),
        );
      },
    },
  };
}

function createProviderSubagentControlEvent(input: {
  readonly arguments: Record<string, unknown>;
  readonly callId: string;
  readonly action: "spawn" | "send" | "list";
}): InterfaceProviderStreamEvent {
  return {
    finishReason: "tool_calls",
    toolCallDeltas: [
      {
        argumentsDelta: JSON.stringify({
          action: input.action,
          ...input.arguments,
        }),
        id: input.callId,
        index: 0,
        name: "agent",
      },
    ],
  };
}

function waitForPersistentEvent<T extends UiEvent>(
  client: ReturnType<typeof createPersistentUiBackendClient>,
  predicate: (event: UiEvent) => event is T,
  timeoutMs = 2_000,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const unsubscribeRef: { current?: () => void } = {};
    const timeout = setTimeout(() => {
      unsubscribeRef.current?.();
      reject(new Error("Timed out waiting for UI event"));
    }, timeoutMs);

    unsubscribeRef.current = client.subscribeEvents((event) => {
      if (!predicate(event)) {
        return;
      }
      clearTimeout(timeout);
      unsubscribeRef.current?.();
      resolve(event);
    });
  });
}

function persistentContentToText(content: unknown): string {
  if (content === undefined) {
    return "";
  }
  if (typeof content === "string") {
    return content;
  }
  return JSON.stringify(content);
}

function lastPersistentRequestMessageText(
  request: InterfaceProviderRequest,
): string {
  return persistentContentToText(
    request.messages.findLast(
      (message) =>
        typeof message.content === "string" ||
        !message.content?.some(
          (part) => "source" in part && part.source === "system-reminder",
        ),
    )?.content,
  ).split("\n\n<environment_context>", 1)[0];
}

function allPersistentRequestMessageText(
  request: InterfaceProviderRequest,
): string {
  return JSON.stringify(request.messages);
}

function isPersistentExploreSubagentRequest(
  request: InterfaceProviderRequest,
): boolean {
  return JSON.stringify(request.messages).includes("Task: explore");
}

function createPersistentBackgroundSubagentLLMClient(
  requests: InterfaceProviderRequest[],
): LLMClientInstance<FakeSdkClient> {
  return {
    provider: {
      id: "fake",
      kind: "openai-compatible",
      client: { kind: "fake" },
      streamResponse(
        request: InterfaceProviderRequest,
      ): Promise<AsyncIterable<InterfaceProviderStreamEvent>> {
        requests.push(request);
        if (isPersistentExploreSubagentRequest(request)) {
          return Promise.resolve(
            createProviderStream([
              { textDelta: "background child persisted", finishReason: "stop" },
            ]),
          );
        }
        if (
          lastPersistentRequestMessageText(request).includes(
            "Open persistent background child",
          )
        ) {
          return Promise.resolve(
            createProviderStream([
              createProviderSubagentControlEvent({
                arguments: {
                  description: "Persistent background child",
                  mode: "background",
                  prompt: "Inspect persistent background child files",
                  role: "explore",
                },
                callId: "call_subagent_background",
                action: "spawn",
              }),
            ]),
          );
        }
        return Promise.resolve(
          createProviderStream([
            {
              textDelta: "parent got background subagent",
              finishReason: "stop",
            },
          ]),
        );
      },
      isAbortError(): boolean {
        return false;
      },
    },
    config: {
      provider: "fake",
      model: "fake-model",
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
      temperature: 0,
      maxTokens: 128,
    },
  };
}

function createSequentialFakeLLMClient(
  eventBatches: readonly (readonly InterfaceProviderStreamEvent[])[],
  requests: InterfaceProviderRequest[],
): LLMClientInstance<FakeSdkClient> {
  let nextBatch = 0;

  return {
    provider: {
      id: "fake",
      kind: "openai-compatible",
      client: { kind: "fake" },
      streamResponse(
        request: InterfaceProviderRequest,
      ): Promise<AsyncIterable<InterfaceProviderStreamEvent>> {
        if (isSessionTitleGenerationRequest(request)) {
          return Promise.resolve(
            createProviderStream([
              {
                textDelta: titleTextForSessionTitleRequest(request),
                finishReason: "stop",
              },
            ]),
          );
        }
        if (nextBatch >= eventBatches.length) {
          return Promise.reject(new Error("No fake LLM response configured"));
        }
        requests.push(request);
        const events = eventBatches[nextBatch];
        nextBatch += 1;
        return Promise.resolve(createProviderStream(events));
      },
      isAbortError(): boolean {
        return false;
      },
    },
    config: {
      provider: "fake",
      model: "fake-model",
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
      temperature: 0,
      maxTokens: 128,
    },
  };
}

function isSessionTitleGenerationRequest(
  request: InterfaceProviderRequest,
): boolean {
  return JSON.stringify(request.messages).includes(
    TITLE_GENERATION_PROMPT_MARKER,
  );
}

function titleTextForSessionTitleRequest(
  request: InterfaceProviderRequest,
): string {
  const userMessage = request.messages.find(
    (message) => message.role === "user",
  );
  const content =
    typeof userMessage?.content === "string" ? userMessage.content : "";
  return createTemporarySessionTitle(content);
}

function requireRun(runs: readonly UiRun[], id: string): UiRun {
  const run = runs.find((candidate) => candidate.id === id);
  if (!run) {
    throw new Error(`expected run ${id}`);
  }
  return run;
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timeout = setTimeout(() => {
      reject(new Error(message));
    }, timeoutMs);
    promise.then(
      (value) => {
        clearTimeout(timeout);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timeout);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}

async function tempDir(prefix: string): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  await mkdir(join(directory, "workspace"), { recursive: true });
  return directory;
}

afterEach(() => {
  closeDatabase();
});

describe("createPersistentUiBackendClient", () => {
  it("applies partial startup flags to one resumed session and preserves independent fields on reconnect", async () => {
    const directory = await tempDir("ohbaby-session-settings-");
    const config = {
      dbPath: join(directory, "agent.db"),
      workdir: join(directory, "workspace"),
      enableSnapshots: false,
    };
    let client = createPersistentUiBackendClient(config);
    try {
      const a = await client.createSession();
      const b = await client.createSession();
      await Promise.all([
        client.setPermission({ sessionId: a.id, mode: "plan" }),
        client.setPermission({ sessionId: a.id, level: "full-access" }),
      ]);
      const read = async (
        sessionId: string,
      ): Promise<import("ohbaby-sdk").UiSession | undefined> =>
        (await client.getSessionView?.({ sessionId }))?.session;
      expect(await read(a.id)).toMatchObject({
        executionMode: "plan",
        permissionLevel: "full-access",
      });
      await client.dispose();
      closeDatabase();
      client = createPersistentUiBackendClient({
        ...config,
        resumeSessionId: a.id,
        startupPermission: { mode: "auto" },
      });
      expect(await read(a.id)).toMatchObject({
        executionMode: "auto",
        permissionLevel: "full-access",
      });
      await client.selectSession(b.id);
      expect(await read(b.id)).toMatchObject({
        executionMode: "auto",
        permissionLevel: "default",
      });
      await client.dispose();
      closeDatabase();
      client = createPersistentUiBackendClient({
        ...config,
        resumeSessionId: a.id,
        startupPermission: { level: "default" },
      });
      expect(await read(a.id)).toMatchObject({
        executionMode: "auto",
        permissionLevel: "default",
      });
    } finally {
      await client.dispose();
      closeDatabase();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("persists image-only submissions and reconstructs the same model input after a restart", async () => {
    const directory = await tempDir("ohbaby-prompt-images-");
    vi.stubEnv("OHBABY_HOME", directory);
    const { default: sharp } = await import("sharp");
    const bytes = await sharp({
      create: { width: 4, height: 7, channels: 3, background: "blue" },
    })
      .png()
      .toBuffer();
    const image = {
      name: "shape.png",
      mimeType: "image/png",
      data: bytes.toString("base64"),
    };
    const llmClient = createFakeLLMClient([
      { textDelta: "OK", finishReason: "stop" },
    ]);
    const stream = vi.spyOn(llmClient.provider, "streamResponse");
    const config = {
      dbPath: join(directory, "agent.db"),
      workdir: join(directory, "workspace"),
      llmClient,
    };
    let client = createPersistentUiBackendClient(config);
    try {
      const opts = { images: [image], clientRequestId: "image-request" };
      const { prompt } = await client.submitPromptAndWait("", opts);
      expect(prompt.status).toBe("succeeded");
      expect(prompt.imageNames).toEqual(["shape.png"]);
      const { sessionId, userMessageId } = prompt;
      expect(
        (await client.submitPromptAccepted("", { ...opts, sessionId }))
          .promptId,
      ).toBe(prompt.promptId);
      await expect(
        client.submitPromptAccepted("", {
          ...opts,
          sessionId,
          images: [{ ...image, name: "different.png" }],
        }),
      ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
      await expect(
        client.submitPromptAccepted("", {
          sessionId,
          images: [image, { ...image, data: "AAAA" }],
        }),
      ).rejects.toMatchObject({ code: "PROMPT_SUBMISSION_REJECTED" });
      const row = getDatabase()
        .prepare<{
          images: string;
        }>("SELECT images FROM prompt_submission WHERE prompt_id = ?")
        .get(prompt.promptId);
      expect(
        await readdir(
          join(directory, "sessions", sessionId, "tool-results", "images"),
        ),
      ).toHaveLength(1);
      expect(row?.images).toContain("shape.png");
      expect(row?.images).not.toContain(image.data);
      await client.dispose();
      closeDatabase();
      client = createPersistentUiBackendClient(config);
      await client.initializeSession(sessionId);
      const view = await client.getSessionView?.({ sessionId });
      expect(view?.session.title).toBe("shape.png");
      const parts = view?.session.messages.find(
        (m) => m.id === userMessageId,
      )?.parts;
      const projected = parts?.find((p) => p.type === "image");
      expect(projected).toMatchObject({
        name: "shape.png",
        mimeType: "image/png",
      });
      if (!projected || !client.readPromptImage)
        throw new Error("Missing image preview");
      const preview = await client.readPromptImage(
        sessionId,
        userMessageId,
        projected.imageId,
      );
      expect(preview?.bytes).toEqual(bytes);
      expect(
        await client.readPromptImage(
          sessionId,
          "other-message",
          projected.imageId,
        ),
      ).toBeUndefined();
      expect(
        await client.readPromptImage(
          sessionId,
          userMessageId,
          "../" + projected.imageId,
        ),
      ).toBeUndefined();
      expect(JSON.stringify(parts)).not.toContain(directory);
      const answer = await client.submitPromptAndWait("What colour was it?", {
        sessionId,
      });
      expect(answer.prompt.status).toBe("succeeded");
      const turns = stream.mock.calls
        .map(([request]) => request)
        .filter((request) => !isSessionTitleGenerationRequest(request));
      const imageMessage = {
        role: "user",
        content: [
          {
            type: "image_url",
            image_url: { url: "data:image/png;base64," + image.data },
          },
        ],
      };
      expect(turns[0]?.messages).toContainEqual(imageMessage);
      expect(turns.at(-1)?.messages).toContainEqual(imageMessage);
      await expect(
        client.rewindSession({
          sessionId,
          promptId: answer.prompt.promptId,
          text: " ",
        }),
      ).rejects.toMatchObject({ code: "REWIND_TARGET_INVALID" });
      expect(
        (await client.getSessionView?.({ sessionId }))?.session.messages.some(
          (message) => message.id === answer.prompt.userMessageId,
        ),
      ).toBe(true);
      const imageTarget = { sessionId, promptId: prompt.promptId };
      const { planHash } = await client.previewRewind(imageTarget);
      const imageDirectory = join(
        directory,
        "sessions",
        sessionId,
        "tool-results",
        "images",
      );
      const imagePath = join(
        imageDirectory,
        required((await readdir(imageDirectory)).at(0)),
      );
      await rename(imagePath, imagePath + ".moved");
      await expect(
        client.rewindSession({ ...imageTarget, files: "restore", planHash }),
      ).rejects.toMatchObject({ code: "REWIND_TARGET_INVALID" });
      await rename(imagePath + ".moved", imagePath);
      const filled = await client.rewindSession({
        ...imageTarget,
        files: "restore",
        planHash,
      });
      expect(filled.restoredImages).toEqual([image]);
      await client.undoRewind({
        sessionId,
        revision: required(filled.undoRewindRevision),
      });
      const edit = await client.rewindSession({
        sessionId,
        promptId: prompt.promptId,
        text: "",
      });
      if (!edit.prompt) throw new Error("Expected the image-only replacement");
      expect(
        (await client.waitForPrompt(edit.prompt.promptId)).prompt.status,
      ).toBe("succeeded");
      expect(stream.mock.calls.at(-1)?.[0].messages).toContainEqual(
        imageMessage,
      );
    } finally {
      await client.dispose();
      closeDatabase();
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  });
  it("can retry the same image request after snapshot storage becomes writable", async () => {
    const directory = await tempDir("ohbaby-prompt-image-retry-");
    vi.stubEnv("OHBABY_HOME", directory);
    const client = createPersistentUiBackendClient({
      dbPath: join(directory, "agent.db"),
      workdir: join(directory, "workspace"),
      llmClient: createFakeLLMClient([
        { textDelta: "OK", finishReason: "stop" },
      ]),
    });
    try {
      const { id: sessionId } = await client.createSession();
      const { default: sharp } = await import("sharp");
      const bytes = await sharp({
        create: { width: 2, height: 2, channels: 3, background: "red" },
      })
        .png()
        .toBuffer();
      const options = {
        sessionId,
        clientRequestId: "write-retry",
        images: [
          {
            name: "retry.png",
            mimeType: "image/png",
            data: bytes.toString("base64"),
          },
        ],
      };
      const toolResults = join(
        directory,
        "sessions",
        sessionId,
        "tool-results",
      );
      await mkdir(toolResults, { recursive: true });
      const obstruction = join(toolResults, "images");
      await writeFile(obstruction, "occupied");
      await expect(
        client.submitPromptAccepted("", options),
      ).rejects.toMatchObject({ code: "PROMPT_SUBMISSION_REJECTED" });
      expect(
        getDatabase()
          .prepare("SELECT 1 FROM prompt_submission WHERE client_request_id=?")
          .get(options.clientRequestId),
      ).toBeUndefined();
      await rename(obstruction, join(directory, "obstruction"));
      expect(
        (await client.submitPromptAndWait("", options)).prompt.status,
      ).toBe("succeeded");
    } finally {
      await client.dispose();
      closeDatabase();
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  });
  it.each(["snapshot", "dispose"] as const)(
    "observes an eager startup rejection before a delayed first %s without hiding its failure",
    async (firstOperation) => {
      const directory = await tempDir("ohbaby-persistent-delayed-startup-");
      const original = uiInProcess.createInProcessUiBackendClient;
      let recovery: Promise<unknown> | undefined;
      const factory = vi
        .spyOn(uiInProcess, "createInProcessUiBackendClient")
        .mockImplementation((options) => {
          recovery =
            options && "startupReady" in options
              ? options.startupReady
              : undefined;
          return original(options);
        });
      const unhandled = vi.fn();
      process.on("unhandledRejection", unhandled);
      let client: PersistentUiBackendClient | undefined;
      try {
        client = createPersistentUiBackendClient({
          dbPath: join(directory, "agent.db"),
          llmClient: createFakeLLMClient([]),
          resumeSessionId: "missing-delayed-session",
          workdir: join(directory, "workspace"),
        });
        if (!recovery) throw new Error("Missing startup recovery promise");
        // Observe the source promise, leaving the wrapper's derived startup
        // promise unread until Node has had a turn to report orphan rejections.
        await expect(recovery).rejects.toThrow(
          "Session not found: missing-delayed-session",
        );
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(unhandled).not.toHaveBeenCalled();
        if (firstOperation === "snapshot") {
          await expect(client.getSnapshot()).rejects.toThrow(
            "Session not found: missing-delayed-session",
          );
          await expect(client.dispose()).resolves.toMatchObject({
            status: "confirmed",
            errors: [],
          });
        } else {
          await expect(client.dispose()).resolves.toMatchObject({
            status: "unconfirmed",
            errors: [
              expect.stringContaining(
                "Session not found: missing-delayed-session",
              ),
            ],
          });
        }
      } finally {
        await client?.dispose();
        process.off("unhandledRejection", unhandled);
        factory.mockRestore();
        closeDatabase();
        await rm(directory, { force: true, recursive: true });
      }
    },
  );

  it("does not hide disposal errors after a reported startup failure", async () => {
    const directory = await tempDir("ohbaby-persistent-dispose-failure-");
    const original = uiInProcess.createInProcessUiBackendClient;
    const factory = vi
      .spyOn(uiInProcess, "createInProcessUiBackendClient")
      .mockImplementation((options) => {
        const backend = original(options);
        return {
          ...backend,
          async dispose(): Promise<never> {
            await backend.dispose();
            throw new Error("fixture disposal failed");
          },
        };
      });
    try {
      const client = createPersistentUiBackendClient({
        dbPath: join(directory, "agent.db"),
        llmClient: createFakeLLMClient([]),
        resumeSessionId: "missing-session",
        workdir: join(directory, "workspace"),
      });
      await expect(client.getSnapshot()).rejects.toThrow("Session not found");
      await expect(client.dispose()).resolves.toMatchObject({
        status: "unconfirmed",
        errors: [expect.stringContaining("fixture disposal failed")],
      });
    } finally {
      factory.mockRestore();
      closeDatabase();
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("runs ten sessions through the real backend and admits the eleventh as queued", async () => {
    const directory = await tempDir("ohbaby-persistent-concurrency-");
    const release = createDeferred<undefined>();
    let started = 0;
    const client = createPersistentUiBackendClient({
      dbPath: join(directory, "agent.db"),
      llmClient: createConcurrentBlockingLLMClient({
        onStarted: () => {
          started += 1;
        },
        release: release.promise,
      }),
      workdir: join(directory, "workspace"),
    });
    try {
      const receipts: UiPromptReceipt[] = [];
      for (let index = 1; index <= 11; index += 1) {
        receipts.push(
          await client.submitPromptAccepted(`prompt ${String(index)}`, {
            sessionId: `session_concurrent_${String(index)}`,
          }),
        );
      }

      await vi.waitFor(() => {
        expect(started).toBe(10);
      });
      const snapshot = await client.getSnapshot();
      expect(snapshot.prompts).toHaveLength(11);
      expect(
        snapshot.prompts?.find(
          (prompt) => prompt.promptId === receipts[10]?.promptId,
        ),
      ).toMatchObject({ status: "queued" });

      release.resolve(undefined);
      await Promise.all(
        receipts.map((receipt) => client.waitForPrompt(receipt.promptId)),
      );
      expect(started).toBe(11);
    } finally {
      release.resolve(undefined);
      await client.dispose();
      closeDatabase();
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("keeps a real backend session FIFO while queued prompts remain editable and cancellable", async () => {
    const directory = await tempDir("ohbaby-persistent-prompt-fifo-");
    const release = createDeferred<undefined>();
    const startedTexts: string[] = [];
    const client = createPersistentUiBackendClient({
      dbPath: join(directory, "agent.db"),
      llmClient: createConcurrentBlockingLLMClient({
        onStarted: (request) => {
          startedTexts.push(lastPersistentRequestMessageText(request));
        },
        release: release.promise,
      }),
      workdir: join(directory, "workspace"),
    });
    try {
      const first = await client.submitPromptAccepted("first", {
        sessionId: "session_fifo",
      });
      await vi.waitFor(() => {
        expect(startedTexts).toEqual(["first"]);
      });
      const second = await client.submitPromptAccepted("second", {
        sessionId: "session_fifo",
      });
      const third = await client.submitPromptAccepted("third", {
        sessionId: "session_fifo",
      });
      const snapshot = await client.getSnapshot();
      const queuedSecond = snapshot.prompts?.find(
        (prompt) => prompt.promptId === second.promptId,
      );
      const queuedThird = snapshot.prompts?.find(
        (prompt) => prompt.promptId === third.promptId,
      );
      if (!queuedSecond || !queuedThird) {
        throw new Error("expected queued prompt projections");
      }
      const queuedPromptCount = snapshot.prompts?.length ?? 0;
      expect(queuedSecond.status).toBe("queued");
      const secondLease = await client.acquirePromptEditLease({
        promptId: second.promptId,
      });
      const edited = await client.editQueuedPrompt({
        editLeaseId: secondLease.editLeaseId,
        promptId: second.promptId,
        text: "second edited",
      });
      const cancelled = await client.cancelQueuedPrompt({
        promptId: third.promptId,
      });
      expect(edited.text).toBe("second edited");
      expect(edited.promptId).toBe(second.promptId);
      expect(edited.status).toBe("queued");
      expect(cancelled.status).toBe("cancelled");
      const afterEdit = await client.getSnapshot();
      expect(afterEdit.prompts).toHaveLength(queuedPromptCount);
      expect(
        afterEdit.prompts?.find(
          (prompt) => prompt.promptId === second.promptId,
        ),
      ).toMatchObject({
        promptId: second.promptId,
        status: "queued",
        text: "second edited",
      });

      release.resolve(undefined);
      await Promise.all([
        client.waitForPrompt(first.promptId),
        client.waitForPrompt(second.promptId),
        client.waitForPrompt(third.promptId),
      ]);
      expect(startedTexts).toEqual(["first", "second edited"]);
    } finally {
      release.resolve(undefined);
      await client.dispose();
      closeDatabase();
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("keeps queued same-session text out of the active model context", async () => {
    const directory = await tempDir("ohbaby-persistent-context-isolation-");
    const release = createDeferred<undefined>();
    const requests: InterfaceProviderRequest[] = [];
    const client = createPersistentUiBackendClient({
      dbPath: join(directory, "agent.db"),
      llmClient: createConcurrentBlockingLLMClient({
        onStarted: (request) => {
          requests.push(request);
        },
        release: release.promise,
      }),
      workdir: join(directory, "workspace"),
    });
    try {
      const first = await client.submitPromptAccepted("active context A only", {
        sessionId: "session_context_isolation",
      });
      await vi.waitFor(() => {
        expect(requests).toHaveLength(1);
      });
      const second = await client.submitPromptAccepted(
        "queued context B must not leak",
        { sessionId: "session_context_isolation" },
      );

      const firstContext = allPersistentRequestMessageText(requests[0]);
      expect(firstContext).toContain("active context A only");
      expect(firstContext).not.toContain("queued context B must not leak");

      release.resolve(undefined);
      await Promise.all([
        client.waitForPrompt(first.promptId),
        client.waitForPrompt(second.promptId),
      ]);
      expect(requests).toHaveLength(2);
      const secondContext = allPersistentRequestMessageText(requests[1]);
      expect(secondContext).toContain("active context A only");
      expect(secondContext).toContain("queued context B must not leak");
    } finally {
      release.resolve(undefined);
      await client.dispose();
      closeDatabase();
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("keeps a permission wait in its active slot and leaves the eleventh queued", async () => {
    const directory = await tempDir("ohbaby-persistent-permission-slots-");
    const releaseBlocked = createDeferred<undefined>();
    let blockedStarted = 0;
    const client = createPersistentUiBackendClient({
      dbPath: join(directory, "agent.db"),
      llmClient: createPermissionSlotLLMClient({
        onBlockedStarted: () => {
          blockedStarted += 1;
        },
        releaseBlocked: releaseBlocked.promise,
      }),
      workdir: join(directory, "workspace"),
    });
    try {
      const receipts: UiPromptReceipt[] = [];
      for (let index = 1; index <= 11; index += 1) {
        receipts.push(
          await client.submitPromptAccepted(
            `permission prompt ${String(index)}`,
            { sessionId: `session_permission_${String(index)}` },
          ),
        );
      }

      let snapshot = await client.getSnapshot();
      await vi.waitFor(async () => {
        snapshot = await client.getSnapshot();
        expect(snapshot.permissions).toHaveLength(1);
        expect(blockedStarted).toBe(9);
      });
      expect(
        snapshot.prompts?.filter((prompt) => prompt.status === "running"),
      ).toHaveLength(10);
      const eleventh = snapshot.prompts?.find(
        (prompt) => prompt.promptId === receipts[10]?.promptId,
      );
      expect(eleventh).toMatchObject({ status: "queued" });
      if (!eleventh) {
        throw new Error("expected eleventh queued prompt");
      }

      await client.cancelQueuedPrompt({
        promptId: eleventh.promptId,
      });
      const permission = snapshot.permissions[0];
      await client.abortRun(permission.runId);
      releaseBlocked.resolve(undefined);
      await Promise.all(
        receipts.map((receipt) => client.waitForPrompt(receipt.promptId)),
      );
    } finally {
      releaseBlocked.resolve(undefined);
      await client.dispose();
      closeDatabase();
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("binds a normalized provider failure to the accepted prompt", async () => {
    const directory = await tempDir("ohbaby-persistent-prompt-error-");
    const providerError = Object.assign(new Error("provider unauthorized"), {
      status: 401,
    });
    const client = createPersistentUiBackendClient({
      dbPath: join(directory, "agent.db"),
      llmClient: createFailingLLMClient(providerError),
      workdir: join(directory, "workspace"),
    });
    try {
      const receipt = await client.submitPromptAccepted("fail", {
        sessionId: "session_provider_error",
      });
      const completion = await client.waitForPrompt(receipt.promptId);
      expect(completion.prompt).toMatchObject({
        promptId: receipt.promptId,
        status: "failed",
        error: {
          code: "PROVIDER_AUTH",
          message: "Authentication failed. Check the model configuration.",
          retryable: false,
          source: "provider",
          statusCode: 401,
        },
      });
      const snapshot = await client.getSnapshot();
      expect(
        snapshot.runs.find((run) => run.id === completion.prompt.runId)?.error,
      ).toEqual(completion.prompt.error);
      const view = await client.getSessionView?.({
        sessionId: "session_provider_error",
      });
      expect(
        view?.runs.find((run) => run.id === completion.prompt.runId)?.error,
      ).toEqual(completion.prompt.error);
    } finally {
      await client.dispose();
      closeDatabase();
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("keeps one session's provider failure out of another active session's global status", async () => {
    const directory = await tempDir("ohbaby-persistent-prompt-isolation-");
    const release = createDeferred<undefined>();
    const blockedStarted = createDeferred<undefined>();
    const client = createPersistentUiBackendClient({
      dbPath: join(directory, "agent.db"),
      llmClient: createConcurrentMixedOutcomeLLMClient({
        blockedStarted,
        release: release.promise,
      }),
      workdir: join(directory, "workspace"),
    });
    try {
      const blocked = await client.submitPromptAccepted("keep running", {
        sessionId: "session_running",
      });
      await blockedStarted.promise;
      const failed = await client.submitPromptAccepted("please fail", {
        sessionId: "session_failed",
      });
      await expect(
        client.waitForPrompt(failed.promptId),
      ).resolves.toMatchObject({
        prompt: {
          error: { code: "PROVIDER_AUTH", source: "provider" },
          status: "failed",
        },
      });

      const snapshot = await client.getSnapshot();
      expect(snapshot.status.kind).not.toBe("error");
      expect(
        snapshot.runs.find((run) => run.sessionId === "session_failed")?.status,
      ).toMatchObject({ kind: "error" });

      release.resolve(undefined);
      await client.waitForPrompt(blocked.promptId);
    } finally {
      release.resolve(undefined);
      await client.dispose();
      closeDatabase();
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("aborts one prompt waiter without cancelling the accepted prompt", async () => {
    const directory = await tempDir("ohbaby-persistent-wait-abort-");
    const release = createDeferred<undefined>();
    const startedTexts: string[] = [];
    const client = createPersistentUiBackendClient({
      dbPath: join(directory, "agent.db"),
      llmClient: createAbortableBlockingLLMClient({
        release: release.promise,
        startedTexts,
      }),
      workdir: join(directory, "workspace"),
    });
    try {
      const receipt = await client.submitPromptAccepted("keep processing", {
        sessionId: "session_wait_abort",
      });
      await vi.waitFor(() => {
        expect(startedTexts).toEqual(["keep processing"]);
      });

      const controller = new AbortController();
      const abortedWait = client.waitForPrompt(receipt.promptId, {
        signal: controller.signal,
      });
      controller.abort();

      await expect(abortedWait).rejects.toMatchObject({
        code: "PROMPT_WAIT_ABORTED",
      });

      release.resolve(undefined);
      await expect(
        client.waitForPrompt(receipt.promptId),
      ).resolves.toMatchObject({
        prompt: { promptId: receipt.promptId, status: "succeeded" },
      });
    } finally {
      release.resolve(undefined);
      await client.dispose();
      closeDatabase();
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("advances the same-session FIFO after the active run is aborted", async () => {
    const directory = await tempDir("ohbaby-persistent-prompt-abort-");
    const release = createDeferred<undefined>();
    const startedTexts: string[] = [];
    const client = createPersistentUiBackendClient({
      dbPath: join(directory, "agent.db"),
      llmClient: createAbortableBlockingLLMClient({
        release: release.promise,
        startedTexts,
      }),
      workdir: join(directory, "workspace"),
    });
    try {
      const first = await client.submitPromptAccepted("first abortable", {
        sessionId: "session_abort_fifo",
      });
      await vi.waitFor(() => {
        expect(startedTexts).toEqual(["first abortable"]);
      });
      const second = await client.submitPromptAccepted("second after abort", {
        sessionId: "session_abort_fifo",
      });
      const running = (await client.getSnapshot()).prompts?.find(
        (prompt) => prompt.promptId === first.promptId,
      );
      if (!running?.runId) {
        throw new Error("expected active prompt run id");
      }
      await client.abortRun(running.runId);
      await expect(client.waitForPrompt(first.promptId)).resolves.toMatchObject(
        {
          prompt: { status: "interrupted" },
        },
      );
      await vi.waitFor(() => {
        expect(startedTexts).toEqual(["first abortable", "second after abort"]);
      });
      release.resolve(undefined);
      await expect(
        client.waitForPrompt(second.promptId),
      ).resolves.toMatchObject({
        prompt: { status: "succeeded" },
      });
    } finally {
      release.resolve(undefined);
      await client.dispose();
      closeDatabase();
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("restores cache shares on SQLite reopen, preserves them through fork and compaction, and drops rewound requests", async () => {
    const directory = await tempDir("ohbaby-cache-history-");
    const llmClient = createFakeLLMClient([]);
    const samples = [800, 0, undefined];
    const titleStream = llmClient.provider.streamResponse.bind(
      llmClient.provider,
    );
    const options = {
      dbPath: join(directory, "agent.db"),
      workdir: join(directory, "workspace"),
      llmClient: {
        ...llmClient,
        provider: {
          ...llmClient.provider,
          async streamResponse(
            request: InterfaceProviderRequest,
          ): Promise<AsyncIterable<InterfaceProviderStreamEvent>> {
            if (isSessionTitleGenerationRequest(request))
              return titleStream(request);
            const read =
              request.purpose === "context-summary" ? 999 : samples.shift();
            return createProviderStream([
              {
                textDelta: "Done",
                finishReason: "stop",
                tokenUsage: {
                  inputTokens: 1000,
                  outputTokens: 1,
                  totalTokens: 1001,
                  ...(read === undefined
                    ? {}
                    : {
                        inputBreakdown: {
                          cacheRead: read,
                          uncached: 1000 - read,
                          cacheWrite: 0,
                          observed: { cacheRead: true, cacheWrite: false },
                        },
                      }),
                },
              },
            ]);
          },
        },
      },
    };
    let client = createPersistentUiBackendClient(options);
    async function cache(sessionId: string): Promise<unknown> {
      let result: unknown;
      const unsubscribe = client.subscribeEvents((event) => {
        if (
          event.type === "command.result.delivered" &&
          event.output?.kind === "data" &&
          event.output.subject === "status"
        )
          result = event.output.data.promptCacheUsage;
      });
      try {
        await client.executeCommand({
          argv: [],
          clientInvocationId: crypto.randomUUID(),
          commandId: "status",
          path: ["status"],
          raw: "/status",
          rawArgs: "",
          sessionId,
          surface: "tui",
        });
        return result;
      } finally {
        unsubscribe();
      }
    }
    try {
      const first = await client.submitPromptAndWait(
        "Long trace. ".repeat(12000),
      );
      const sessionId = first.prompt.sessionId;
      const second = await client.submitPromptAndWait("Second sample", {
        sessionId,
      });
      const afterTwo = {
        latestCacheReadShare: 0,
        cacheReadShare: 0.4,
        accountedInputTokens: 2000,
        cacheReadTokens: 800,
      };
      expect(await cache(sessionId)).toMatchObject(afterTwo);
      await client.submitPromptAndWait("Unobserved", { sessionId });
      expect(await cache(sessionId)).toMatchObject({
        ...afterTwo,
        latestCacheReadShare: null,
      });
      await client.dispose();
      closeDatabase();
      client = createPersistentUiBackendClient(options);
      await client.initializeSession(sessionId);
      expect(await cache(sessionId)).toMatchObject({
        ...afterTwo,
        latestCacheReadShare: null,
      });
      // A committed summary prevents a rewind across its cut. Exercise the
      // two supported operations against identical retained histories.
      const fork = await client.forkSession({ sessionId });
      // Only the source can reuse the mock's 1,000-token input for the long trace.
      const original = await client.getContextWindowUsage({ sessionId });
      const copied = await client.getContextWindowUsage({
        sessionId: fork.sessionId,
      });
      if (!original) throw new Error("Missing source usage");
      expect(original.currentTokens).toBeGreaterThan(1000);
      expect(copied?.currentTokens).toBeGreaterThan(original.currentTokens);
      const beforeCompaction = await cache(fork.sessionId);
      expect(beforeCompaction).toMatchObject({
        ...afterTwo,
        latestCacheReadShare: null,
      });
      expect(
        (
          await client.compactSession({
            sessionId: fork.sessionId,
            force: true,
          })
        ).status,
      ).toBe("compacted");
      expect(await cache(fork.sessionId)).toEqual(beforeCompaction);
      await client.rewindSession({
        sessionId,
        promptId: second.prompt.promptId,
      });
      expect(await cache(sessionId)).toMatchObject({
        latestCacheReadShare: 0.8,
        cacheReadShare: 0.8,
        accountedInputTokens: 1000,
        cacheReadTokens: 800,
      });
      expect(await cache(fork.sessionId)).toEqual(beforeCompaction);
    } finally {
      await client.dispose();
      closeDatabase();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("retains a stopped partial answer in the live view and history after reopening SQLite", async () => {
    const directory = await tempDir("ohbaby-stopped-answer-");
    const fragment = "The first finding";
    const release = createDeferred<undefined>();
    const options = {
      dbPath: join(directory, "agent.db"),
      workdir: join(directory, "workspace"),
      llmClient: createAbortableBlockingLLMClient({
        partialText: fragment,
        release: release.promise,
        startedTexts: [],
      }),
    };
    let client = createPersistentUiBackendClient(options);
    try {
      const { sessionId, promptId } = await client.submitPromptAccepted(
        "Explain your findings",
      );
      const scope = { sessionId };
      const active = await vi.waitFor(async () => {
        const view = await client.getSessionView?.(scope);
        const answer = view?.session.messages.find(
          (message) =>
            message.role === "assistant" &&
            message.parts.some(
              (part) => part.type === "text" && part.text === fragment,
            ),
        );
        if (!answer?.runId)
          throw new Error("Waiting for first answer fragment");
        return { runId: answer.runId, messageId: answer.id };
      });
      await client.abortRun(active.runId);
      await expect(client.waitForPrompt(promptId)).resolves.toMatchObject({
        prompt: { status: "interrupted" },
      });
      async function expectStoppedAnswer(): Promise<void> {
        const view = await client.getSessionView?.(scope);
        const history = await client.getSessionHistory?.(scope);
        if (!view || !history)
          throw new Error("Missing session view or history");
        const run = view.runs.find((item) => item.id === active.runId);
        expect(run).toMatchObject({ outcome: "interrupted", trigger: "user" });
        expect(history.runs).toContainEqual(run);
        for (const messages of [view.session.messages, history.messages]) {
          const answer = messages.find(
            (message) => message.id === active.messageId,
          );
          expect(answer).toMatchObject({
            runId: active.runId,
            status: "error",
          });
          // Pairs with copy improve-2 T8: plain text stays a copyable answer.
          expect(answer).not.toHaveProperty("hiddenToolCalls");
          expect(
            answer?.parts.filter((part) => part.type === "text"),
          ).toMatchObject([
            { text: fragment },
            { metadata: { kind: "lifecycle-interruption" } },
          ]);
        }
      }
      await expectStoppedAnswer();
      await client.dispose();
      closeDatabase();
      client = createPersistentUiBackendClient(options);
      await client.initializeSession(sessionId);
      await expectStoppedAnswer();
    } finally {
      release.resolve(undefined);
      await client.dispose();
      closeDatabase();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("marks a progress note whose hidden tool ran before a stop, live and after reopening SQLite (copy improve-2 T8)", async () => {
    const directory = await tempDir("ohbaby-hidden-tool-stop-");
    const note = "I will check the private task list.";
    const abortError = Object.assign(new Error("aborted"), {
      name: "AbortError",
    });
    const nextStepStarted = createDeferred<undefined>();
    const base = createFakeLLMClient([]);
    let steps = 0;
    const llmClient: LLMClientInstance<FakeSdkClient> = {
      ...base,
      provider: {
        ...base.provider,
        isAbortError: (error: unknown): boolean => error === abortError,
        streamResponse(
          request: InterfaceProviderRequest,
        ): Promise<AsyncIterable<InterfaceProviderStreamEvent>> {
          if (isSessionTitleGenerationRequest(request))
            return Promise.resolve(
              createProviderStream([
                { textDelta: "Hidden tool", finishReason: "stop" },
              ]),
            );
          steps += 1;
          if (steps === 1)
            return Promise.resolve(
              createProviderStream([
                { textDelta: note },
                {
                  finishReason: "tool_calls",
                  toolCallDeltas: [
                    {
                      argumentsDelta: "{}",
                      id: "call_todo_read",
                      index: 0,
                      name: "todo_read",
                    },
                  ],
                },
              ]),
            );
          nextStepStarted.resolve(undefined);
          return Promise.resolve(
            (async function* (): AsyncGenerator<
              InterfaceProviderStreamEvent,
              void,
              unknown
            > {
              // The step after the tool waits until the run is stopped.
              await new Promise<never>((_resolve, reject) => {
                if (request.signal?.aborted) reject(abortError);
                request.signal?.addEventListener(
                  "abort",
                  () => {
                    reject(abortError);
                  },
                  { once: true },
                );
              });
              yield { textDelta: "unreachable", finishReason: "stop" };
            })(),
          );
        },
      },
    };
    const options = {
      dbPath: join(directory, "agent.db"),
      workdir: join(directory, "workspace"),
      llmClient,
    };
    let client = createPersistentUiBackendClient(options);
    try {
      const { sessionId, promptId } =
        await client.submitPromptAccepted("Check the tasks");
      const scope = { sessionId };
      await nextStepStarted.promise;
      const prompt = await vi.waitFor(async () => {
        const found = (await client.getSnapshot()).prompts?.find(
          (item) => item.promptId === promptId,
        );
        if (!found?.runId) throw new Error("Waiting for the run");
        return found;
      });
      const runId = prompt.runId ?? "";
      await client.abortRun(runId);
      await expect(client.waitForPrompt(promptId)).resolves.toMatchObject({
        prompt: { status: "interrupted" },
      });
      async function expectNoteMarked(): Promise<void> {
        const view = await client.getSessionView?.(scope);
        const history = await client.getSessionHistory?.(scope);
        if (!view || !history)
          throw new Error("Missing session view or history");
        for (const messages of [view.session.messages, history.messages]) {
          const owned = messages.filter(
            (message) =>
              message.runId === runId && message.role === "assistant",
          );
          const marked = owned.find((message) =>
            message.parts.some(
              (part) => part.type === "text" && part.text === note,
            ),
          );
          expect(marked).toMatchObject({ hiddenToolCalls: true });
          expect(
            marked?.parts.some(
              (part) =>
                part.type === "tool-call" || part.type === "tool-result",
            ),
          ).toBe(false);
          // Whatever closes the run, no step after the note has model text,
          // so the note is the only text a client could mistake for an answer.
          const last = owned.at(-1);
          const lastText = last?.parts.some(
            (part) =>
              part.type === "text" &&
              part.text.trim() !== "" &&
              part.metadata?.kind !== "lifecycle-interruption",
          );
          expect(last?.hiddenToolCalls === true || lastText !== true).toBe(
            true,
          );
        }
      }
      await expectNoteMarked();
      await client.dispose();
      closeDatabase();
      client = createPersistentUiBackendClient(options);
      await client.initializeSession(sessionId);
      await expectNoteMarked();
    } finally {
      await client.dispose();
      closeDatabase();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("does not advance same-session FIFO until the aborted provider settles", async () => {
    const directory = await tempDir("ohbaby-persistent-abort-barrier-");
    const abortObserved = createDeferred<undefined>();
    const settleAbortedRun = createDeferred<undefined>();
    const startedTexts: string[] = [];
    const client = createPersistentUiBackendClient({
      dbPath: join(directory, "agent.db"),
      llmClient: createDelayedAbortSettlementLLMClient({
        abortObserved,
        settleAbortedRun: settleAbortedRun.promise,
        startedTexts,
      }),
      workdir: join(directory, "workspace"),
    });
    try {
      const first = await client.submitPromptAccepted("first with barrier", {
        sessionId: "session_abort_barrier",
      });
      await vi.waitFor(() => {
        expect(startedTexts).toEqual(["first with barrier"]);
      });
      const second = await client.submitPromptAccepted(
        "second after settled abort",
        { sessionId: "session_abort_barrier" },
      );
      const running = (await client.getSnapshot()).prompts?.find(
        (prompt) => prompt.promptId === first.promptId,
      );
      if (!running?.runId) {
        throw new Error("expected active prompt run id");
      }

      const abort = client.abortRun(running.runId);
      await abortObserved.promise;
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(startedTexts).toEqual(["first with barrier"]);
      expect(
        (await client.getSnapshot()).prompts?.find(
          (prompt) => prompt.promptId === second.promptId,
        ),
      ).toMatchObject({ status: "queued" });

      settleAbortedRun.resolve(undefined);
      await abort;
      await expect(client.waitForPrompt(first.promptId)).resolves.toMatchObject(
        { prompt: { status: "interrupted" } },
      );
      await expect(
        client.waitForPrompt(second.promptId),
      ).resolves.toMatchObject({ prompt: { status: "succeeded" } });
      expect(startedTexts).toEqual([
        "first with barrier",
        "second after settled abort",
      ]);
    } finally {
      settleAbortedRun.resolve(undefined);
      await client.dispose();
      closeDatabase();
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("restores sessions, messages, and runs from the database", async () => {
    const directory = await tempDir("ohbaby-persistent-ui-");
    try {
      const dbPath = join(directory, "agent.db");
      const workdir = join(directory, "workspace");
      await writeFile(join(directory, "seed.txt"), "seed");

      const client = createPersistentUiBackendClient({
        dbPath,
        llmClient: createFakeLLMClient([
          { textDelta: "Persisted", finishReason: "stop" },
        ]),
        workdir,
      });

      await client.submitPromptAndWait("Remember this");
      const sessionId = (await client.getSnapshot()).activeSessionId;
      const sessionStats = getDatabase()
        .prepare<{
          readonly last_message_at: number | null;
          readonly message_count: number;
        }>(
          `SELECT message_count, last_message_at
           FROM ${schema.session.tableName}
           WHERE id = ?`,
        )
        .get(sessionId ?? "");
      expect(sessionStats).toMatchObject({
        // Session stats count durable core messages, including hidden reminders.
        message_count: 3,
      });
      const storedMessages = getDatabase()
        .prepare<{ id: string; role: string }>(
          `SELECT id, role FROM ${schema.message.tableName} WHERE session_id = ? ORDER BY created_at ASC, rowid ASC`,
        )
        .all(sessionId ?? "");
      expect(sessionStats?.message_count).toBe(storedMessages.length);
      expect(storedMessages.map((message) => message.role)).toEqual([
        "user",
        "user",
        "assistant",
      ]);
      const reminderParts = getDatabase()
        .prepare<{ data: string }>(
          `SELECT data FROM ${schema.part.tableName} WHERE message_id = ? ORDER BY order_index ASC`,
        )
        .all(storedMessages[1].id)
        .map((row) => JSON.parse(row.data) as unknown);
      expect(reminderParts).toMatchObject([
        {
          synthetic: true,
          metadata: {
            kind: "system-reminder:v1",
            reminderType: "environment",
            anchorAssistantId: storedMessages[2].id,
          },
        },
        {
          synthetic: true,
          metadata: {
            kind: "system-reminder:v1",
            reminderType: "mode",
            key: "auto",
            anchorAssistantId: storedMessages[2].id,
          },
        },
      ]);
      expect(sessionStats?.last_message_at).toEqual(expect.any(Number));

      const restored = createPersistentUiBackendClient({
        dbPath,
        llmClient: createFakeLLMClient([]),
        workdir,
      });
      const snapshot = await restored.getSnapshot();

      expect(snapshot.activeSessionId).toBeNull();
      expect(snapshot.sessions).toHaveLength(1);
      expect(
        snapshot.sessions[0].messages.map((message) => message.role),
      ).toEqual(["user", "assistant"]);
      expect(snapshot.sessions[0].messages[0].parts).toMatchObject([
        { type: "text", text: "Remember this" },
      ]);
      expect(snapshot.sessions[0].messages[1].parts).toMatchObject([
        { type: "text", text: "Persisted" },
      ]);
      expect(snapshot.runs).toHaveLength(1);
      expect(snapshot.runs[0].status).toEqual({ kind: "idle" });
    } finally {
      closeDatabase();
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("resumes after dispose and database close, then restores the continued reply after another reopen", async () => {
    const directory = await tempDir("ohbaby-persistent-migration-reopen-");
    const dbPath = join(directory, "agent.db");
    const workdir = join(directory, "workspace");
    let client: PersistentUiBackendClient | undefined;
    try {
      client = createPersistentUiBackendClient({
        dbPath,
        workdir,
        llmClient: createFakeLLMClient([
          { textDelta: "Persisted first reply", finishReason: "stop" },
        ]),
      });
      await client.submitPromptAndWait("Remember this history");
      const sessionId = (await client.getSnapshot()).activeSessionId;
      if (!sessionId) throw new Error("Expected persisted session ID");
      await client.dispose();
      client = undefined;
      closeDatabase();

      const requests: InterfaceProviderRequest[] = [];
      client = createPersistentUiBackendClient({
        dbPath,
        workdir,
        resumeSessionId: sessionId,
        llmClient: createSequentialFakeLLMClient(
          [[{ textDelta: "Persisted continued reply", finishReason: "stop" }]],
          requests,
        ),
      });
      const resumed = await client.getSnapshot();
      expect(resumed.activeSessionId).toBe(sessionId);
      expect(
        resumed.sessions
          .find((session) => session.id === sessionId)
          ?.messages.map((message) => message.role),
      ).toEqual(["user", "assistant"]);
      await client.submitPromptAndWait("Continue this history", { sessionId });
      expect(requests).toHaveLength(1);
      const userMessages = requests[0]?.messages.filter(
        (message) =>
          message.role === "user" &&
          (typeof message.content === "string" ||
            !message.content.some(
              (part) => "source" in part && part.source === "system-reminder",
            )),
      );
      expect(requests[0]?.messages.map((message) => message.role)).toEqual([
        "system",
        "user",
        "user",
        "assistant",
        "user",
      ]);
      expect(requests[0]?.messages[2]).toMatchObject({
        content: [
          expect.objectContaining({
            source: "system-reminder",
            text: expect.stringContaining(
              "Current working directory:",
            ) as string,
          }),
          expect.objectContaining({
            source: "system-reminder",
            text: expect.stringContaining("Current mode: auto.") as string,
          }),
        ],
      });
      expect(userMessages).toHaveLength(2);
      expect(userMessages[0].content).toContain("Remember this history");
      expect(userMessages[1].content).toContain("Continue this history");
      expect(requests[0]?.messages).toEqual(
        expect.arrayContaining([
          { role: "assistant", content: "Persisted first reply" },
        ]),
      );
      const readParts = (): { data: string }[] =>
        getDatabase()
          .prepare<{
            data: string;
          }>(
            `SELECT data FROM ${schema.part.tableName} WHERE session_id = ? ORDER BY id`,
          )
          .all(sessionId);
      const storedBeforeClose = readParts();
      expect(
        storedBeforeClose.some((row) => {
          const part = JSON.parse(row.data) as { type?: string; text?: string };
          return (
            part.type === "text" && part.text === "Persisted continued reply"
          );
        }),
      ).toBe(true);
      await client.dispose();
      client = undefined;
      closeDatabase();

      client = createPersistentUiBackendClient({
        dbPath,
        workdir,
        resumeSessionId: sessionId,
        llmClient: createFakeLLMClient([]),
      });
      const reopened = await client.getSnapshot();
      expect(reopened.activeSessionId).toBe(sessionId);
      const transcript = reopened.sessions.find(
        (session) => session.id === sessionId,
      )?.messages;
      expect(transcript?.map((message) => message.role)).toEqual([
        "user",
        "assistant",
        "user",
        "assistant",
      ]);
      expect(transcript?.at(-1)?.parts).toMatchObject([
        { type: "text", text: "Persisted continued reply" },
      ]);
      expect(readParts()).toEqual(storedBeforeClose);
    } finally {
      await client?.dispose();
      closeDatabase();
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("selects the requested startup resume session before the first snapshot", async () => {
    const directory = await tempDir("ohbaby-persistent-resume-");
    try {
      const dbPath = join(directory, "agent.db");
      const workdir = join(directory, "workspace");
      const client = createPersistentUiBackendClient({
        dbPath,
        llmClient: createSequentialFakeLLMClient(
          [
            [{ textDelta: "First response", finishReason: "stop" }],
            [{ textDelta: "Second response", finishReason: "stop" }],
          ],
          [],
        ),
        workdir,
      });

      await client.submitPromptAndWait("First session");
      const firstSessionId = (await client.getSnapshot()).activeSessionId;
      await client.submitPromptAndWait("Second session");
      const secondSessionId = (await client.getSnapshot()).activeSessionId;

      expect(firstSessionId).toBeTruthy();
      expect(secondSessionId).toBeTruthy();
      expect(secondSessionId).not.toBe(firstSessionId);

      const restored = createPersistentUiBackendClient({
        dbPath,
        llmClient: createFakeLLMClient([]),
        resumeSessionId: firstSessionId ?? undefined,
        workdir,
      });
      const snapshot = await restored.getSnapshot();

      expect(snapshot.activeSessionId).toBe(firstSessionId);
    } finally {
      closeDatabase();
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("persists goal state through the sqlite-backed persistent client", async () => {
    const directory = await tempDir("ohbaby-persistent-goal-");
    try {
      const dbPath = join(directory, "agent.db");
      const workdir = join(directory, "workspace");
      const client = createPersistentUiBackendClient({
        dbPath,
        llmClient: createSequentialFakeLLMClient([], []),
        workdir,
      });

      await client.executeCommand({
        argv: [],
        clientInvocationId: "inv_new_goal_session",
        commandId: "new",
        path: ["new"],
        raw: "/new",
        rawArgs: "",
        surface: "tui",
      });
      const sessionId = (await client.getSnapshot()).activeSessionId;
      expect(sessionId).toBeTruthy();

      const paused = waitForPersistentEvent(
        client,
        (event): event is Extract<UiEvent, { type: "notice.emitted" }> =>
          event.type === "notice.emitted" &&
          event.notice.source === "goals" &&
          event.notice.message.includes("runtime error"),
      );
      await client.executeCommand({
        argv: ["persist", "this", "goal"],
        clientInvocationId: "inv_goal_persist",
        commandId: "goal",
        path: ["goal"],
        raw: "/goal persist this goal",
        rawArgs: "persist this goal",
        sessionId: sessionId ?? undefined,
        surface: "tui",
      });
      await paused;
      if (!sessionId) throw new Error("Goal session was not created");
      // The pause notice can arrive before the queued session view update.
      const beforeRestart = await vi.waitFor(async () => {
        const view = await client.getSessionView?.({ sessionId });
        if (!view) throw new Error("Goal session view is unavailable");
        expect(view.goal).toMatchObject({
          status: "ready",
          value: { status: "paused", turnsUsed: 1 },
        });
        return view;
      });
      expect(
        beforeRestart.session.messages
          .filter((message) => message.role === "user")
          .flatMap((message) => message.parts),
      ).toMatchObject([{ type: "text", text: "persist this goal" }]);
      await client.dispose();
      closeDatabase();

      const restored = createPersistentUiBackendClient({
        dbPath,
        llmClient: createSequentialFakeLLMClient([], []),
        workdir,
      });
      const events: UiEvent[] = [];
      restored.subscribeEvents((event) => {
        events.push(event);
      });
      await restored.executeCommand({
        argv: ["status"],
        clientInvocationId: "inv_goal_status_restored",
        commandId: "goal",
        path: ["goal"],
        raw: "/goal status",
        rawArgs: "status",
        sessionId,
        surface: "tui",
      });

      const output = events.find(
        (
          event,
        ): event is Extract<UiEvent, { type: "command.result.delivered" }> =>
          event.type === "command.result.delivered" &&
          event.clientInvocationId === "inv_goal_status_restored" &&
          event.output?.kind === "text",
      )?.output;
      expect(output?.kind).toBe("text");
      const text = output?.kind === "text" ? output.text : "";
      expect(text).toContain("persist this goal");
      expect(text).toContain("paused");
      const afterRestart = await restored.getSessionView?.({ sessionId });
      if (!afterRestart)
        throw new Error("Restored goal session view is unavailable");
      expect(afterRestart.goal).toEqual(beforeRestart.goal);
      expect(
        afterRestart.session.messages
          .filter((message) => message.role === "user")
          .flatMap((message) => message.parts),
      ).toMatchObject([{ type: "text", text: "persist this goal" }]);
      await restored.dispose();
    } finally {
      closeDatabase();
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("rejects startup resume sessions from another project root", async () => {
    const directory = await tempDir("ohbaby-persistent-resume-scope-");
    try {
      const dbPath = join(directory, "agent.db");
      const currentWorkdir = join(directory, "workspace-current");
      const otherWorkdir = join(directory, "workspace-other");
      await mkdir(currentWorkdir, { recursive: true });
      await mkdir(otherWorkdir, { recursive: true });
      const otherClient = createPersistentUiBackendClient({
        dbPath,
        llmClient: createFakeLLMClient([
          { textDelta: "Other response", finishReason: "stop" },
        ]),
        now: () => new Date(10_000),
        workdir: otherWorkdir,
      });

      await otherClient.submitPromptAndWait("Other project session");
      const otherSessionId = (await otherClient.getSnapshot()).activeSessionId;
      expect(otherSessionId).toBeTruthy();
      await otherClient.dispose();
      closeDatabase();

      const restored = createPersistentUiBackendClient({
        dbPath,
        llmClient: createFakeLLMClient([]),
        resumeSessionId: otherSessionId ?? undefined,
        workdir: currentWorkdir,
      });

      await expect(restored.getSnapshot()).rejects.toThrow(
        /current project|Session not found/u,
      );
      await restored.dispose();
      const unread = createPersistentUiBackendClient({
        dbPath,
        llmClient: createFakeLLMClient([]),
        resumeSessionId: otherSessionId ?? undefined,
        workdir: currentWorkdir,
      });
      // Disposal drains startup and must not hide an unobserved failure.
      await expect(unread.dispose()).resolves.toMatchObject({
        status: "unconfirmed",
        errors: [expect.stringMatching(/current project|Session not found/u)],
      });
    } finally {
      closeDatabase();
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("keeps simultaneous project roots isolated while sharing one sqlite database", async () => {
    const directory = await tempDir("ohbaby-persistent-sqlite-scope-");
    try {
      const dbPath = join(directory, "agent.db");
      const projectA = join(directory, "project-a");
      const projectB = join(directory, "project-b");
      await mkdir(projectA, { recursive: true });
      await mkdir(projectB, { recursive: true });
      const clientA = createPersistentUiBackendClient({
        dbPath,
        llmClient: createFakeLLMClient([
          { textDelta: "Project A response", finishReason: "stop" },
        ]),
        now: () => new Date(1_000),
        workdir: projectA,
      });
      const clientB = createPersistentUiBackendClient({
        dbPath,
        llmClient: createFakeLLMClient([
          { textDelta: "Project B response", finishReason: "stop" },
        ]),
        now: () => new Date(2_000),
        workdir: projectB,
      });

      await clientA.submitPromptAndWait("Prompt for project A");
      await clientB.submitPromptAndWait("Prompt for project B");

      const snapshotA = await clientA.getSnapshot();
      const snapshotB = await clientB.getSnapshot();
      const serializedA = JSON.stringify(snapshotA);
      const serializedB = JSON.stringify(snapshotB);

      expect(snapshotA.activeSessionId).toBeTruthy();
      expect(snapshotB.activeSessionId).toBeTruthy();
      expect(snapshotA.activeSessionId).not.toBe(snapshotB.activeSessionId);
      expect(serializedA).toContain("Prompt for project A");
      expect(serializedA).not.toContain("Prompt for project B");
      expect(serializedB).toContain("Prompt for project B");
      expect(serializedB).not.toContain("Prompt for project A");

      await clientA.dispose();
      await clientB.dispose();
    } finally {
      closeDatabase();
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("resumes the selected Git subdirectory and queued prompt after starting via an alias", async () => {
    const directory = await tempDir("ohbaby-alias-");
    const workspace = join(directory, "workspace");
    const alias = join(directory, "alias");
    const dbPath = join(directory, "agent.db");
    await mkdir(join(directory, ".git"));
    await symlink(
      workspace,
      alias,
      process.platform === "win32" ? "junction" : "dir",
    );
    const client = createPersistentUiBackendClient({
      dbPath,
      workdir: alias,
      llmClient: createFakeLLMClient([
        { textDelta: "ok", finishReason: "stop" },
      ]),
    });
    try {
      await client.submitPromptAndWait("hello");
      const { activeSessionId: sessionId, sessions } =
        await client.getSnapshot();
      if (!sessionId) throw new Error("Missing session");
      expect(sessions.find((s) => s.id === sessionId)?.workingDirectory).toBe(
        workspace,
      );
      const prompts = new DatabasePromptSubmissionStore({
        ownerId: "dead",
        ownerPid: 2147483647,
      });
      await prompts.accept({
        promptId: "queued-alias",
        clientRequestId: "queued-alias",
        scopeKey: workspace,
        sessionId,
        text: "stay queued",
        userMessageId: "alias-user",
        maxQueuedPrompts: 100,
      });
      await client.dispose();
      closeDatabase();
      const restored = createPersistentUiBackendClient({
        dbPath,
        workdir: workspace,
        llmClient: createFakeLLMClient([]),
        startupSessionMode: { type: "continue" },
      });
      try {
        expect((await restored.getSnapshot()).activeSessionId).toBe(sessionId);
        await restored.initializeSession(sessionId);
        expect(
          (await restored.getSessionView?.({ sessionId }))?.prompts.some(
            (p) => p.promptId === "queued-alias",
          ),
        ).toBe(true);
      } finally {
        await restored.dispose();
      }
    } finally {
      closeDatabase();
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("selects the latest primary session for explicit continue startup", async () => {
    const directory = await tempDir("ohbaby-persistent-continue-");
    try {
      const dbPath = join(directory, "agent.db");
      const workdir = join(directory, "workspace");
      const client = createPersistentUiBackendClient({
        dbPath,
        llmClient: createSequentialFakeLLMClient(
          [
            [{ textDelta: "First response", finishReason: "stop" }],
            [{ textDelta: "Second response", finishReason: "stop" }],
          ],
          [],
        ),
        workdir,
      });

      await client.submitPromptAndWait("First session");
      const firstSessionId = (await client.getSnapshot()).activeSessionId;
      await client.submitPromptAndWait("Second session");
      const secondSessionId = (await client.getSnapshot()).activeSessionId;

      expect(firstSessionId).toBeTruthy();
      expect(secondSessionId).toBeTruthy();
      expect(secondSessionId).not.toBe(firstSessionId);

      const restored = createPersistentUiBackendClient({
        dbPath,
        llmClient: createFakeLLMClient([]),
        startupSessionMode: { type: "continue" },
        workdir,
      });
      const snapshot = await restored.getSnapshot();

      expect(snapshot.activeSessionId).toBe(secondSessionId);
    } finally {
      closeDatabase();
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("selects the latest current-project session for explicit continue startup", async () => {
    const directory = await tempDir("ohbaby-persistent-continue-scope-");
    try {
      const dbPath = join(directory, "agent.db");
      const currentWorkdir = join(directory, "workspace-current");
      const otherWorkdir = join(directory, "workspace-other");
      await mkdir(currentWorkdir, { recursive: true });
      await mkdir(otherWorkdir, { recursive: true });
      const currentClient = createPersistentUiBackendClient({
        dbPath,
        llmClient: createFakeLLMClient([
          { textDelta: "Current response", finishReason: "stop" },
        ]),
        now: () => new Date(1_000),
        workdir: currentWorkdir,
      });

      await currentClient.submitPromptAndWait("Current project session");
      const currentSessionId = (await currentClient.getSnapshot())
        .activeSessionId;
      expect(currentSessionId).toBeTruthy();
      await currentClient.dispose();
      closeDatabase();

      const otherClient = createPersistentUiBackendClient({
        dbPath,
        llmClient: createFakeLLMClient([
          { textDelta: "Other response", finishReason: "stop" },
        ]),
        now: () => new Date(10_000),
        workdir: otherWorkdir,
      });

      await otherClient.submitPromptAndWait("Other project session");
      const otherSessionId = (await otherClient.getSnapshot()).activeSessionId;
      expect(otherSessionId).toBeTruthy();
      expect(otherSessionId).not.toBe(currentSessionId);
      await otherClient.dispose();
      closeDatabase();

      const restored = createPersistentUiBackendClient({
        dbPath,
        llmClient: createFakeLLMClient([]),
        startupSessionMode: { type: "continue" },
        workdir: currentWorkdir,
      });
      const snapshot = await restored.getSnapshot();
      const serializedSnapshot = JSON.stringify(snapshot);

      expect(snapshot.activeSessionId).toBe(currentSessionId);
      expect(serializedSnapshot).toContain("Current project session");
      expect(serializedSnapshot).not.toContain("Other project session");
      await restored.dispose();
    } finally {
      closeDatabase();
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("skips sessions marked as subagents during explicit continue startup", async () => {
    const directory = await tempDir("ohbaby-persistent-continue-subagent-");
    try {
      const dbPath = join(directory, "agent.db");
      const workdir = join(directory, "workspace");
      const client = createPersistentUiBackendClient({
        dbPath,
        llmClient: createSequentialFakeLLMClient(
          [[{ textDelta: "Primary response", finishReason: "stop" }]],
          [],
        ),
        workdir,
      });

      await client.submitPromptAndWait("Primary session");
      const primarySessionId = (await client.getSnapshot()).activeSessionId;
      if (!primarySessionId) {
        throw new Error("expected primary session");
      }
      const now = Date.now() + 1_000;
      getDatabase()
        .prepare(
          `INSERT INTO ${schema.session.tableName}
           (id, project_id, working_directory, agent, parent_id, title, status, created_at, updated_at, message_count, last_message_at, data)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          "session_legacy_subagent",
          "global",
          workdir,
          "explore",
          null,
          "Legacy subagent",
          "active",
          now,
          now,
          1,
          now,
          JSON.stringify({ isSubagent: true }),
        );

      const restored = createPersistentUiBackendClient({
        dbPath,
        llmClient: createFakeLLMClient([]),
        startupSessionMode: { type: "continue" },
        workdir,
      });
      const snapshot = await restored.getSnapshot();

      expect(snapshot.activeSessionId).toBe(primarySessionId);
    } finally {
      closeDatabase();
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("does not create an empty session during fresh startup", async () => {
    const directory = await tempDir("ohbaby-persistent-empty-startup-");
    try {
      const dbPath = join(directory, "agent.db");
      const workdir = join(directory, "workspace");
      const client = createPersistentUiBackendClient({
        dbPath,
        llmClient: createFakeLLMClient([]),
        workdir,
      });

      const snapshot = await client.getSnapshot();
      const sessionCount = getDatabase()
        .prepare<{
          readonly count: number;
        }>(`SELECT COUNT(*) as count FROM ${schema.session.tableName}`)
        .get()?.count;

      expect(snapshot.activeSessionId).toBeNull();
      expect(snapshot.sessions).toEqual([]);
      expect(sessionCount).toBe(0);
    } finally {
      closeDatabase();
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("fails the first snapshot when the requested startup resume session is missing", async () => {
    const directory = await tempDir("ohbaby-persistent-resume-missing-");
    let client: PersistentUiBackendClient | undefined;
    try {
      const dbPath = join(directory, "agent.db");
      const workdir = join(directory, "workspace");
      client = createPersistentUiBackendClient({
        dbPath,
        llmClient: createFakeLLMClient([]),
        workdir,
      });
      await client.initialize();
      await client.dispose();
      client = undefined;

      client = createPersistentUiBackendClient({
        dbPath,
        llmClient: createFakeLLMClient([]),
        resumeSessionId: "missing",
        workdir,
      });

      await expect(client.getSnapshot()).rejects.toThrow(
        "Session not found: missing",
      );
    } finally {
      await client?.dispose();
      closeDatabase();
      await rm(directory, { force: true, recursive: true });
    }
  });

  it.each(["user", "goal"] as const)(
    "persists the %s run and its child-result wakeup with their distinct triggers",
    async (owner) => {
      const directory = await tempDir("ohbaby-trigger-");
      const releaseChild = createDeferred<undefined>();
      const releaseWake = createDeferred<undefined>();
      const llm = createFakeLLMClient([
        { textDelta: "done", finishReason: "stop" },
      ]);
      const fallback = llm.provider.streamResponse.bind(llm.provider);
      const wakeTodos = [
        { content: "Review the child result", status: "completed" },
      ];
      let primaryRequests = 0;
      vi.spyOn(llm.provider, "streamResponse").mockImplementation(
        async (request) => {
          if (isSessionTitleGenerationRequest(request))
            return fallback(request);
          if (isPersistentExploreSubagentRequest(request)) {
            await releaseChild.promise;
            return createProviderStream([
              { textDelta: "child result", finishReason: "stop" },
            ]);
          }
          primaryRequests++;
          if (primaryRequests === 1)
            return createProviderStream([
              createProviderSubagentControlEvent({
                callId: "spawn",
                action: "spawn",
                arguments: { prompt: "inspect files", role: "explore" },
              }),
            ]);
          if (primaryRequests === 3) {
            await releaseWake.promise;
            return createProviderStream([
              {
                toolCallDeltas: [
                  {
                    index: 0,
                    id: "record-result",
                    name: "todo_write",
                    argumentsDelta: JSON.stringify({ todos: wakeTodos }),
                  },
                ],
                finishReason: "tool_calls",
              },
            ]);
          }
          if (primaryRequests === 4 && owner === "goal") {
            return createProviderStream([
              {
                toolCallDeltas: [
                  {
                    index: 0,
                    id: "finish-goal",
                    name: "UpdateGoal",
                    argumentsDelta: JSON.stringify({ status: "complete" }),
                  },
                ],
                finishReason: "tool_calls",
              },
            ]);
          }
          return fallback(request);
        },
      );
      const client = createPersistentUiBackendClient({
        dbPath: join(directory, "agent.db"),
        workdir: join(directory, "workspace"),
        llmClient: llm,
      });
      const updates: UiRun[] = [];
      client.subscribeEvents((event) => {
        if (event.type === "run.updated") updates.push(event.run);
      });
      try {
        const { id: sessionId } = await client.createSession();
        if (owner === "goal")
          await client.executeCommand({
            sessionId,
            commandId: "goal",
            path: ["goal"],
            argv: ["inspect files"],
            raw: "/goal inspect files",
            rawArgs: "inspect files",
            surface: "tui",
            clientInvocationId: "goal",
          });
        else await client.submitPromptAndWait("inspect files", { sessionId });
        const ledger = createDatabaseRunLedger();
        await vi.waitFor(
          async () => {
            expect(
              await ledger.listBySession(sessionId, { mainOnly: true }),
            ).toMatchObject([{ triggerSource: owner, status: "succeeded" }]);
          },
          { timeout: 5000 },
        );
        releaseChild.resolve(undefined);
        await vi.waitFor(
          () => {
            expect(primaryRequests).toBe(3);
          },
          { timeout: 5000 },
        );
        expect((await client.getSessionControl?.({ sessionId }))?.driver).toBe(
          owner === "goal" ? "goal" : "subagent",
        );
        releaseWake.resolve(undefined);
        await vi.waitFor(
          async () => {
            const runs = await ledger.listBySession(sessionId, {
              mainOnly: true,
            });
            expect(runs).toMatchObject([
              { triggerSource: "subagent", status: "succeeded" },
              { triggerSource: owner, status: "succeeded" },
            ]);
            const view = await client.getSessionView?.({ sessionId });
            for (const run of runs) {
              const expected = {
                id: run.runId,
                trigger: run.triggerSource,
                outcome: "succeeded",
              };
              expect(view?.runs).toContainEqual(
                expect.objectContaining(expected),
              );
              expect(updates).toContainEqual(expect.objectContaining(expected));
            }
          },
          { timeout: 5000 },
        );
        const messages = await createDatabaseMessageStore().listBySession(
          sessionId,
          { contextScopeId: undefined },
        );
        const ordinaryTodos = recoverTodosFromMessages(messages);
        if (owner === "goal") {
          const [goal] =
            await createSqliteGoalPersistence(getDatabase()).list(sessionId);
          expect(
            recoverTodosFromMessages(
              messages,
              undefined,
              goalTodoWorkScopeId(goal.goalId),
            ),
          ).toEqual(wakeTodos);
          expect(ordinaryTodos).toEqual([]);
        } else {
          expect(ordinaryTodos).toEqual(wakeTodos);
        }
      } finally {
        releaseChild.resolve(undefined);
        releaseWake.resolve(undefined);
        await client.dispose();
        closeDatabase();
        await rm(directory, { recursive: true, force: true });
      }
    },
    30000,
  );

  it("persists background subagent child sessions, transcripts, and run ledger entries", async () => {
    const directory = await tempDir("ohbaby-persistent-background-subagent-");
    let client: PersistentUiBackendClient | undefined;
    let restored: PersistentUiBackendClient | undefined;
    try {
      const dbPath = join(directory, "agent.db");
      const workdir = join(directory, "workspace");
      const requests: InterfaceProviderRequest[] = [];
      client = createPersistentUiBackendClient({
        createSubagentId: () => "subagent_persistent_1",
        dbPath,
        llmClient: createPersistentBackgroundSubagentLLMClient(requests),
        workdir,
      });

      await client.submitPromptAndWait("Open persistent background child");
      const parentSessionId = (await client.getSnapshot()).activeSessionId;
      if (!parentSessionId) {
        throw new Error("expected parent session");
      }

      await vi.waitUntil(
        () => {
          const rows = getDatabase()
            .prepare(
              `SELECT id
             FROM ${schema.session.tableName}
             WHERE parent_id = ?`,
            )
            .all(parentSessionId);
          return rows.length === 1;
        },
        { timeout: 5000 },
      );
      const childRows = getDatabase()
        .prepare<{
          readonly id: string;
          readonly agent: string | null;
          readonly data: string;
          readonly parent_id: string | null;
        }>(
          `SELECT id, agent, parent_id, data
           FROM ${schema.session.tableName}
           WHERE parent_id = ?`,
        )
        .all(parentSessionId);
      const childId = childRows[0].id;
      expect(childRows[0]).toMatchObject({
        agent: "explore",
        parent_id: parentSessionId,
      });
      expect(JSON.parse(childRows[0].data)).toMatchObject({
        isSubagent: true,
      });

      await vi.waitUntil(
        () => {
          const rows = getDatabase()
            .prepare<{ readonly status: string }>(
              `SELECT status
             FROM ${schema.runLedger.tableName}
             WHERE session_id = ?`,
            )
            .all(childId);
          return rows.some((row) => row.status === "succeeded");
        },
        { timeout: 5000 },
      );
      const childRuns = getDatabase()
        .prepare<{
          readonly run_id: string;
          readonly status: string;
        }>(
          `SELECT run_id, status
           FROM ${schema.runLedger.tableName}
           WHERE session_id = ?`,
        )
        .all(childId);
      expect(childRuns).toEqual([
        expect.objectContaining({ status: "succeeded" }),
      ]);

      const executions = await client.listSubagentExecutions({
        rootSessionId: parentSessionId,
      });
      expect(executions.executions).toHaveLength(1);
      const execution = executions.executions[0];
      const executionStore = new DatabaseSubagentExecutionStore();
      await vi.waitFor(
        async () => {
          expect(
            await executionStore.getForRoot(
              execution.executionId,
              parentSessionId,
            ),
          ).toMatchObject({
            status: "completed",
            delivery: { state: "processed" },
          });
        },
        { timeout: 5000 },
      );
      await client.dispose();
      client = undefined;
      closeDatabase();

      restored = createPersistentUiBackendClient({
        dbPath,
        llmClient: createFakeLLMClient([]),
        workdir,
      });
      const restoredSnapshot = await restored.getSnapshot();
      expect(
        restoredSnapshot.sessions.some((session) => session.id === childId),
      ).toBe(false);
      await expect(
        restored.submitPromptAndWait("Should not run as primary", {
          sessionId: childId,
        }),
      ).rejects.toThrow("Cannot submit a primary prompt to subagent session");

      const childMessages = getDatabase()
        .prepare<{ readonly id: string; readonly role: string }>(
          `SELECT id, role
           FROM ${schema.message.tableName}
           WHERE session_id = ?
           ORDER BY created_at ASC, rowid ASC`,
        )
        .all(childId);
      expect(childMessages.map((message) => message.role)).toEqual([
        "user",
        "user",
        "assistant",
      ]);
      const childParts = getDatabase()
        .prepare<{ readonly data: string }>(
          `SELECT data
           FROM ${schema.part.tableName}
           WHERE session_id = ?
           ORDER BY created_at ASC, order_index ASC`,
        )
        .all(childId);
      const childReminderParts = childParts
        .map(
          (row) =>
            JSON.parse(row.data) as {
              synthetic?: boolean;
              metadata?: {
                kind?: string;
                reminderType?: string;
                anchorAssistantId?: string;
              };
            },
        )
        .filter((part) => part.metadata?.kind === "system-reminder:v1");
      expect(childReminderParts).toHaveLength(1);
      expect(childReminderParts).toMatchObject([
        {
          synthetic: true,
          metadata: {
            reminderType: "environment",
            anchorAssistantId: childMessages[2].id,
          },
        },
      ]);
      const childTranscript = JSON.stringify(childParts);
      expect(childTranscript).toContain(
        "Inspect persistent background child files",
      );
      expect(childTranscript).toContain("background child persisted");

      const view = await restored.getSubagentExecutionView({
        rootSessionId: parentSessionId,
        executionId: execution.executionId,
      });
      expect(view.readOnly).toBe(true);
      expect(view.output).toBe("background child persisted");
      const conversation = await restored.getSubagentConversationView({
        rootSessionId: parentSessionId,
        subagentId: execution.subagentId,
        anchorExecutionId: execution.executionId,
      });
      expect(conversation.readOnly).toBe(true);
      expect(conversation.anchorFound).toBe(true);
      expect(conversation.messages.map((message) => message.role)).toEqual([
        "user",
        "assistant",
      ]);
      expect(JSON.stringify(conversation.messages)).toContain(
        "background child persisted",
      );

      const parentParts = getDatabase()
        .prepare<{ readonly data: string }>(
          `SELECT data
           FROM ${schema.part.tableName}
           WHERE session_id = ?
           ORDER BY created_at ASC, order_index ASC`,
        )
        .all(parentSessionId);
      const parentTranscript = JSON.stringify(parentParts);
      expect(parentTranscript).toContain("subagent_persistent_1");
      expect(parentTranscript).toContain("background child persisted");
    } finally {
      await restored?.dispose();
      await client?.dispose();
      closeDatabase();
      await rm(directory, { force: true, recursive: true });
    }
  }, 30000);

  it("closes unfinished executions of terminal roots on SQLite reopen without replaying completed results", async () => {
    const directory = await tempDir("ohbaby-execution-recovery-");
    const dbPath = join(directory, "agent.db");
    const workdir = join(directory, "workspace");
    let client: PersistentUiBackendClient | undefined;
    try {
      client = createPersistentUiBackendClient({
        dbPath,
        workdir,
        llmClient: createFakeLLMClient([
          { textDelta: "seed", finishReason: "stop" },
        ]),
      });
      await client.submitPromptAndWait("seed");
      const sessionId = (await client.getSnapshot()).activeSessionId;
      if (!sessionId) throw new Error("expected seed session");
      await client.dispose();
      client = undefined;
      const ledger = createDatabaseRunLedger({
        ownerId: "dead-owner",
        ownerPid: 2147483647,
      });
      await ledger.createPending({
        runId: "orphan-root",
        sessionId,
        triggerSource: "user",
      });
      await ledger.markRunning("orphan-root");
      const store = new DatabaseSubagentExecutionStore();
      for (const id of ["queued", "running", "completed"]) {
        const lookup = {
          executionId: id,
          parentSessionId: sessionId,
          requesterScopeId: "primary",
        };
        await store.accept({
          ...lookup,
          requestId: id,
          requesterRunId: "orphan-root",
          rootRunId: "orphan-root",
          rootSessionId: sessionId,
          subagentId: id,
          mode: "background",
          prompt: "never replay",
          timeoutMs: 1000,
          createdAt: 1,
        });
        if (id !== "queued") {
          await store.bindChild(
            lookup,
            { sessionId: "child-" + id, contextScopeId: "child" },
            2,
          );
          // The recovery contract validates the full child Run identity.
          getDatabase()
            .prepare(
              `INSERT INTO session(id,project_id,working_directory,title,status,created_at,updated_at,data) SELECT ?,project_id,working_directory,'child','active',1,1,'{}' FROM session WHERE id=?`,
            )
            .run("child-" + id, sessionId);
          await ledger.createPending({
            runId: "child-run-" + id,
            sessionId: "child-" + id,
            contextScopeId: "child",
            triggerSource: "user",
          });
          await ledger.markRunning("child-run-" + id);
          if (id === "completed") await ledger.markSucceeded("child-run-" + id);
          await store.start(lookup, "child-run-" + id, 3);
        }
        if (id === "completed")
          await store.finish(lookup, {
            status: "completed",
            output: "complete original output",
            completedAt: 4,
          });
      }
      const completed = await store.getForRoot("completed", sessionId);
      for (const root of ["live-root", "ended-root"]) {
        await ledger.createPending({
          runId: root,
          sessionId,
          triggerSource: "user",
          ownerId: "live-owner",
          ownerPid: process.pid,
        });
        await ledger.markRunning(root);
        if (root === "ended-root") await ledger.markSucceeded(root);
        await store.accept({
          executionId: root,
          requestId: root,
          parentSessionId: sessionId,
          requesterScopeId: "primary",
          requesterRunId: root,
          rootRunId: root,
          rootSessionId: sessionId,
          subagentId: root,
          mode: "background",
          prompt: "never replay",
          timeoutMs: 1000,
          createdAt: 1,
        });
      }
      closeDatabase();
      const llm = createFakeLLMClient([]);
      const requests = vi.spyOn(llm.provider, "streamResponse");
      client = createPersistentUiBackendClient({
        dbPath,
        workdir,
        llmClient: llm,
      });
      await client.getSnapshot();
      const reopened = new DatabaseSubagentExecutionStore();
      for (const id of ["queued", "running"])
        expect(await reopened.getForRoot(id, sessionId)).toMatchObject({
          status: "interrupted",
        });
      expect(await reopened.getForRoot("completed", sessionId)).toEqual(
        completed,
      );
      expect(await reopened.getForRoot("ended-root", sessionId)).toMatchObject({
        status: "queued",
      });
      expect(await reopened.getForRoot("live-root", sessionId)).toMatchObject({
        status: "queued",
      });
      const recovered = await reopened.listByRootRun("orphan-root");
      await client.initializeSession(sessionId);
      expect(await reopened.listByRootRun("orphan-root")).toEqual(recovered);
      expect(await reopened.listByRootRun("orphan-root")).toHaveLength(3);
      expect(requests).not.toHaveBeenCalled();
      expect(
        getDatabase()
          .prepare<{
            count: number;
          }>(
            `SELECT COUNT(*) AS count FROM ${schema.currentRunInput.tableName}`,
          )
          .get()?.count,
      ).toBe(0);
    } finally {
      await client?.dispose();
      closeDatabase();
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("marks orphaned pending and running runs interrupted before restoring the first snapshot", async () => {
    const directory = await tempDir("ohbaby-persistent-recovery-");
    try {
      const dbPath = join(directory, "agent.db");
      const workdir = join(directory, "workspace");
      const client = createPersistentUiBackendClient({
        dbPath,
        llmClient: createFakeLLMClient([
          { textDelta: "Seeded", finishReason: "stop" },
        ]),
        workdir,
      });

      await client.submitPromptAndWait("Seed session");
      const seededSnapshot = await client.getSnapshot();
      const sessionId = seededSnapshot.activeSessionId;
      if (!sessionId) {
        throw new Error("expected seeded prompt to create an active session");
      }

      const runLedger = createDatabaseRunLedger({
        now: () => 42_000,
        ownerId: "dead-owner",
        ownerPid: 2147483647,
      });
      await runLedger.createPending({
        runId: "run_stale_pending",
        sessionId,
        triggerSource: "user",
      });
      await runLedger.createPending({
        runId: "run_stale_running",
        sessionId,
        triggerSource: "user",
      });
      await runLedger.markRunning("run_stale_running");
      const restored = createPersistentUiBackendClient({
        dbPath,
        llmClient: createFakeLLMClient([]),
        workdir,
      });
      const snapshot = await restored.getSnapshot();
      const stalePending = requireRun(snapshot.runs, "run_stale_pending");
      const staleRunning = requireRun(snapshot.runs, "run_stale_running");

      expect(snapshot.status).toEqual({ kind: "idle" });
      expect(stalePending.status.kind).toBe("error");
      expect(
        stalePending.status.kind === "error" ? stalePending.status.message : "",
      ).toContain("interrupted");
      expect(staleRunning.status.kind).toBe("error");
      expect(
        staleRunning.status.kind === "error" ? staleRunning.status.message : "",
      ).toContain("interrupted");
    } finally {
      closeDatabase();
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("preserves online ownerless runs and blocks execution until ownership can be established", async () => {
    const directory = await tempDir("ohbaby-persistent-daemon-recovery-");
    try {
      const dbPath = join(directory, "agent.db");
      const workdir = join(directory, "workspace");
      const client = createPersistentUiBackendClient({
        dbPath,
        llmClient: createFakeLLMClient([
          { textDelta: "Seeded", finishReason: "stop" },
        ]),
        workdir,
      });

      await client.submitPromptAndWait("Seed session");
      const sessionId = (await client.getSnapshot()).activeSessionId;
      if (!sessionId) {
        throw new Error("expected seeded prompt to create an active session");
      }

      const runLedger = createDatabaseRunLedger({ now: () => 42_000 });
      await runLedger.createPending({
        runId: "run_daemon_stale",
        sessionId,
        triggerSource: "user",
      });
      await runLedger.markRunning("run_daemon_stale");
      const restored = createPersistentUiBackendClient({
        dbPath,
        llmClient: createFakeLLMClient([]),
        workdir,
      });
      const snapshot = await restored.getSnapshot();
      const staleRun = requireRun(snapshot.runs, "run_daemon_stale");

      expect(staleRun.status.kind).toBe("running");
      await expect(
        restored.submitPromptAccepted("must not run", { sessionId }),
      ).rejects.toThrow(/owner/);
      expect((await runLedger.get("run_daemon_stale"))?.status).toBe("running");
    } finally {
      closeDatabase();
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("does not interrupt active runs when another live backend owns the database", async () => {
    const directory = await tempDir("ohbaby-persistent-live-owner-");
    try {
      const dbPath = join(directory, "agent.db");
      const workdir = join(directory, "workspace");
      const client = createPersistentUiBackendClient({
        dbPath,
        llmClient: createFakeLLMClient([
          { textDelta: "Seeded", finishReason: "stop" },
        ]),
        workdir,
      });

      await client.submitPromptAndWait("Seed session");
      const seededSnapshot = await client.getSnapshot();
      const sessionId = seededSnapshot.activeSessionId;
      if (!sessionId) {
        throw new Error("expected seeded prompt to create an active session");
      }

      const runLedger = createDatabaseRunLedger({
        now: () => 42_000,
        ownerId: "backend_live_owner",
        ownerPid: process.pid,
      });
      await runLedger.createPending({
        runId: "run_live_pending",
        sessionId,
        triggerSource: "user",
      });
      await runLedger.markRunning("run_live_pending");

      const restored = createPersistentUiBackendClient({
        dbPath,
        llmClient: createFakeLLMClient([]),
        startupSessionMode: { type: "continue" },
        workdir,
      });
      const snapshot = await restored.getSnapshot();
      const liveRun = requireRun(snapshot.runs, "run_live_pending");

      expect(liveRun.status).toEqual({
        kind: "running",
        runId: "run_live_pending",
      });
      expect(snapshot.status).toEqual({
        kind: "running",
        runId: "run_live_pending",
      });
    } finally {
      closeDatabase();
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("does not recover another live backend's active run when an idle backend starts", async () => {
    const directory = await tempDir("ohbaby-persistent-live-owner-steal-");
    try {
      const dbPath = join(directory, "agent.db");
      const workdir = join(directory, "workspace");
      const owner = createPersistentUiBackendClient({
        dbPath,
        llmClient: createFakeLLMClient([
          { textDelta: "Seeded", finishReason: "stop" },
        ]),
        workdir,
      });

      await owner.submitPromptAndWait("Seed session");
      const seededSnapshot = await owner.getSnapshot();
      const sessionId = seededSnapshot.activeSessionId;
      if (!sessionId) {
        throw new Error("expected seeded prompt to create an active session");
      }
      const runLedger = createDatabaseRunLedger({
        now: () => 42_000,
        ownerId: "backend_live_owner",
        ownerPid: process.pid,
      });
      await runLedger.createPending({
        runId: "run_live_owner",
        sessionId,
        triggerSource: "user",
      });
      await runLedger.markRunning("run_live_owner");

      const idleBackend = createPersistentUiBackendClient({
        dbPath,
        llmClient: createFakeLLMClient([]),
        workdir,
      });
      await idleBackend.getSnapshot();
      await idleBackend.dispose();

      const restored = createPersistentUiBackendClient({
        dbPath,
        llmClient: createFakeLLMClient([]),
        startupSessionMode: { type: "continue" },
        workdir,
      });
      const restoredSnapshot = await restored.getSnapshot();
      const liveRun = requireRun(restoredSnapshot.runs, "run_live_owner");

      expect(liveRun.status).toEqual({
        kind: "running",
        runId: "run_live_owner",
      });
    } finally {
      closeDatabase();
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("lets another backend submit a fresh session while a different session is running", async () => {
    const directory = await tempDir("ohbaby-persistent-multiwindow-");
    const firstStarted = createDeferred<undefined>();
    const releaseFirst = createDeferred<undefined>();
    let firstBackend:
      | ReturnType<typeof createPersistentUiBackendClient>
      | undefined;
    let secondBackend:
      | ReturnType<typeof createPersistentUiBackendClient>
      | undefined;
    let firstRun:
      | ReturnType<PersistentUiBackendClient["submitPromptAndWait"]>
      | undefined;
    try {
      const dbPath = join(directory, "agent.db");
      const workdir = join(directory, "workspace");
      firstBackend = createPersistentUiBackendClient({
        dbPath,
        llmClient: createBlockingLLMClient({
          release: releaseFirst.promise,
          started: firstStarted,
          text: "First backend completed",
        }),
        workdir,
      });
      secondBackend = createPersistentUiBackendClient({
        dbPath,
        llmClient: createFakeLLMClient([
          { textDelta: "Second backend completed", finishReason: "stop" },
        ]),
        workdir,
      });

      firstRun = firstBackend.submitPromptAndWait("Keep first window running");
      await withTimeout(
        firstStarted.promise,
        1_000,
        "first backend did not start running",
      );

      await expect(
        withTimeout(
          secondBackend.submitPromptAndWait("Run in another fresh window"),
          1_000,
          "second backend was blocked by another session's active run",
        ),
      ).resolves.toMatchObject({ prompt: { status: "succeeded" } });

      const secondSnapshot = await secondBackend.getSnapshot();
      expect(secondSnapshot.activeSessionId).toBeDefined();
      expect(
        secondSnapshot.sessions.some((session) =>
          session.messages.some((message) =>
            message.parts.some(
              (part) =>
                part.type === "text" &&
                part.text === "Run in another fresh window",
            ),
          ),
        ),
      ).toBe(true);

      releaseFirst.resolve(undefined);
      await firstRun;
      await firstBackend.dispose();
      await secondBackend.dispose();
    } finally {
      await secondBackend?.dispose();
      releaseFirst.resolve(undefined);
      await firstRun?.catch(() => undefined);
      await firstBackend?.dispose();
      closeDatabase();
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("queues a same-session prompt while a live owner run is active", async () => {
    const directory = await tempDir("ohbaby-persistent-session-queue-");
    try {
      const dbPath = join(directory, "agent.db");
      const workdir = join(directory, "workspace");
      const owner = createPersistentUiBackendClient({
        dbPath,
        llmClient: createFakeLLMClient([
          { textDelta: "Seeded", finishReason: "stop" },
        ]),
        workdir,
      });

      await owner.submitPromptAndWait("Seed session");
      const ownerSnapshot = await owner.getSnapshot();
      const ownerSessionId = ownerSnapshot.activeSessionId;
      if (!ownerSessionId) {
        throw new Error("expected seeded prompt to create an active session");
      }

      const runLedger = createDatabaseRunLedger({
        now: () => 42_000,
        ownerId: "backend_live_owner",
        ownerPid: process.pid,
      });
      await runLedger.createPending({
        runId: "run_owner_active",
        sessionId: ownerSessionId,
        triggerSource: "user",
      });
      await runLedger.markRunning("run_owner_active");

      const contender = createPersistentUiBackendClient({
        dbPath,
        llmClient: createFakeLLMClient([
          { textDelta: "Queued response", finishReason: "stop" },
        ]),
        workdir,
      });
      const queuedPrompt = contender.submitPromptAndWait("Run after owner", {
        sessionId: ownerSessionId,
      });
      const earlyResult = await Promise.race([
        queuedPrompt.then(() => "resolved"),
        new Promise<"pending">((resolve) => {
          setTimeout(() => {
            resolve("pending");
          }, 80);
        }),
      ]);

      expect(earlyResult).toBe("pending");

      await runLedger.markRunInterrupted("run_owner_active", "user-stop");
      await withTimeout(
        queuedPrompt,
        1_000,
        "same-session prompt did not resume after the active run finished",
      );

      const contenderSnapshot = await contender.getSnapshot();
      expect(contenderSnapshot.activeSessionId).toBe(ownerSessionId);
    } finally {
      closeDatabase();
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("recovers a dead-owner same-session run before submitting a prompt", async () => {
    const directory = await tempDir("ohbaby-persistent-owner-dead-submit-");
    try {
      const dbPath = join(directory, "agent.db");
      const workdir = join(directory, "workspace");
      const owner = createPersistentUiBackendClient({
        dbPath,
        llmClient: createFakeLLMClient([
          { textDelta: "Seeded", finishReason: "stop" },
        ]),
        workdir,
      });

      await owner.submitPromptAndWait("Seed session");
      const ownerSnapshot = await owner.getSnapshot();
      const ownerSessionId = ownerSnapshot.activeSessionId;
      if (!ownerSessionId) {
        throw new Error("expected seeded prompt to create an active session");
      }

      const exitedOwner = spawn(process.execPath, ["-e", "process.exit(0)"], {
        stdio: "ignore",
      });
      await once(exitedOwner, "exit");
      if (!exitedOwner.pid) throw new Error("Missing exited fixture owner PID");
      let observation: unknown;
      try {
        process.kill(exitedOwner.pid, 0);
      } catch (error) {
        observation = error;
      }
      expect(observation).toMatchObject({ code: "ESRCH" });
      const runLedger = createDatabaseRunLedger({
        now: () => 42_000,
        ownerId: "backend_dead_owner",
        ownerPid: exitedOwner.pid,
      });
      await runLedger.createPending({
        runId: "run_owner_stale",
        sessionId: ownerSessionId,
        triggerSource: "user",
      });
      await runLedger.markRunning("run_owner_stale");

      const contender = createPersistentUiBackendClient({
        dbPath,
        llmClient: createFakeLLMClient([
          { textDelta: "Recovered response", finishReason: "stop" },
        ]),
        workdir,
      });
      await expect(
        withTimeout(
          contender.submitPromptAndWait("Run after owner death", {
            sessionId: ownerSessionId,
          }),
          1_000,
          "dead-owner prompt was not recovered before submission",
        ),
      ).resolves.toMatchObject({ prompt: { status: "succeeded" } });

      const contenderSnapshot = await contender.getSnapshot();
      const staleRun = requireRun(contenderSnapshot.runs, "run_owner_stale");
      expect(contenderSnapshot.activeSessionId).toBe(ownerSessionId);
      expect(staleRun.status.kind).toBe("error");
    } finally {
      closeDatabase();
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("does not attach snapshot hooks unless explicitly enabled", async () => {
    const directory = await tempDir("ohbaby-persistent-no-snapshot-");
    try {
      const track = vi.fn(() =>
        Promise.reject(new Error("snapshot should be off")),
      );
      const capture = vi.fn(() =>
        Promise.reject(new Error("snapshot should be off")),
      );
      const snapshotService = {
        capture,
        track,
      } as unknown as SnapshotService;

      const client = createPersistentUiBackendClient({
        dbPath: join(directory, "agent.db"),
        llmClient: createFakeLLMClient([
          { textDelta: "No snapshot", finishReason: "stop" },
        ]),
        snapshotService,
        workdir: directory,
      });

      await client.submitPromptAndWait("Run without snapshot");

      expect(track).not.toHaveBeenCalled();
      expect(capture).not.toHaveBeenCalled();
    } finally {
      closeDatabase();
      await rm(directory, { force: true, recursive: true });
    }
  });

  it("runs enabled snapshot hooks even when an earlier observer hook fails", async () => {
    const directory = await tempDir("ohbaby-persistent-snapshot-hooks-");
    try {
      const track = vi.fn(() =>
        Promise.resolve({
          checkpointId: "checkpoint_1",
          createdAt: 1,
          preTreeRef: "a".repeat(40),
          sessionId: "session_1",
          turnId: "turn_1",
          workdir: directory,
        }),
      );
      const capture = vi.fn(() =>
        Promise.resolve({
          checkpointId: "checkpoint_1",
          createdAt: 2,
          fileCount: 0,
          patchId: "patch_1",
          postTreeRef: "b".repeat(40),
        }),
      );
      const snapshotService = {
        capture,
        track,
      } as unknown as SnapshotService;
      const failingHook: HookExecutor = {
        execute: vi.fn(() => Promise.reject(new Error("ordinary hook failed"))),
      };

      const client = createPersistentUiBackendClient({
        dbPath: join(directory, "agent.db"),
        enableSnapshots: true,
        hookExecutor: failingHook,
        llmClient: createFakeLLMClient([
          { textDelta: "Snapshot enabled", finishReason: "stop" },
        ]),
        snapshotService,
        workdir: directory,
      });

      await client.submitPromptAndWait("Run with snapshot");

      expect(track).toHaveBeenCalledTimes(1);
      expect(capture).toHaveBeenCalledTimes(1);
    } finally {
      closeDatabase();
      await rm(directory, { force: true, recursive: true });
    }
  });
});

it("refreshes a seeded SQLite view only after actual orphan repair and leaves retained work unsent", async () => {
  const directory = await tempDir("ohbaby-entry-repair-");
  let client: PersistentUiBackendClient | undefined;
  try {
    const workdir = join(directory, "workspace");
    const llm = createFakeLLMClient([
      { textDelta: "seed", finishReason: "stop" },
    ]);
    const execute = vi.spyOn(llm.provider, "streamResponse");
    client = createPersistentUiBackendClient({
      dbPath: join(directory, "agent.db"),
      workdir,
      llmClient: llm,
    });
    await client.submitPromptAndWait("seed");
    const sessionId = (await client.getSnapshot()).activeSessionId;
    if (!sessionId) throw new Error("Missing session");
    await client.initializeSession(sessionId);
    if (!client.getSessionView || !client.getSessionControl)
      throw new Error("Missing recovery API");
    const before = await client.getSessionView({ sessionId });
    const executions = execute.mock.calls.length;
    const ledger = createDatabaseRunLedger({
      ownerId: "dead",
      ownerPid: 2147483647,
    });
    await ledger.createPending({
      runId: "late-orphan",
      sessionId,
      triggerSource: "user",
    });
    await ledger.markRunning("late-orphan");
    await createDatabaseMessageStore().insertMessage({
      id: "orphan-answer",
      agent: "default",
      role: "assistant",
      sessionId,
      runId: "late-orphan",
      time: { created: Date.now() },
    });
    const { DatabasePromptSubmissionStore } =
      await import("../runtime/prompt-scheduler/database-store.js");
    const prompts = new DatabasePromptSubmissionStore({
      ownerId: "dead",
      ownerPid: 2147483647,
    });
    await prompts.accept({
      promptId: "late-queued",
      clientRequestId: "late-queued",
      scopeKey: workdir,
      sessionId,
      text: "do not auto-send",
      userMessageId: "late-user",
      maxQueuedPrompts: 100,
    });
    await client.initializeSession(sessionId);
    const repaired = await client.getSessionView({ sessionId });
    expect(repaired.version.viewGeneration).not.toBe(
      before.version.viewGeneration,
    );
    expect(repaired.runs.find((run) => run.id === "late-orphan")).toMatchObject(
      { status: { kind: "error" }, outcome: "interrupted" },
    );
    expect(
      repaired.prompts.find((prompt) => prompt.promptId === "late-queued")
        ?.status,
    ).toBe("retained");
    expect(repaired.executionRecovery).toEqual({ status: "ready" });
    expect((await client.getSessionControl({ sessionId })).runId).toBeNull();
    await client.initializeSession(sessionId);
    expect((await client.getSessionView({ sessionId })).version).toEqual(
      repaired.version,
    );
    expect(execute.mock.calls.length).toBe(executions);
  } finally {
    await client?.dispose();
    closeDatabase();
    await rm(directory, { force: true, recursive: true });
  }
});

it.each(["compact", "prompt"] as const)(
  "rejects cross-workspace %s admission when persistent backends share a database",
  async (operation) => {
    const directory = await tempDir("ohbaby-manual-owner-scope-");
    const clients: PersistentUiBackendClient[] = [];
    try {
      const dbPath = join(directory, "agent.db");
      const projectA = join(directory, "project-a");
      const projectB = join(directory, "project-b");
      await mkdir(projectA, { recursive: true });
      await mkdir(projectB, { recursive: true });
      const owner = createPersistentUiBackendClient({
        dbPath,
        workdir: projectA,
        llmClient: createFakeLLMClient([
          { textDelta: "Owner response", finishReason: "stop" },
        ]),
      });
      const other = createPersistentUiBackendClient({
        dbPath,
        workdir: projectB,
        llmClient: createFakeLLMClient([
          { textDelta: "Other response", finishReason: "stop" },
        ]),
      });
      clients.push(owner, other);
      await owner.submitPromptAndWait("Owned by workspace A");
      const sessionId = (await owner.getSnapshot()).activeSessionId;
      if (!sessionId) throw new Error("Expected owner session");
      if (!owner.getSessionView)
        throw new Error("Expected session view support");
      const before = (await owner.getSessionView({ sessionId })).session
        .messages;
      const action =
        operation === "compact"
          ? other.compactSession({ sessionId })
          : other.submitPromptAccepted("Must not enter another workspace", {
              sessionId,
            });
      await expect(action).rejects.toThrow(/another workspace/);
      expect(
        (await owner.getSessionView({ sessionId })).session.messages,
      ).toEqual(before);
      await expect(owner.compactSession({ sessionId })).resolves.toMatchObject({
        sessionId,
      });
      await expect(
        other.submitPromptAndWait("Work in B"),
      ).resolves.toMatchObject({ prompt: { status: "succeeded" } });
    } finally {
      await Promise.all(clients.map((client) => client.dispose()));
      closeDatabase();
      await rm(directory, { force: true, recursive: true });
    }
  },
);

it("S4-10 isolates failed recovery from healthy sessions and readable history until explicit retry", async () => {
  const directory = await tempDir("ohbaby-steer-startup-recovery-");
  const release = createDeferred<undefined>();
  const started = createDeferred<undefined>();
  let client: PersistentUiBackendClient | undefined;
  try {
    const workdir = join(directory, "workspace");
    const dbPath = join(directory, "agent.db");
    client = createPersistentUiBackendClient({
      dbPath,
      workdir,
      llmClient: createFakeLLMClient([
        { textDelta: "seed", finishReason: "stop" },
      ]),
    });
    const first = await client.submitPromptAccepted("seed recovery session");
    await client.waitForPrompt(first.promptId);
    const other = await client.createSession();
    await client.submitPromptAndWait("healthy session", {
      sessionId: other.id,
    });
    await client.dispose();
    client = undefined;
    const ledger = createDatabaseRunLedger({
      ownerId: "old-owner",
      ownerPid: 2147483647,
    });
    await ledger.createPending({
      runId: "stale-steer-run",
      sessionId: first.sessionId,
      triggerSource: "user",
    });
    await ledger.markRunning("stale-steer-run");
    const { DatabasePromptSubmissionStore } =
      await import("../runtime/prompt-scheduler/database-store.js");
    const { DatabaseCurrentRunInputStore } =
      await import("../runtime/prompt-scheduler/current-run-inputs.js");
    const prompts = new DatabasePromptSubmissionStore({
      ownerId: "old-owner",
      ownerPid: 2147483647,
    });
    await prompts.accept({
      promptId: "stale-steer-prompt",
      userMessageId: "stale-steer-message",
      clientRequestId: "stale-accept",
      sessionId: first.sessionId,
      scopeKey: workdir,
      text: "recover my original guidance",
      maxQueuedPrompts: 100,
    });
    const inputs = new DatabaseCurrentRunInputStore();
    await inputs.steerQueued({
      promptId: "stale-steer-prompt",
      expectedRunId: "stale-steer-run",
      clientRequestId: "stale-steer",
      sessionId: first.sessionId,
      scopeKey: workdir,
    });
    getDatabase()
      .prepare(
        "UPDATE run_ledger SET owner_id=NULL, owner_pid=NULL WHERE run_id='stale-steer-run'",
      )
      .run();
    client = createPersistentUiBackendClient({
      dbPath,
      workdir,
      resumeSessionId: other.id,
      llmClient: createConcurrentBlockingLLMClient({
        onStarted: () => {
          started.resolve(undefined);
        },
        release: release.promise,
      }),
    });
    if (!client.getSessionView || !client.getSessionHistory)
      throw new Error("Session recovery API unavailable");
    const snapshot = await client.getSnapshot();
    expect(
      snapshot.sessions.find((session) => session.id === first.sessionId)
        ?.unconsumedSteers,
    ).toBeUndefined();
    await client.initializeSession(other.id);
    expect(
      (await client.getSessionView({ sessionId: other.id })).session
        .unconsumedSteers,
    ).toEqual([]);
    await expect(client.initializeSession(first.sessionId)).rejects.toThrow(
      /unknown owner/i,
    );
    const blocked = await client.getSessionView({ sessionId: first.sessionId });
    expect(blocked.session.unconsumedSteers).toBeUndefined();
    expect(blocked.executionRecovery?.status).toBe("blocked");
    expect(blocked.executionRecovery).toHaveProperty(
      "message",
      expect.stringMatching(/unknown owner/i),
    );
    expect(JSON.stringify(blocked.session.messages)).toContain(
      "seed recovery session",
    );
    expect(
      JSON.stringify(
        (await client.getSessionHistory({ sessionId: first.sessionId }))
          .messages,
      ),
    ).toContain("seed recovery session");
    const healthy = await client.submitPromptAccepted("still healthy", {
      sessionId: other.id,
    });
    await started.promise;
    const queued = await client.submitPromptAccepted("cancel healthy queue", {
      sessionId: other.id,
    });
    expect(queued.status).toBe("queued");
    expect(
      (await client.cancelQueuedPrompt({ promptId: queued.promptId })).status,
    ).toBe("cancelled");
    release.resolve(undefined);
    expect((await client.waitForPrompt(healthy.promptId)).prompt.status).toBe(
      "succeeded",
    );
    // Reading again must retain unknown recovery, without retrying execution repair.
    expect(
      (await client.getSnapshot()).sessions.find(
        (session) => session.id === first.sessionId,
      )?.unconsumedSteers,
    ).toBeUndefined();
    getDatabase()
      .prepare(
        "UPDATE run_ledger SET owner_id='old-owner', owner_pid=2147483647 WHERE run_id='stale-steer-run'",
      )
      .run();
    await client.initializeSession(first.sessionId);
    const view = await client.getSessionView({ sessionId: first.sessionId });
    expect(view.executionRecovery).toEqual({ status: "ready" });
    expect(view.session.unconsumedSteers).toMatchObject([
      {
        promptId: "stale-steer-prompt",
        text: "recover my original guidance",
        state: "unconsumed",
      },
    ]);
    expect(
      (await client.getSnapshot()).sessions.find(
        (session) => session.id === first.sessionId,
      )?.unconsumedSteers,
    ).toEqual(view.session.unconsumedSteers);
  } finally {
    release.resolve(undefined);
    await client?.dispose();
    closeDatabase();
    await rm(directory, { force: true, recursive: true });
  }
});

describe("persistent conversation rewind", () => {
  let directory: string;
  let client: PersistentUiBackendClient;
  const requests: InterfaceProviderRequest[] = [];
  let model: LLMClientInstance<FakeSdkClient>;
  function open(hookExecutor?: HookExecutor): PersistentUiBackendClient {
    return createPersistentUiBackendClient({
      dbPath: join(directory, "agent.db"),
      workdir: join(directory, "workspace"),
      llmClient: model,
      enableSnapshots: false,
      hookExecutor,
    });
  }
  beforeEach(async () => {
    directory = await tempDir("ohbaby-rewind-");
    vi.stubEnv("OHBABY_HOME", join(directory, "home"));
    requests.length = 0;
    model = createSequentialFakeLLMClient(
      Array.from({ length: 8 }, () => [
        { textDelta: "Reply", finishReason: "stop" },
      ]),
      requests,
    );
  });
  afterEach(async () => {
    await client.dispose();
    vi.unstubAllEnvs();
    closeDatabase();
    await rm(directory, { force: true, recursive: true });
  });

  async function trackedWrite(
    prompt: { sessionId: string; runId?: string },
    name: string,
    before: string | null,
    after: string,
  ): Promise<string> {
    const path = join(await realpath(join(directory, "workspace")), name);
    const saved =
      before === null ? undefined : await storeBlob(prompt.sessionId, before);
    try {
      await writeFile(path, after);
      await recordFileWrite(
        getDatabase(),
        {
          sessionId: prompt.sessionId,
          rootRunId: required(prompt.runId),
          path,
        },
        contentHash(after),
        {
          beforeHash: saved?.hash ?? null,
          backupState: saved ? "stored" : "absent",
          createdAt: Date.now(),
        },
      );
    } finally {
      saved?.release();
    }
    return path;
  }

  it.each(["default", "full-access"] as const)(
    "T16 restores sensitive files both ways with no extra confirmation and no live run in %s",
    async (level) => {
      client = open();
      const { prompt } = await client.submitPromptAndWait("track a file");
      const { sessionId, promptId } = prompt;
      await client.setPermission({ sessionId, level });
      const file = await trackedWrite(prompt, ".env", "before", "after");
      const target = { sessionId, promptId };
      const count = requests.length;
      const plan = await client.previewRewind(target);
      const result = await client.rewindSession({
        ...target,
        files: "restore",
        planHash: plan.planHash,
      });
      expect(await readFile(file, "utf8")).toBe("before");
      const undo = {
        sessionId,
        revision: required(result.undoRewindRevision),
      };
      expect(await client.checkUndoRewind(undo)).toEqual({ available: true });
      await client.undoRewind(undo);
      expect(await readFile(file, "utf8")).toBe("after");
      // No model request and no approval request for either direction.
      expect(requests).toHaveLength(count);
      expect((await client.getSnapshot()).permissions).toHaveLength(0);
    },
  );

  it("T5 restores an edit and removes a creation after the run and its lease have ended", async () => {
    const calls = [
      ["read", { file_path: "note.txt" }],
      [
        "edit",
        { file_path: "note.txt", old_string: "old", new_string: "edited" },
      ],
      ["write", { file_path: "new.txt", content: "created" }],
      ["write", { file_path: "binary.txt", content: "refused" }],
    ] as const;
    model = createSequentialFakeLLMClient(
      [
        ...calls.map(([name, args], index): InterfaceProviderStreamEvent[] => [
          {
            finishReason: "tool_calls",
            toolCallDeltas: [
              {
                index: 0,
                id: "tool-" + String(index),
                name,
                argumentsDelta: JSON.stringify(args),
              },
            ],
          },
        ]),
        [{ finishReason: "stop", textDelta: "Done" }],
      ],
      requests,
    );
    client = open();
    const { id: sessionId } = await client.createSession();
    await client.setPermission({ sessionId, level: "full-access" });
    const edited = join(directory, "workspace", "note.txt");
    const created = join(directory, "workspace", "new.txt");
    const refused = join(directory, "workspace", "binary.txt");
    const original = "\ufeffold\r\n";
    await writeFile(edited, original);
    await writeFile(refused, "\0binary");
    const { prompt } = await client.submitPromptAndWait("make changes", {
      sessionId,
    });
    expect(requests).toHaveLength(5);
    expect(await readFile(edited, "utf8")).toBe("\ufeffedited\r\n");
    expect(await readFile(created, "utf8")).toBe("created");
    expect(await readFile(refused, "utf8")).toBe("\0binary");
    await client.dispose();
    closeDatabase();
    client = open();
    const target = { sessionId, promptId: prompt.promptId };
    const preview = await client.previewRewind(target);
    expect(preview).toMatchObject({
      changedFileCount: 2,
      conflicts: [],
      unavailable: [],
    });
    await client.rewindSession({
      ...target,
      planHash: preview.planHash,
      files: "restore",
    });
    expect(await readFile(edited, "utf8")).toBe(original);
    await expect(stat(created)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(refused, "utf8")).toBe("\0binary");
  });

  it("joint rewind restores earliest bytes, deletes new files and reverses after a restart", async () => {
    client = open();
    const { sessionId } = (await client.submitPromptAndWait("first")).prompt;
    const { prompt: second } = await client.submitPromptAndWait(
      "second needle",
      { sessionId },
    );
    const a = await trackedWrite(second, "a", "\ufeffbefore\r\n", "middle");
    const b = await trackedWrite(second, "b", "", "after");
    const { prompt: third } = await client.submitPromptAndWait("third", {
      sessionId,
    });
    await trackedWrite(third, "a", "middle", "last");
    await mkdir(join(directory, "workspace", "bin"));
    const c = await trackedWrite(third, "bin/c", null, "#!/bin/sh");
    await chmod(c, 0o751);
    await chmod(a, 0o744);
    // Windows only exposes a subset of POSIX permission bits.
    const modeC = (await stat(c)).mode & 0o777;
    const modeA = (await stat(a)).mode & 0o777;
    const target = { sessionId, promptId: second.promptId };
    const preview = await client.previewRewind(target);
    expect(preview).toEqual({
      changedFileCount: 3,
      planHash: expect.stringMatching(/^[0-9a-f]{64}$/u) as unknown,
      conflicts: [],
      unavailable: [],
    });
    const result = await client.rewindSession({
      ...target,
      planHash: preview.planHash,
      files: "restore",
    });
    expect(result).toEqual({
      sessionId,
      restoredText: "second needle",
      undoRewindRevision: 1,
    });
    expect(await readFile(a, "utf8")).toBe("\ufeffbefore\r\n");
    expect((await stat(a)).mode & 0o777).toBe(modeA);
    expect(await readFile(b, "utf8")).toBe("");
    expect(await readdir(join(directory, "workspace", "bin"))).toEqual([]);
    expect(
      (await client.getSessionView?.({ sessionId }))?.session,
    ).toMatchObject({ rewindRevision: 1, undoRewindRevision: 1 });
    expect(searchGlobalSessions({ query: "second needle" }).hits).toHaveLength(
      0,
    );
    const undo = { sessionId, revision: 1 };
    await client.dispose();
    closeDatabase();
    client = open();
    expect(await client.checkUndoRewind(undo)).toEqual({ available: true });
    expect(await client.undoRewind(undo)).toEqual({ sessionId, revision: 2 });
    expect(
      (await client.getSessionView?.({ sessionId }))?.session.rewindRevision,
    ).toBe(2);
    expect(searchGlobalSessions({ query: "second needle" }).hits).toHaveLength(
      1,
    );
    expect(await readFile(a, "utf8")).toBe("last");
    expect(await readFile(b, "utf8")).toBe("after");
    expect(await readFile(c, "utf8")).toBe("#!/bin/sh");
    expect((await stat(c)).mode & 0o777).toBe(modeC);
    await expect(client.undoRewind(undo)).rejects.toMatchObject({
      code: "REWIND_UNDO_EXPIRED",
    });
    const again = await client.previewRewind(target);
    expect(again.changedFileCount).toBe(3);
    expect(again.planHash).not.toBe(preview.planHash);
    await client.rewindSession({
      ...target,
      files: "restore",
      planHash: again.planHash,
    });
    await client.submitPromptAndWait("continue", { sessionId });
    const sent = JSON.stringify(requests.at(-1)?.messages);
    for (const file of [a, b, c])
      expect(sent).toContain(JSON.stringify(file).slice(1, -1));
    expect(sent).toContain("These files were restored");
    expect(readUndo(getDatabase(), sessionId)).toBeUndefined();
    expect(
      listFileHistory(getDatabase(), sessionId, [
        required(second.runId),
        required(third.runId),
      ]),
    ).toEqual([]);
    await client.submitPromptAndWait("next", { sessionId });
    expect(
      getDatabase()
        .prepare(
          "SELECT count(*) AS n FROM part WHERE json_extract(data,'$.metadata.reminderType')='rewind'",
        )
        .get(),
    ).toEqual({ n: 1 });
  });

  it("joint rewind with a replacement merges old, new and overwritten files for Undo", async () => {
    client = open();
    const { prompt } = await client.submitPromptAndWait("original");
    const { sessionId, promptId } = prompt;
    const a = await trackedWrite(prompt, "a", "white", "red");
    const { planHash } = await client.previewRewind({ sessionId, promptId });
    const result = await client.rewindSession({
      sessionId,
      promptId,
      files: "restore",
      planHash,
      text: "replacement question",
    });
    const replacement = (
      await client.waitForPrompt(required(result.prompt).promptId)
    ).prompt;
    expect(
      (await client.getSessionView?.({ sessionId }))?.session,
    ).toMatchObject({
      undoRewindRunId: replacement.runId,
      undoRewindRevision: 1,
    });
    await trackedWrite(replacement, "a", "white", "blue");
    const b = await trackedWrite(replacement, "b", null, "created");
    const c = await trackedWrite(replacement, "c", "old", "new");
    const undo = { sessionId, revision: 1 };
    const clientRequestId = required(result.prompt).clientRequestId;
    await expect(
      client.submitPromptAccepted("different", { sessionId, clientRequestId }),
    ).rejects.toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });
    expect(
      (
        await client.submitPromptAccepted("replacement question", {
          sessionId,
          clientRequestId,
        })
      ).promptId,
    ).toBe(replacement.promptId);
    expect(await client.checkUndoRewind(undo)).toEqual({ available: true });
    await writeFile(a, "green");
    await expect(client.undoRewind(undo)).rejects.toMatchObject({
      code: "REWIND_UNDO_EXPIRED",
    });
    expect(await client.checkUndoRewind(undo)).toEqual({ available: false });
    await writeFile(a, "blue");
    const count = requests.length;
    await client.undoRewind(undo);
    expect(requests).toHaveLength(count);
    expect(await readFile(a, "utf8")).toBe("red");
    await expect(stat(b)).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(c, "utf8")).toBe("old");
    const view = await client.getSessionView?.({ sessionId });
    expect(view?.session.messages.map((m) => m.id)).toContain(
      prompt.userMessageId,
    );
    expect(view?.session.messages.map((m) => m.id)).not.toContain(
      replacement.userMessageId,
    );
    expect(view?.session.undoRewindRevision).toBeUndefined();
    await client.submitPromptAndWait("after undo", { sessionId });
    const sent = JSON.stringify(requests.at(-1)?.messages);
    expect(sent).toContain("original");
    expect(sent).not.toContain("replacement question");
    expect(sent).not.toContain("These files were restored");
  });
  it("rejects stale approvals and compensates a failed database commit in both directions", async () => {
    client = open();
    const { prompt } = await client.submitPromptAndWait("commit fail");
    const { sessionId, promptId } = prompt;
    const input = { sessionId, promptId };
    const a = await trackedWrite(prompt, "new", null, "executable");
    await chmod(a, 0o755);
    const modeA = (await stat(a)).mode & 0o777;
    const stale = await client.previewRewind(input);
    const b = await trackedWrite(prompt, "b", "old", "new");
    for (const files of ["restore", "force"] as const)
      await expect(
        client.rewindSession({ ...input, files, planHash: stale.planHash }),
      ).rejects.toMatchObject({ code: "REWIND_FILES_CONFLICT" });
    const db = getDatabase();
    const writer = db.prepare(
      "SELECT rewind_writer_pid AS pid,rewind_revision AS revision FROM session WHERE id=?",
    );
    const fail = (): void => {
      db.prepare(
        "CREATE TRIGGER reject_rewind BEFORE UPDATE OF rewind_revision ON session BEGIN SELECT RAISE(ABORT,'test failure'); END",
      ).run();
    };
    const retry = (): void => {
      db.prepare("DROP TRIGGER reject_rewind").run();
    };
    const restore = async (): ReturnType<
      PersistentUiBackendClient["rewindSession"]
    > =>
      client.rewindSession({
        ...input,
        files: "restore",
        planHash: (await client.previewRewind(input)).planHash,
      });
    fail();
    await expect(restore()).rejects.toMatchObject({
      code: "REWIND_FILES_FAILED",
    });
    expect(writer.get(sessionId)).toEqual({ pid: null, revision: 0 });
    expect((await stat(a)).mode & 0o777).toBe(modeA);
    expect(await readFile(a, "utf8")).toBe("executable");
    expect(await readFile(b, "utf8")).toBe("new");
    retry();
    db.prepare("UPDATE session SET rewind_writer_pid=? WHERE id=?").run(
      process.pid,
      sessionId,
    );
    await expect(restore()).rejects.toMatchObject({ code: "SESSION_RUNNING" });
    db.prepare(
      "UPDATE session SET rewind_writer_pid=2147483647 WHERE id=?",
    ).run(sessionId);
    await restore();
    const undo = { sessionId, revision: 1 };
    fail();
    await expect(client.undoRewind(undo)).rejects.toMatchObject({
      code: "REWIND_FILES_FAILED",
    });
    expect(writer.get(sessionId)).toEqual({ pid: null, revision: 1 });
    expect(await readFile(b, "utf8")).toBe("old");
    await expect(stat(a)).rejects.toMatchObject({ code: "ENOENT" });
    retry();
    const peer = open();
    try {
      await peer.initializeSession(sessionId);
      const results = await Promise.allSettled([
        client.undoRewind(undo),
        peer.undoRewind(undo),
      ]);
      expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
      const failed = results.find((r) => r.status === "rejected");
      expect(failed).toMatchObject({
        reason: {
          code: expect.stringMatching(
            /SESSION_RUNNING|REWIND_UNDO_EXPIRED/u,
          ) as unknown,
        },
      });
    } finally {
      await peer.dispose();
    }
    expect(writer.get(sessionId)).toEqual({ pid: null, revision: 2 });
    expect(await readFile(a, "utf8")).toBe("executable");
    expect(await readFile(b, "utf8")).toBe("new");
  });

  it("forces only available changes and preserves the user's overwritten version for Undo", async () => {
    client = open();
    const { prompt } = await client.submitPromptAndWait("force test");
    const { sessionId, promptId } = prompt;
    const a = await trackedWrite(prompt, "a", "original", "agent");
    await writeFile(a, "manual");
    const b = await trackedWrite(prompt, "b", "lost", "second");
    const c = await trackedWrite(prompt, "c", "same", "modified");
    await writeFile(c, "same");
    await rm(
      join(
        directory,
        "home",
        "sessions",
        sessionId,
        "file-history",
        contentHash("lost"),
      ),
    );
    const { planHash, ...preview } = await client.previewRewind({
      sessionId,
      promptId,
    });
    expect(preview).toEqual({
      changedFileCount: 2,
      conflicts: [{ path: a, reason: "modified" }],
      unavailable: [{ path: b, reason: "backup-lost" }],
    });
    await expect(
      client.rewindSession({ sessionId, promptId, files: "restore", planHash }),
    ).rejects.toMatchObject({ code: "REWIND_FILES_CONFLICT" });
    expect(await readFile(a, "utf8")).toBe("manual");
    const result = await client.rewindSession({
      sessionId,
      promptId,
      files: "force",
      planHash,
    });
    expect(result.files?.skipped).toEqual(preview.unavailable);
    expect(await readFile(a, "utf8")).toBe("original");
    expect(await readFile(b, "utf8")).toBe("second");
    expect(
      readUndo(getDatabase(), sessionId)?.files.map((f) => f.path),
    ).toEqual([a]);
    await writeFile(b, "untracked");
    await client.undoRewind({ sessionId, revision: 1 });
    expect(await readFile(a, "utf8")).toBe("manual");
    expect(await readFile(b, "utf8")).toBe("untracked");
  });

  it.each([true, false])(
    "uses only visible turns after a conversation cut (replacement touched retained file = %s)",
    async (touch) => {
      client = open();
      const { prompt: first } = await client.submitPromptAndWait("earlier");
      const { sessionId } = first;
      const b = await trackedWrite(first, "b", "original", "changed");
      const { prompt: second } = await client.submitPromptAndWait("later", {
        sessionId,
      });
      const a = await trackedWrite(second, "a", null, "kept");
      const result = await client.rewindSession({
        sessionId,
        promptId: second.promptId,
        text: "replacement",
      });
      const replacement = (
        await client.waitForPrompt(required(result.prompt).promptId)
      ).prompt;
      expect(
        listFileHistory(getDatabase(), sessionId, [required(second.runId)]),
      ).toEqual([]);
      expect(JSON.stringify(requests.at(-1)?.messages)).toContain(
        "may still be on disk",
      );
      if (touch) await trackedWrite(replacement, "a", "kept", "touched");
      const target = { sessionId, promptId: first.promptId };
      const { planHash, changedFileCount } = await client.previewRewind(target);
      expect(changedFileCount).toBe(touch ? 2 : 1);
      await client.rewindSession({ ...target, planHash, files: "restore" });
      expect(await readFile(a, "utf8")).toBe("kept");
      expect(await readFile(b, "utf8")).toBe("original");
      const notice = getDatabase()
        .prepare<{
          body: string;
        }>("SELECT rewind_notice AS body FROM session WHERE id=?")
        .get(sessionId);
      expect(JSON.parse(required(notice).body)).toMatchObject({
        retained: touch ? [] : [a],
      });
      await client.undoRewind({ sessionId, revision: 2 });
      await client.submitPromptAndWait("keep going", { sessionId });
      const keys = getDatabase()
        .prepare(
          "SELECT json_extract(data,'$.metadata.key') AS key FROM part WHERE json_extract(data,'$.metadata.reminderType')='rewind'",
        )
        .all();
      expect(keys).toEqual([{ key: "rewind:1" }]);
    },
  );

  it.each([true, false])(
    "records compactions with and without summaries during Undo (undo = %s)",
    async (undo) => {
      client = open();
      const { prompt: keep } = await client.submitPromptAndWait("keep");
      const { sessionId } = keep;
      const store = createDatabaseMessageStore();
      const parts = (await store.listBySession(sessionId)).flatMap(
        (m) => m.parts,
      );
      const compact = async (i: number, id?: string): Promise<void> => {
        const at = Date.now() + i;
        const result = await store.commitCompaction({
          sessionId,
          compactedAt: at,
          updatedAt: at,
          expectedParts: [parts[i]],
          summary: id
            ? {
                message: {
                  id,
                  sessionId,
                  role: "assistant",
                  agent: "context-summary",
                  time: { created: at, completed: at },
                },
                partId: id + "-part",
                data: {
                  type: "text",
                  text: id,
                  metadata: { kind: "context-summary" },
                },
              }
            : undefined,
        });
        expect(result).toBeDefined();
      };
      await compact(0, "old-summary");
      await expect(
        client.previewRewind({ sessionId, promptId: keep.promptId }),
      ).rejects.toMatchObject({ code: "REWIND_BEFORE_COMPACTION" });
      const { prompt } = await client.submitPromptAndWait("remove", {
        sessionId,
      });
      await trackedWrite(prompt, "a", "white", "red");
      const input = { sessionId, promptId: prompt.promptId };
      const { planHash } = await client.previewRewind(input);
      await client.rewindSession({ ...input, files: "restore", planHash });
      await compact(1, "new-summary");
      await compact(2);
      expect(readUndo(getDatabase(), sessionId)).toMatchObject({
        summaryIds: ["new-summary"],
        partIds: [parts[1].id, parts[2].id],
      });
      if (undo) await client.undoRewind({ sessionId, revision: 1 });
      else await client.submitPromptAndWait("next user", { sessionId });
      const history = await store.listBySession(sessionId);
      expect(history.some((m) => m.info.id === "new-summary")).toBe(!undo);
      expect(history.some((m) => m.info.id === "old-summary")).toBe(true);
      const compacted = history.flatMap((m) =>
        m.parts.filter((p) => p.time?.compacted).map((p) => p.id),
      );
      expect(compacted).toEqual(parts.slice(0, undo ? 1 : 3).map((p) => p.id));
      expect(readUndo(getDatabase(), sessionId)).toBeUndefined();
      expect(
        listFileHistory(getDatabase(), sessionId, [required(prompt.runId)]),
      ).toHaveLength(undo ? 1 : 0);
    },
  );
  it.each(["edit", "write"] as const)(
    "uses fresh %s versions after both kinds of rewind, then rejects stale reads",
    async (tool) => {
      const path = join(directory, "workspace", "note.txt");
      const call = (
        id: string,
        name: string,
        args: Record<string, string> = {},
      ): InterfaceProviderStreamEvent[] => [
        {
          finishReason: "tool_calls",
          toolCallDeltas: [
            {
              index: 0,
              id,
              name,
              argumentsDelta: JSON.stringify({
                file_path: "note.txt",
                ...args,
              }),
            },
          ],
        },
      ];
      const reply: InterfaceProviderStreamEvent[] = [
        { finishReason: "stop", textDelta: "Done" },
      ];
      const mutate = (
        id: string,
        from: string,
        to: string,
      ): InterfaceProviderStreamEvent[] =>
        call(
          id,
          tool,
          tool === "edit"
            ? { old_string: from, new_string: to }
            : { content: to },
        );
      model = createSequentialFakeLLMClient(
        [
          mutate("initial", "start", "agent"),
          reply,
          mutate("plain", "manual", "again"),
          reply,
          call("observe", "read"),
          reply,
          mutate("stale", "again", "wrong"),
          reply,
          mutate("fresh", "another", "final"),
          reply,
          call("again", "read"),
          reply,
          mutate("stale2", "final", "wrong"),
          reply,
        ],
        requests,
      );
      client = open();
      const { id: sessionId } = await client.createSession();
      await client.setPermission({ sessionId, level: "full-access" });
      await writeFile(path, "start");
      const send = async (
        text: string,
      ): Promise<import("ohbaby-sdk").UiPromptSubmission> =>
        (await client.submitPromptAndWait(text, { sessionId })).prompt;
      const original = await send("first");
      expect(await readFile(path, "utf8")).toBe("agent");
      await client.rewindSession({ sessionId, promptId: original.promptId });
      await writeFile(path, "manual");
      const plain = await send("mutate after conversation rewind");
      expect(await readFile(path, "utf8")).toBe("again");
      await send("read");
      await writeFile(path, "again\nappended");
      await send("stale");
      expect(await readFile(path, "utf8")).toBe("again\nappended");
      const input = { sessionId, promptId: plain.promptId };
      await client.rewindSession({
        ...input,
        files: "force",
        planHash: (await client.previewRewind(input)).planHash,
      });
      expect(await readFile(path, "utf8")).toBe("manual");
      await writeFile(path, "another");
      await send("mutate after file rewind");
      expect(await readFile(path, "utf8")).toBe("final");
      await send("read again");
      await writeFile(path, "final\nappended");
      await send("stale again");
      expect(await readFile(path, "utf8")).toBe("final\nappended");
    },
  );

  it("disables Undo on a failed replacement write record without losing the tool write", async () => {
    model = createSequentialFakeLLMClient(
      [
        [{ finishReason: "stop", textDelta: "initial" }],
        [
          {
            finishReason: "tool_calls",
            toolCallDeltas: [
              {
                id: "failed-record",
                index: 0,
                name: "write",
                argumentsDelta: JSON.stringify({
                  file_path: "failure.txt",
                  content: "written",
                }),
              },
            ],
          },
        ],
        [{ finishReason: "stop", textDelta: "done" }],
      ],
      requests,
    );
    client = open();
    const { prompt } = await client.submitPromptAndWait("initial");
    const { sessionId, promptId } = prompt;
    await client.setPermission({ sessionId, level: "full-access" });
    const { planHash } = await client.previewRewind({ sessionId, promptId });
    getDatabase()
      .prepare(
        "CREATE TRIGGER fail_record BEFORE INSERT ON file_history BEGIN SELECT RAISE(ABORT,'test'); END",
      )
      .run();
    const { prompt: receipt } = await client.rewindSession({
      sessionId,
      promptId,
      files: "restore",
      planHash,
      text: "replacement",
    });
    await client.waitForPrompt(required(receipt).promptId);
    expect(
      await readFile(join(directory, "workspace", "failure.txt"), "utf8"),
    ).toBe("written");
    const undo = { sessionId, revision: 1 };
    expect(await client.checkUndoRewind(undo)).toEqual({ available: false });
    await expect(client.undoRewind(undo)).rejects.toThrow("not recorded");
  });

  it("merges pending notices, ignores hidden records and carries only actual tools", async () => {
    client = open();
    const { prompt: first } = await client.submitPromptAndWait("one");
    const { sessionId } = first;
    const { prompt: second } = await client.submitPromptAndWait("two", {
      sessionId,
    });
    const { prompt: third } = await client.submitPromptAndWait("three", {
      sessionId,
    });
    const a = await trackedWrite(third, "a", null, "kept");
    await client.rewindSession({ sessionId, promptId: third.promptId });
    await client.rewindSession({ sessionId, promptId: second.promptId });
    const notice = getDatabase().prepare<{ body: string | null }>(
      "SELECT rewind_notice AS body FROM session WHERE id=?",
    );
    expect(JSON.parse(required(notice.get(sessionId)?.body))).toMatchObject({
      retained: [a],
      revision: 2,
    });
    const { prompt: delivered } = await client.submitPromptAndWait(
      "received notice",
      { sessionId },
    );
    const { prompt: empty } = await client.submitPromptAndWait("empty", {
      sessionId,
    });
    await client.rewindSession({ sessionId, promptId: empty.promptId });
    expect(notice.get(sessionId)?.body).toBeNull();
    expect(
      (await client.previewRewind({ sessionId, promptId: first.promptId }))
        .changedFileCount,
    ).toBe(0);
    expect(delivered.runId).toBeDefined();
  });
  async function recordChild(
    sessionId: string,
    rootRunId: string,
    id: string,
  ): Promise<string> {
    const store = new DatabaseSubagentExecutionStore({ db: getDatabase() });
    const key = {
      executionId: id,
      parentSessionId: sessionId,
      requesterScopeId: "primary",
    };
    await store.accept({
      ...key,
      requestId: id,
      requesterRunId: rootRunId,
      rootSessionId: sessionId,
      rootRunId,
      subagentId: "writer",
      mode: "foreground",
      prompt: "write",
      createdAt: 1,
    });
    await store.bindChild(key, { sessionId, contextScopeId: "scope-" + id }, 2);
    const childRunId = "run-" + id;
    getDatabase()
      .prepare(
        "INSERT INTO run_ledger(run_id,session_id,trigger,status,created_at,context_scope_id) VALUES(?,?,'agent','succeeded',3,?)",
      )
      .run(childRunId, sessionId, "scope-" + id);
    await store.start(key, childRunId, 3);
    await store.finish(key, { status: "completed", completedAt: 4 });
    return childRunId;
  }

  it("includes descendants and goal continuations, keeps a fork isolated, and restores only this cut even with identical timestamps", async () => {
    client = open();
    const { prompt: keep } = await client.submitPromptAndWait("kept");
    const { sessionId } = keep;
    const { prompt: origin } = await client.submitPromptAndWait("origin", {
      sessionId,
    });
    const fork = await client.forkSession({ sessionId });
    const db = getDatabase();
    const inherited = required(
      db
        .prepare<{
          promptId: string;
        }>(
          "SELECT prompt_id AS promptId FROM prompt_submission WHERE session_id=? AND text='origin'",
        )
        .get(fork.sessionId),
    );
    expect(inherited.promptId).not.toBe(origin.promptId);
    const child = await recordChild(
      sessionId,
      required(origin.runId),
      "initial-child",
    );
    const d = await trackedWrite(
      { sessionId, runId: child },
      "d",
      "before",
      "child",
    );
    const forkInput = {
      sessionId: fork.sessionId,
      promptId: inherited.promptId,
    };
    expect((await client.previewRewind(forkInput)).changedFileCount).toBe(0);
    await client.rewindSession(forkInput);
    expect(await readFile(d, "utf8")).toBe("child");
    const { prompt: previous } = await client.submitPromptAndWait(
      "previously hidden",
      { sessionId },
    );
    await recordChild(sessionId, required(previous.runId), "old-child");
    await client.rewindSession({ sessionId, promptId: previous.promptId });
    const goal = (runId: string): void => {
      const at = Date.now();
      db.prepare(
        "INSERT INTO run_ledger(run_id,session_id,trigger,status,created_at) VALUES(?,?,'goal','succeeded',?)",
      ).run(runId, sessionId, at);
      insertMessageRow(db, {
        id: runId + "-reply",
        sessionId,
        role: "assistant",
        agent: "build",
        runId,
        time: { created: at, completed: at },
      });
    };
    goal("goal-before");
    const g = await trackedWrite(
      { sessionId, runId: "goal-before" },
      "goal",
      "zero",
      "goal",
    );
    const input = { sessionId, promptId: origin.promptId };
    const { planHash, changedFileCount } = await client.previewRewind(input);
    expect(changedFileCount).toBe(2);
    await client.rewindSession({ ...input, files: "restore", planHash });
    expect(await readFile(d, "utf8")).toBe("before");
    expect(await readFile(g, "utf8")).toBe("zero");
    const undo = required(readUndo(db, sessionId));
    expect(undo.executionIds).toEqual(["initial-child"]);
    for (const table of [
      "message",
      "prompt_submission",
      "subagent_execution",
    ]) {
      db.prepare(
        `UPDATE ${table} SET rewound_at=? WHERE rewound_at IS NOT NULL`,
      ).run(undo.rewoundAt);
    }
    goal("goal-after");
    const afterChild = await recordChild(
      sessionId,
      "goal-after",
      "after-child",
    );
    const extra = await trackedWrite(
      { sessionId, runId: afterChild },
      "extra",
      "untouched",
      "child",
    );
    const older = await trackedWrite(keep, "older", "prior", "background");
    const n = requests.length;
    await client.undoRewind({ sessionId, revision: 2 });
    expect(requests).toHaveLength(n);
    expect(await readFile(d, "utf8")).toBe("child");
    expect(await readFile(g, "utf8")).toBe("goal");
    expect(await readFile(extra, "utf8")).toBe("untouched");
    expect(await readFile(older, "utf8")).toBe("background");
    expect(
      db
        .prepare(
          "SELECT execution_id FROM subagent_execution WHERE rewound_at IS NULL",
        )
        .all(),
    ).toEqual([{ execution_id: "initial-child" }]);
    const history = await client.getSessionHistory?.({ sessionId });
    expect(history?.messages.map((m) => m.id)).toContain(origin.userMessageId);
    expect(history?.messages.map((m) => m.id)).not.toContain(
      previous.userMessageId,
    );
    expect(history?.prompts.map((p) => p.promptId)).not.toContain(
      previous.promptId,
    );
    expect(history?.messages.map((m) => m.id)).not.toContain(
      "goal-after-reply",
    );
  });

  it("does not stop a busy replacement, and expires Undo as soon as the session admits a queued prompt", async () => {
    const blocked = createDeferred<undefined>(),
      release = createDeferred<undefined>();
    const fallback = model.provider.streamResponse.bind(model.provider);
    model.provider.streamResponse = async (
      request,
    ): ReturnType<typeof fallback> => {
      if (!isSessionTitleGenerationRequest(request) && requests.length === 1) {
        blocked.resolve(undefined);
        await release.promise;
      }
      return fallback(request);
    };
    client = open();
    const { prompt } = await client.submitPromptAndWait("initial");
    const { sessionId, promptId } = prompt;
    const { planHash } = await client.previewRewind({ sessionId, promptId });
    const next = await client.rewindSession({
      sessionId,
      promptId,
      planHash,
      files: "restore",
      text: "busy",
    });
    await blocked.promise;
    const undo = { sessionId, revision: 1 };
    try {
      expect(await client.checkUndoRewind(undo)).toEqual({ available: false });
      await expect(client.undoRewind(undo)).rejects.toMatchObject({
        code: "SESSION_RUNNING",
      });
      expect(readUndo(getDatabase(), sessionId)).toBeDefined();
      const queued = await client.submitPromptAccepted("next", {
        sessionId,
        clientRequestId: "window-b-next",
      });
      expect(queued.status).toBe("queued");
      expect(readUndo(getDatabase(), sessionId)).toBeUndefined();
      expect(
        (await client.getSessionView?.({ sessionId }))?.session
          .undoRewindRevision,
      ).toBeUndefined();
      release.resolve(undefined);
      expect(
        (await client.waitForPrompt(required(next.prompt).promptId)).prompt
          .status,
      ).toBe("succeeded");
      await client.waitForPrompt(queued.promptId);
      await expect(client.undoRewind(undo)).rejects.toMatchObject({
        code: "REWIND_UNDO_EXPIRED",
      });
    } finally {
      release.resolve(undefined);
    }
  });
  it("keeps a reminder when its saved assistant anchor projects no output", async () => {
    client = open();
    const { prompt } = await client.submitPromptAndWait("tracked");
    const { sessionId, promptId } = prompt;
    const path = await trackedWrite(prompt, "pending", null, "kept");
    await client.rewindSession({ sessionId, promptId });
    const { prompt: failed } = await client.submitPromptAndWait(
      "failed anchor",
      { sessionId },
    );
    const db = getDatabase();
    db.prepare(
      `UPDATE message SET data=json_set(data,'$.finish','error','$.error',json_object('name','UnknownError'))
      WHERE role='assistant' AND session_id=? AND json_extract(data,'$.runId')=?`,
    ).run(sessionId, required(failed.runId));
    // A different later turn is removed, leaving the failed anchor in visible history.
    const { prompt: later } = await client.submitPromptAndWait("later", {
      sessionId,
    });
    await client.rewindSession({ sessionId, promptId: later.promptId });
    const row = db
      .prepare<{
        body: string;
      }>("SELECT rewind_notice AS body FROM session WHERE id=?")
      .get(sessionId);
    expect(JSON.parse(required(row).body)).toMatchObject({
      retained: [path],
      revision: 2,
    });
  });

  it("previews accessible external paths as conflicts and never forces denied paths", async () => {
    client = open();
    const { prompt } = await client.submitPromptAndWait("external");
    const { sessionId, promptId } = prompt;
    const path = await trackedWrite(prompt, "../outside", "old", "agent");
    const input = { sessionId, promptId };
    const denied = await client.previewRewind(input);
    expect(denied.unavailable).toEqual([{ path, reason: "unreadable" }]);
    await client.setPermission({ sessionId, level: "full-access" });
    const allowed = await client.previewRewind(input);
    expect(allowed.conflicts).toEqual([{ path, reason: "outside-workspace" }]);
    await expect(
      client.rewindSession({
        ...input,
        files: "force",
        planHash: denied.planHash,
      }),
    ).rejects.toMatchObject({ code: "REWIND_FILES_CONFLICT" });
    await client.setPermission({ sessionId, level: "default" });
    const result = await client.rewindSession({
      ...input,
      files: "force",
      planHash: denied.planHash,
    });
    expect(result.files?.skipped).toEqual(denied.unavailable);
    expect(await readFile(path, "utf8")).toBe("agent");
  });
  it("restores and undoes a scratch-session write without replacing the idle sandbox", async () => {
    model = createSequentialFakeLLMClient(
      [
        [
          {
            finishReason: "tool_calls",
            toolCallDeltas: [
              {
                index: 0,
                id: "scratch-write",
                name: "write",
                argumentsDelta: JSON.stringify({
                  file_path: "note.txt",
                  content: "changed",
                }),
              },
            ],
          },
        ],
        [{ finishReason: "stop", textDelta: "done" }],
      ],
      requests,
    );
    client = createPersistentUiBackendClient({
      dbPath: join(directory, "agent.db"),
      workdir: await ensureDefaultDirectory(),
      llmClient: model,
      enableSnapshots: false,
    });
    const { id: sessionId } = await client.createSession();
    const file = join(
      await ensureSessionStorage(sessionId),
      SCRATCH_DIR,
      "note.txt",
    );
    await writeFile(file, "before");
    await client.setPermission({ sessionId, level: "full-access" });
    const { prompt } = await client.submitPromptAndWait(
      "update the scratch note",
      { sessionId },
    );
    expect(await readFile(file, "utf8")).toBe("changed");
    const destroy = vi.spyOn(SandboxManager.prototype, "destroyContext");
    try {
      const input = { sessionId, promptId: prompt.promptId };
      const preview = await client.previewRewind(input);
      expect(preview).toMatchObject({
        changedFileCount: 1,
        conflicts: [],
        unavailable: [],
      });
      expect(destroy).not.toHaveBeenCalled();
      const result = await client.rewindSession({
        ...input,
        files: "restore",
        planHash: preview.planHash,
      });
      expect(await readFile(file, "utf8")).toBe("before");
      const undo = { sessionId, revision: required(result.undoRewindRevision) };
      expect(await client.checkUndoRewind(undo)).toEqual({ available: true });
      expect(destroy).not.toHaveBeenCalled();
      await client.undoRewind(undo);
      expect(await readFile(file, "utf8")).toBe("changed");
    } finally {
      destroy.mockRestore();
    }
  });
  it("logs a failed writer release without masking the original conflict", async () => {
    const emit = vi.fn();
    client = createPersistentUiBackendClient({
      dbPath: join(directory, "agent.db"),
      workdir: join(directory, "workspace"),
      llmClient: model,
      enableSnapshots: false,
      logger: { emit },
    });
    const { prompt } = await client.submitPromptAndWait("rewind target");
    const { sessionId, promptId } = prompt;
    getDatabase()
      .exec(`CREATE TRIGGER reject_release BEFORE UPDATE OF rewind_writer_pid ON session
      WHEN NEW.rewind_writer_pid IS NULL BEGIN SELECT RAISE(ABORT,'release failed'); END`);
    await expect(
      client.rewindSession({
        sessionId,
        promptId,
        files: "restore",
        planHash: "0".repeat(64),
      }),
    ).rejects.toMatchObject({ code: "REWIND_FILES_CONFLICT" });
    expect(emit).toHaveBeenCalledWith(
      rewindWriterReleaseFailed,
      expect.objectContaining({ sessionId }),
    );
  });
  it("edits a queued prompt using its own session's slash skills while another session is selected", async () => {
    const skill = join(directory, "workspace", ".ohbaby", "skill", "review");
    await mkdir(skill, { recursive: true });
    await writeFile(
      join(skill, "SKILL.md"),
      "---\nname: review\ndescription: Project review\n---\nqueued-skill-body",
    );
    const release = createDeferred<undefined>();
    const started: string[] = [];
    model = createConcurrentBlockingLLMClient({
      onStarted: (request) => {
        started.push(lastPersistentRequestMessageText(request));
      },
      release: release.promise,
    });
    client = open();
    try {
      const first = await client.submitPromptAccepted("first");
      await vi.waitFor(() => {
        expect(started).toEqual(["first"]);
      });
      const second = await client.submitPromptAccepted("second", {
        sessionId: first.sessionId,
      });
      const other = await client.createSession();
      await commitSessionWorkspaceMove(
        planSessionWorkspaceMove(other.id, null),
      );
      await client.selectSession(other.id);
      // The unscoped legacy list now follows the detached selection.
      expect(
        (await client.listCommands({ surface: "tui" })).commands.map(
          ({ id }) => id,
        ),
      ).not.toContain("skill.review");
      const lease = await client.acquirePromptEditLease({
        promptId: second.promptId,
      });
      await client.editQueuedPrompt({
        promptId: second.promptId,
        editLeaseId: lease.editLeaseId,
        text: "/review queued",
      });
      release.resolve(undefined);
      expect((await client.waitForPrompt(second.promptId)).prompt.status).toBe(
        "succeeded",
      );
      expect(started.at(-1)).toContain("queued-skill-body");
    } finally {
      release.resolve(undefined);
    }
  });

  it("edits a prompt into a multiline skill, and refuses a missing original skill before cutting history", async () => {
    const dir = join(directory, "workspace", ".ohbaby", "skill", "review");
    await mkdir(dir, { recursive: true });
    await writeFile(
      join(dir, "SKILL.md"),
      "---\nname: review\ndescription: Review the patch\n---\nskill-body-needle",
    );
    client = open();
    if (!client.getSessionView) throw new Error("Missing session view");
    const { prompt: original } =
      await client.submitPromptAndWait("Original question");
    const sessionId = original.sessionId;
    // Another tab is active on this instance and has since left the project.
    const other = await client.createSession();
    await commitSessionWorkspaceMove(planSessionWorkspaceMove(other.id, null));
    await client.selectSession(other.id);
    const { prompt } = await client.rewindSession({
      sessionId,
      promptId: original.promptId,
      text: "/ReViEw\n  second line\nthird line",
    });
    if (!prompt) throw new Error("Missing replacement receipt");
    await client.waitForPrompt(prompt.promptId);
    const displayText = "/review\n  second line\nthird line";
    const view = await client.getSessionView({ sessionId });
    expect(
      view.session.messages.find(
        (message) => message.id === prompt.userMessageId,
      )?.parts,
    ).toMatchObject([
      {
        type: "text",
        text: displayText,
        metadata: { skillMarker: { name: "review" } },
      },
    ]);
    expect(
      requests
        .flatMap((request) => request.messages)
        .some(
          (message) =>
            typeof message.content === "string" &&
            message.content.includes("skill-body-needle") &&
            message.content.endsWith("</skill>\n\n  second line\nthird line"),
        ),
    ).toBe(true);
    await rm(dir, { recursive: true });
    await expect(
      client.rewindSession({
        sessionId,
        promptId: prompt.promptId,
        text: "/REVIEW change",
      }),
    ).rejects.toMatchObject({
      code: "REWIND_SKILL_UNAVAILABLE",
      message: 'Skill "review" is not available',
    });
    expect(
      (await client.getSessionView({ sessionId })).session.messages,
    ).toEqual(view.session.messages);
    const restored = await client.rewindSession({
      sessionId,
      promptId: prompt.promptId,
    });
    expect(restored.restoredText).toBe(displayText);
  });

  it.each(["initial", "steered"] as const)(
    "reads an external %s slash skill in the same run, after reopen, and in a fork",
    async (entry) => {
      const dir = join(directory, "home", "skill", "review");
      const reference = join(dir, "references", "guide.txt");
      await mkdir(join(dir, "references"), { recursive: true });
      await writeFile(reference, "verified external reference");
      await writeFile(
        join(dir, "SKILL.md"),
        "---\nname: review\ndescription: Review a patch\n---\nRead references/guide.txt",
      );
      const readEvent = (id: string): InterfaceProviderStreamEvent => ({
        finishReason: "tool_calls",
        toolCallDeltas: [
          {
            index: 0,
            id,
            name: "read",
            argumentsDelta: JSON.stringify({ file_path: reference }),
          },
        ],
      });
      const reply: InterfaceProviderStreamEvent = {
        finishReason: "stop",
        textDelta: "Read it",
      };
      model = createSequentialFakeLLMClient(
        [
          ...(entry === "steered" ? [[reply]] : []),
          [readEvent("read_first")],
          [reply],
          [readEvent("read_reopened")],
          [reply],
          [readEvent("read_fork")],
          [reply],
        ],
        requests,
      );
      const entered = createDeferred<undefined>();
      const release = createDeferred<undefined>();
      const stream = model.provider.streamResponse.bind(model.provider);
      if (entry === "steered") {
        model.provider.streamResponse = async (request) => {
          if (!isSessionTitleGenerationRequest(request) && !requests.length) {
            entered.resolve(undefined);
            await release.promise;
          }
          return stream(request);
        };
      }
      client = open();
      const active =
        entry === "steered"
          ? await client.submitPromptAccepted("Start the task")
          : undefined;
      if (active) await entered.promise;
      const { promptReceipt } = await client.executeCommand({
        commandId: "skill.review",
        path: ["review"],
        argv: [],
        raw: "/review",
        rawArgs: "",
        surface: "tui",
        clientInvocationId: "review",
        sessionId: active?.sessionId,
      });
      if (!promptReceipt) throw new Error("Missing skill receipt");
      if (active) {
        try {
          const run = (await client.getSnapshot()).prompts?.find(
            (prompt) => prompt.promptId === active.promptId,
          )?.runId;
          if (!run) throw new Error("Missing active run");
          expect(
            await client.steerQueuedPrompt({
              promptId: promptReceipt.promptId,
              expectedRunId: run,
              clientRequestId: "steer-review",
            }),
          ).toMatchObject({ status: "steered" });
          expect(await client.getActivityReasons()).toContain(
            `Pending Steer ${promptReceipt.promptId}`,
          );
        } finally {
          release.resolve(undefined);
        }
      }
      const first = await client.waitForPrompt(
        active?.promptId ?? promptReceipt.promptId,
      );
      expect(first.prompt.status).toBe("succeeded");
      expect(await client.getActivityReasons()).not.toContain(
        `Pending Steer ${promptReceipt.promptId}`,
      );
      await client.dispose();
      closeDatabase();
      client = open();
      const { sessionId } = promptReceipt;
      const reopened = await client.submitPromptAndWait("Read again", {
        sessionId,
      });
      expect(reopened.prompt.status).toBe("succeeded");
      const fork = await client.forkSession({ sessionId });
      expect(
        (
          await client.submitPromptAndWait("Read in fork", {
            sessionId: fork.sessionId,
          })
        ).prompt.status,
      ).toBe("succeeded");
      for (const callId of ["read_first", "read_reopened", "read_fork"]) {
        const tool = requests
          .flatMap((request) => request.messages)
          .find(
            (message) => message.role === "tool" && message.callId === callId,
          );
        expect(JSON.stringify(tool)).toContain("verified external reference");
      }
    },
  );

  it("keeps skill trust in the context that loaded it", async () => {
    const dir = join(directory, "home", "skill", "review");
    const reference = join(dir, "guide.txt");
    await mkdir(dir, { recursive: true });
    await writeFile(reference, "private reference");
    await writeFile(
      join(dir, "SKILL.md"),
      "---\nname: review\ndescription: Review a patch\n---\nRead guide.txt",
    );
    const reply: InterfaceProviderStreamEvent = {
      finishReason: "stop",
      textDelta: "Done",
    };
    model = createSequentialFakeLLMClient(
      [
        [reply],
        [
          {
            finishReason: "tool_calls",
            toolCallDeltas: [
              {
                index: 0,
                id: "foreign_read",
                name: "read",
                argumentsDelta: JSON.stringify({ file_path: reference }),
              },
            ],
          },
        ],
        [reply],
      ],
      requests,
    );
    client = open();
    const { sessionId } = (await client.submitPromptAndWait("Start")).prompt;
    const db = getDatabase();
    const at = Date.now();
    insertMessageRow(db, {
      id: "other-context-message",
      role: "user",
      agent: "default",
      sessionId,
      contextScopeId: "child",
      time: { created: at },
    });
    insertPartRow(
      db,
      {
        id: "other-context-part",
        messageId: "other-context-message",
        sessionId,
        contextScopeId: "child",
        orderIndex: 0,
        type: "text",
        text: "skill body",
        synthetic: true,
        metadata: {
          kind: "skill-body:v1",
          skillUsage: { name: "review", source: "slash" },
        },
      },
      at,
    );
    const ask = waitForPersistentEvent(
      client,
      (e): e is Extract<UiEvent, { type: "permission.requested" }> =>
        e.type === "permission.requested",
    );
    const run = client.submitPromptAndWait("Read the reference", { sessionId });
    const { request } = await ask;
    await client.respondPermission(request.id, { choiceId: "reject" });
    await run;
    expect(JSON.stringify(requests)).not.toContain("private reference");
  });

  it("rewinds a suffix across saved history, open views, exports, model input and restart", async () => {
    client = open();
    if (!client.getSessionView || !client.getSessionHistory)
      throw new Error("Expected persistent session recovery support");
    const first = (await client.submitPromptAndWait("keep the first turn"))
      .prompt;
    const sessionId = first.sessionId;
    const input = { sessionId };
    const second = (
      await client.submitPromptAndWait("second-rewind-needle", input)
    ).prompt;
    const third = (
      await client.submitPromptAndWait(
        "third-rewind-needle " + "discard ".repeat(600),
        input,
      )
    ).prompt;
    const before = await client.getSessionView(input);
    const cutoff = before.session.messages.findIndex(
      (message) => message.id === second.userMessageId,
    );
    expect(cutoff).toBeGreaterThan(0);
    const removed = before.session.messages
      .slice(cutoff)
      .map((message) => message.id);
    const previousUsage = await client.getContextWindowUsage(input);
    expect(
      searchGlobalSessions({ query: "second-rewind-needle" }).hits.some(
        (hit) => hit.session.id === sessionId,
      ),
    ).toBe(true);
    const db = getDatabase();
    const messageRows = db.prepare<{ id: string; rewound_at: string | null }>(
      "SELECT id,rewound_at FROM message WHERE session_id=? ORDER BY created_at,rowid",
    );
    const originalRows = messageRows.all(sessionId);
    const firstRemoved = originalRows.findIndex(
      (row) => row.id === second.userMessageId,
    );
    expect(firstRemoved).toBeGreaterThan(0);
    const changes: UiEvent[] = [];
    client.subscribeEvents((event) => changes.push(event));
    const result = await client.rewindSession({
      sessionId,
      promptId: second.promptId,
    });
    expect(result).toEqual({ sessionId, restoredText: second.text });

    const snapshot = await client.getSnapshot();
    expect(
      snapshot.runs.some(
        (run) => run.id === second.runId || run.id === third.runId,
      ),
    ).toBe(false);
    const warm = await client.getSessionView(input);
    expect(warm.prompts.map((p) => p.promptId)).toEqual([first.promptId]);
    expect(warm.runs.map((r) => r.id)).toEqual([first.runId]);
    const retained = warm.session.messages.map((m) => m.id);
    expect(retained).toContain(first.userMessageId);
    expect(removed).toContain(second.userMessageId);
    expect(removed).toContain(third.userMessageId);
    const deltas = changes.filter((e) => e.type === "session.changed");
    const removedIds = deltas.flatMap((e) => e.removedMessageIds ?? []);
    for (const id of removed) expect(removedIds).toContain(id);
    const stamps = deltas
      .flatMap((e) => e.prompts ?? [])
      .filter((p) => p.rewoundAt);
    for (const target of [second, third]) {
      expect(
        stamps.some(
          (p) => p.promptId === target.promptId && p.updatedAt === p.rewoundAt,
        ),
      ).toBe(true);
    }
    const marks = getDatabase()
      .prepare<{
        rewound_at: string;
      }>(
        "SELECT DISTINCT rewound_at FROM message WHERE session_id=? AND rewound_at IS NOT NULL UNION SELECT DISTINCT rewound_at FROM prompt_submission WHERE session_id=? AND rewound_at IS NOT NULL",
      )
      .all(sessionId, sessionId);
    expect(marks).toEqual([{ rewound_at: stamps[0].rewoundAt }]);
    expect(messageRows.all(sessionId)).toEqual(
      originalRows.map((row, index) => ({
        id: row.id,
        rewound_at: index < firstRemoved ? null : stamps[0].rewoundAt,
      })),
    );
    const lastPage = await client.getSessionHistory({ sessionId, limit: 1 });
    expect(lastPage.hasMore).toBe(true);
    const earlier = await client.getSessionHistory({
      sessionId,
      before: lastPage.before,
    });
    expect(
      [...earlier.messages, ...lastPage.messages].map((m) => m.id),
    ).toEqual(retained);
    for (const format of ["html", "jsonl"] as const) {
      const exported = await client.exportSession({ sessionId, format });
      const contents =
        format === "html"
          ? Buffer.from(
              /<script[^>]*id="session-data"[^>]*>([^<]*)<\/script>/.exec(
                exported.content,
              )?.[1] ?? "",
              "base64",
            ).toString("utf8")
          : exported.content;
      expect(contents).toContain(first.text);
      expect(contents).not.toContain("rewind-needle");
    }
    expect(
      searchGlobalSessions({ query: "second-rewind-needle" }).hits,
    ).toEqual([]);
    const usage = await client.getContextWindowUsage(input);
    if (!usage || !previousUsage)
      throw new Error("Expected context usage on both sides of rewind");
    expect(usage.currentTokens).toBeLessThan(previousUsage.currentTokens);
    await client.dispose();
    client = open();
    if (!client.getSessionView || !client.getSessionHistory)
      throw new Error("Expected persistent session recovery support");
    await client.initializeSession(sessionId);
    const cold = await client.getSessionView(input);
    expect(cold.session.messages.map((m) => m.id)).toEqual(retained);
    expect(cold.runs.map((r) => r.id)).toEqual([first.runId]);
    const follow = (
      await client.submitPromptAndWait("next visible turn", input)
    ).prompt;
    const sent = JSON.stringify(requests.at(-1)?.messages);
    expect(sent).toContain(first.text);
    expect(sent).toContain(follow.text);
    expect(sent).not.toContain("rewind-needle");
    await client.rewindSession({ sessionId, promptId: follow.promptId });
    expect(
      (await client.getSessionView(input)).session.messages.map((m) => m.id),
    ).toEqual(retained);
    const stats = db.prepare("SELECT message_count FROM session WHERE id=?");
    expect(stats.get(sessionId)).toEqual({ message_count: firstRemoved });
    await client.rewindSession({ sessionId, promptId: first.promptId });
    expect(stats.get(sessionId)).toEqual({ message_count: 0 });
    const empty = (await client.getSessionView(input)).session;
    expect(empty.messages).toEqual([]);
    expect(empty.title).toBe(before.session.title);
    const neverReuse = await client.createSession({
      reuseSessionId: sessionId,
    });
    expect(neverReuse.id).not.toBe(sessionId);
    await client.submitPromptAndWait("a different title would be wrong", input);
    expect((await client.getSessionView(input)).session.title).toBe(
      before.session.title,
    );
  });

  it.each(["resubmitted", "earlier"] as const)(
    "rewinds the %s turn by message order after a retained retry and a queued steer",
    async (cut) => {
      const release = createDeferred<undefined>();
      const started = createDeferred<undefined>();
      model = createBlockingLLMClient({
        started,
        release: release.promise,
        text: "reply",
      });
      client = open();
      const { id: sessionId } = await client.createSession();
      const scope = join(directory, "workspace");
      const fixedTime = Date.now() + 60000;
      const store = new DatabasePromptSubmissionStore({
        now: (): number => fixedTime,
      });
      const admit = (
        id: string,
        scopeKey = scope,
      ): ReturnType<typeof store.accept> =>
        store.accept({
          sessionId,
          scopeKey,
          promptId: id,
          userMessageId: id + "-message",
          clientRequestId: id,
          text: id,
          maxQueuedPrompts: 20,
        });
      await admit("A");
      await store.retainOwnedQueued(scope);
      // A and the future steer exist before B, but they materialize on opposite sides of the cut.
      await admit("steer");
      const b = await client.submitPromptAccepted("B", { sessionId });
      try {
        await started.promise;
        const runId = (await store.get(b.promptId))?.runId;
        if (!runId) throw new Error("Expected B to be running");
        expect(
          await client.steerQueuedPrompt({
            promptId: "steer",
            expectedRunId: runId,
            clientRequestId: "steer-into-B",
          }),
        ).toMatchObject({ status: "steered" });
      } finally {
        release.resolve(undefined);
      }
      await client.waitForPrompt(b.promptId);
      await admit("between", "/old-workspace");
      await store.cancelQueued("between");
      const lease = await client.acquirePromptEditLease({ promptId: "A" });
      await client.resubmitRetainedPrompt({
        promptId: "A",
        operationId: "retry-A",
        editLeaseId: lease.editLeaseId,
        text: "A again",
      });
      const { prompt: a } = await client.waitForPrompt("A");
      await admit("after", "/other-workspace");
      await store.cancelQueued("after");
      // Already cancelled prompts have no message. All three admissions tie on time, across scopes.
      expect((await store.get("between"))?.acceptedAt).toBe(
        (await store.get("A"))?.acceptedAt,
      );
      expect((await store.get("after"))?.acceptedAt).toBe(
        (await store.get("A"))?.acceptedAt,
      );
      const stop = vi.spyOn(SessionSubagentHost.prototype, "stopRewoundRoot");
      try {
        await client.rewindSession({
          sessionId,
          promptId: cut === "resubmitted" ? a.promptId : b.promptId,
        });
        const retained = cut === "resubmitted";
        for (const id of [b.promptId, "steer", "between"])
          expect(Boolean((await store.get(id))?.rewoundAt)).toBe(!retained);
        for (const id of ["A", "after"])
          expect((await store.get(id))?.rewoundAt).toBeTruthy();
        const messages = (
          await client.getSessionView?.({ sessionId })
        )?.session.messages.map((m) => m.id);
        expect(messages?.includes(b.userMessageId)).toBe(retained);
        expect(messages?.includes("steer-message")).toBe(retained);
        expect(messages).not.toContain(a.userMessageId);
        const bRun = (await store.get(b.promptId))?.runId;
        expect(stop.mock.calls.map(([runId]) => runId)).toEqual(
          expect.arrayContaining([a.runId]),
        );
        expect(stop.mock.calls.some(([runId]) => runId === bRun)).toBe(
          !retained,
        );
      } finally {
        stop.mockRestore();
      }
    },
  );

  it("checks a running target before stopping and cancels its owner's queued drafts before admitting a replacement", async () => {
    const release = createDeferred<undefined>();
    const startedTexts: string[] = [];
    model = createAbortableBlockingLLMClient({
      release: release.promise,
      startedTexts,
      partialText: "streaming",
    });
    client = open();
    if (!client.getSessionView || !client.getSessionHistory)
      throw new Error("Expected persistent session recovery support");
    try {
      const running = await client.submitPromptAccepted("running question", {
        modelEntryId: "injected",
      });
      const { sessionId, promptId } = running;
      await vi.waitFor(() => {
        expect(startedTexts).toContain("running question");
      });
      const db = getDatabase();
      // Simulate a submission written before the model-owned switch.
      db.prepare(
        "UPDATE prompt_submission SET reasoning_data=? WHERE prompt_id=?",
      ).run(JSON.stringify({ enabled: false }), promptId);
      const run = db
        .prepare<{
          run_id: string;
        }>("SELECT run_id FROM run_ledger WHERE session_id=?")
        .get(sessionId);
      if (!run) throw new Error("Expected a running turn");
      const steer = await client.submitPromptAccepted("inline steer", {
        sessionId,
      });
      const steered = await client.steerQueuedPrompt({
        promptId: steer.promptId,
        expectedRunId: run.run_id,
        clientRequestId: "apply-steer",
      });
      expect(steered.status).toBe("steered");
      await expect(
        client.cancelQueuedPrompt({ promptId: steer.promptId }),
      ).rejects.toMatchObject({ code: "PROMPT_NOT_QUEUED" });
      await expect(
        client.rewindSession({ sessionId, promptId: steer.promptId }),
      ).rejects.toMatchObject({ code: "REWIND_TARGET_INVALID" });
      const draft = await client.submitPromptAccepted("first queued", {
        sessionId,
      });
      const other = await client.submitPromptAccepted("second queued", {
        sessionId,
      });
      await expect(
        client.rewindSession({ sessionId, promptId: draft.promptId }),
      ).rejects.toMatchObject({ code: "REWIND_TARGET_INVALID" });
      // An unavailable historical model must not block editing this running turn.
      db.prepare(
        "UPDATE prompt_submission SET model_entry_id=? WHERE prompt_id=?",
      ).run("deleted-model", promptId);
      const setStatus = db.prepare(
        "UPDATE prompt_submission SET status=? WHERE prompt_id=?",
      );
      setStatus.run("retained", other.promptId);
      await expect(
        client.rewindSession({ sessionId, promptId }),
      ).rejects.toMatchObject({ code: "SESSION_RUNNING" });
      setStatus.run("queued", other.promptId);
      await client.acquirePromptEditLeaseForOwner(
        { promptId: draft.promptId },
        "editor",
      );
      await expect(
        client.rewindSessionForOwner({ sessionId, promptId }, "other"),
      ).rejects.toMatchObject({ code: "SESSION_RUNNING" });
      const stillRunning = await client.getSessionView({ sessionId });
      expect(
        stillRunning.prompts.find((p) => p.promptId === promptId)?.status,
      ).toBe("running");
      const response = await client.rewindSessionForOwner(
        { sessionId, promptId, text: "replacement" },
        "editor",
      );
      expect(response.restoredText).toBe("running question");
      if (!response.prompt) throw new Error("Expected replacement receipt");
      release.resolve(undefined);
      expect(
        (await client.waitForPrompt(response.prompt.promptId)).prompt.status,
      ).toBe("succeeded");
      expect(startedTexts).toEqual(["running question", "replacement"]);
      const states = getDatabase()
        .prepare<{
          prompt_id: string;
          status: string;
          rewound_at: string | null;
        }>(
          "SELECT prompt_id,status,rewound_at FROM prompt_submission WHERE session_id=? ORDER BY admission_order",
        )
        .all(sessionId);
      expect(
        states.map((p) => [p.prompt_id, p.status, Boolean(p.rewound_at)]),
      ).toEqual([
        [promptId, "interrupted", true],
        [steer.promptId, "steered", true],
        [draft.promptId, "cancelled", true],
        [other.promptId, "cancelled", true],
        [response.prompt.promptId, "succeeded", false],
      ]);
      const settings = db.prepare(
        "SELECT model_entry_id,reasoning_data FROM prompt_submission WHERE prompt_id=?",
      );
      expect(settings.get(response.prompt.promptId)).toEqual({
        model_entry_id: "injected",
        reasoning_data: null,
      });
    } finally {
      release.resolve(undefined);
    }
  });

  it.each([
    { mode: "explicit with replacement", replacement: "edited" },
    { mode: "implicit without replacement", replacement: undefined },
  ])(
    "preserves a new window's question behind a rewind ($mode)",
    async ({ replacement }) => {
      const finalizing = createDeferred<undefined>();
      const releaseModel = createDeferred<undefined>();
      const settle = createDeferred<undefined>();
      const startedTexts: string[] = [];
      model = createAbortableBlockingLLMClient({
        release: releaseModel.promise,
        startedTexts,
      });
      client = open({
        async execute(point, { status }) {
          if (point === "post-run" && status === "cancelled") {
            releaseModel.resolve(undefined);
            finalizing.resolve(undefined);
            await settle.promise;
          }
        },
      });
      const independent = open();
      try {
        const target = await client.submitPromptAccepted("original");
        const { sessionId } = target;
        await vi.waitFor(() => {
          expect(startedTexts).toEqual(["original"]);
        });
        const old = await client.submitPromptAccepted("queued before rewind", {
          sessionId,
        });
        const input = {
          sessionId,
          promptId: target.promptId,
          text: replacement,
        };
        await expect(independent.rewindSession(input)).rejects.toMatchObject({
          code: "SESSION_RUNNING",
        });

        const rewind = client.rewindSessionForOwner(input, "window-a");
        // Same-tick explicit requests must observe invocation order, even before preflight finishes.
        const immediate = replacement
          ? client.submitPromptAccepted("sent during rewind", { sessionId })
          : undefined;
        await finalizing.promise;
        await expect(
          independent.compactSession({ sessionId, force: true }),
        ).rejects.toMatchObject({ code: "SESSION_RUNNING" });
        const incoming =
          immediate ?? client.submitPromptAccepted("sent during rewind");
        const followUp = client.submitPromptAccepted("second late question", {
          sessionId,
        });
        // Waiting on this rewind must also leave workspace-wide session creation available.
        const otherSession = await withTimeout(
          client.createSession(),
          3_000,
          "waiting on rewind blocked the creation of an unrelated session",
        );
        await client.submitPromptAndWait("unrelated", {
          sessionId: otherSession.id,
        });
        expect(startedTexts).toEqual(["original", "unrelated"]);
        settle.resolve(undefined);
        const [result, late, last] = await Promise.all([
          rewind,
          incoming,
          followUp,
        ]);
        expect(result.restoredText).toBe("original");
        expect(late.sessionId).toBe(sessionId);
        expect((await client.waitForPrompt(last.promptId)).prompt.status).toBe(
          "succeeded",
        );
        expect(startedTexts).toEqual([
          "original",
          "unrelated",
          ...(replacement ? [replacement] : []),
          "sent during rewind",
          "second late question",
        ]);
        const rows = getDatabase()
          .prepare(
            "SELECT prompt_id,status,rewound_at IS NOT NULL AS hidden FROM prompt_submission WHERE session_id=? ORDER BY admission_order",
          )
          .all(sessionId);
        expect(rows).toEqual([
          { prompt_id: target.promptId, status: "interrupted", hidden: 1 },
          { prompt_id: old.promptId, status: "cancelled", hidden: 1 },
          ...(replacement
            ? [
                {
                  prompt_id: result.prompt?.promptId,
                  status: "succeeded",
                  hidden: 0,
                },
              ]
            : []),
          { prompt_id: late.promptId, status: "succeeded", hidden: 0 },
          { prompt_id: last.promptId, status: "succeeded", hidden: 0 },
        ]);
      } finally {
        releaseModel.resolve(undefined);
        settle.resolve(undefined);
        await independent.dispose();
      }
    },
  );

  it("lets a rewind win over another backend's unfinished summary and rejects cuts before a committed one", async () => {
    const entered = createDeferred<undefined>();
    const finish = createDeferred<undefined>();
    const fallback = model.provider.streamResponse.bind(model.provider);
    vi.spyOn(model.provider, "streamResponse").mockImplementation(
      async (request) => {
        if (request.purpose !== "context-summary") return fallback(request);
        entered.resolve(undefined);
        await finish.promise;
        return createProviderStream([
          { textDelta: "The lantern is blue.", finishReason: "stop" },
        ]);
      },
    );
    client = open();
    const peer = open();
    try {
      const { prompt } = await client.submitPromptAndWait(
        "Keep the blue lantern. ".repeat(6000),
      );
      const { sessionId } = prompt;
      const second = await client.submitPromptAndWait(
        "Continue with the lantern.",
        { sessionId },
      );
      const db = getDatabase();
      const compact = peer.compactSession({ sessionId, force: true });
      try {
        await withTimeout(
          entered.promise,
          3000,
          "summary request did not enter",
        );
        // No cross-process marker: the rewind commits first.
        await client.rewindSession({
          sessionId,
          promptId: second.prompt.promptId,
        });
      } finally {
        finish.resolve(undefined);
      }
      // The summary saw text that is now rewound, so its transaction rejects it.
      expect((await compact).status).toBe("failed");
      expect(
        db
          .prepare(
            "SELECT count(*) AS n FROM part WHERE session_id=? AND data LIKE '%The lantern is blue.%'",
          )
          .get(sessionId),
      ).toEqual({ n: 0 });
      // A summary that does commit moves the cut: older targets are refused.
      expect(
        (await client.compactSession({ sessionId, force: true })).status,
      ).toBe("compacted");
      await expect(
        client.rewindSession({ sessionId, promptId: prompt.promptId }),
      ).rejects.toMatchObject({ code: "REWIND_BEFORE_COMPACTION" });
    } finally {
      finish.resolve(undefined);
      await peer.dispose();
    }
  });

  it("returns the rewind result even when refreshing this view fails afterwards", async () => {
    client = open();
    const first = await client.submitPromptAndWait("first question");
    const { sessionId } = first.prompt;
    const second = await client.submitPromptAndWait("second question", {
      sessionId,
    });
    // Called below with the spied instance as `this`.
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const rebuild = SessionViewOwner.prototype.rebuild;
    let failed = false;
    const spy = vi
      .spyOn(SessionViewOwner.prototype, "rebuild")
      .mockImplementation(function (this: SessionViewOwner, id: string) {
        const rewound = getDatabase()
          .prepare(
            "SELECT 1 FROM message WHERE session_id=? AND rewound_at IS NOT NULL LIMIT 1",
          )
          .get(id);
        if (rewound && !failed) {
          failed = true;
          return Promise.reject(new Error("view refresh failed"));
        }
        return rebuild.call(this, id);
      });
    try {
      const result = await client.rewindSession({
        sessionId,
        promptId: second.prompt.promptId,
        text: "edited second question",
      });
      expect(failed).toBe(true);
      expect(result).toMatchObject({
        sessionId,
        restoredText: "second question",
        prompt: { sessionId },
      });
      expect(result.sendError).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
    // The next read rebuilds the view from the durable cut.
    const messages = (await client.getSessionView?.({ sessionId }))?.session
      .messages;
    expect(messages?.map((m) => m.id)).not.toContain(
      second.prompt.userMessageId,
    );
  });

  it("reports SESSION_RUNNING and marks nothing when rewound background work cannot be stopped", async () => {
    client = open();
    const first = await client.submitPromptAndWait("first question");
    const { sessionId } = first.prompt;
    const second = await client.submitPromptAndWait("second question", {
      sessionId,
    });
    const stop = vi
      .spyOn(SessionSubagentHost.prototype, "stopRewoundRoot")
      .mockRejectedValueOnce(new Error("Subagent cleanup is unconfirmed"));
    try {
      await expect(
        client.rewindSession({ sessionId, promptId: second.prompt.promptId }),
      ).rejects.toMatchObject({ code: "SESSION_RUNNING" });
    } finally {
      stop.mockRestore();
    }
    const db = getDatabase();
    for (const table of ["message", "prompt_submission", "subagent_execution"])
      expect(
        db
          .prepare(
            `SELECT count(*) AS n FROM ${table} WHERE rewound_at IS NOT NULL`,
          )
          .get(),
      ).toEqual({ n: 0 });
    // Once stopping succeeds the same rewind goes through.
    await client.rewindSession({ sessionId, promptId: second.prompt.promptId });
  });

  it("renames a session without moving it and keeps the title across later turns", async () => {
    client = open();
    if (!client.getSessionView)
      throw new Error("Expected persistent session recovery support");
    const { sessionId } = (await client.submitPromptAndWait("rename me later"))
      .prompt;
    const db = getDatabase();
    const updatedAt = (): unknown =>
      db.prepare("SELECT updated_at FROM session WHERE id=?").get(sessionId);
    const before = updatedAt();

    await client.renameSession({ sessionId, title: "Release checklist" });

    expect(updatedAt()).toEqual(before);
    expect((await client.getSessionView({ sessionId })).session.title).toBe(
      "Release checklist",
    );
    expect(
      searchGlobalSessions({ query: "Release checklist" }).hits.map(
        (hit) => hit.session.id,
      ),
    ).toContain(sessionId);

    await client.submitPromptAndWait("another turn", { sessionId });

    expect((await client.getSessionView({ sessionId })).session.title).toBe(
      "Release checklist",
    );
    expect(
      db.prepare("SELECT title FROM session WHERE id=?").get(sessionId),
    ).toEqual({ title: "Release checklist" });

    await client.archiveSession({ sessionId });
    await expect(
      client.renameSession({ sessionId, title: "Too late" }),
    ).rejects.toMatchObject({ code: "SESSION_ARCHIVED" });
    expect(
      db.prepare("SELECT title FROM session WHERE id=?").get(sessionId),
    ).toEqual({ title: "Release checklist" });
  });

  it("lists a finished turn as unread until a client reports it as seen", async () => {
    client = open();
    const getSessionView = client.getSessionView?.bind(client);
    if (!getSessionView)
      throw new Error("Expected persistent session recovery support");
    const { sessionId } = (await client.submitPromptAndWait("first")).prompt;
    const unread = (): boolean =>
      listGlobalSessions().sessions.some(
        (session) => session.id === sessionId && session.unread,
      );
    const markSeen = async (): Promise<void> => {
      const view = await getSessionView({ sessionId });
      const endedAt = latestTurnEnd(view.runs, sessionId);
      if (endedAt === undefined) throw new Error("Expected an ended turn");
      // Prompts alone must reach as far: a run without messages is not listed.
      expect(latestTurnEnd(view.prompts, sessionId)).toBeGreaterThanOrEqual(
        endedAt,
      );
      await client.markSessionSeen({
        sessionId,
        endedAt: new Date(endedAt).toISOString(),
      });
    };
    expect(unread()).toBe(true);
    await markSeen();
    expect(unread()).toBe(false);
    await client.submitPromptAndWait("second", { sessionId });
    expect(unread()).toBe(true);
    await markSeen();
    expect(unread()).toBe(false);
  });

  it("rejects inaccessible sessions, foreign prompts and cuts before compaction without marking any history", async () => {
    client = open();
    const { prompt } = await client.submitPromptAndWait("an old user question");
    const { sessionId, promptId } = prompt;
    const other = await client.createSession();
    const archived = await client.createSession();
    await client.archiveSession({ sessionId: archived.id });
    const side = await client.openSideChat({ mainSessionId: sessionId });
    const child = await client.createSession();
    const db = getDatabase();
    db.prepare("UPDATE session SET parent_id=? WHERE id=?").run(
      sessionId,
      child.id,
    );
    for (const [id, code] of [
      ["missing", "SESSION_NOT_FOUND"],
      [child.id, "SESSION_NOT_ROOT"],
      [archived.id, "SESSION_ARCHIVED"],
      [side.sideChatId, "SIDE_CHAT_UNSUPPORTED"],
      [other.id, "REWIND_TARGET_INVALID"],
    ]) {
      await expect(
        client.rewindSession({ sessionId: id, promptId }),
      ).rejects.toMatchObject({ code });
    }
    db.prepare("UPDATE session SET status='archived' WHERE id=?").run(
      side.sideChatId,
    );
    await expect(
      client.rewindSession({ sessionId: side.sideChatId, promptId }),
    ).rejects.toMatchObject({ code: "SESSION_ARCHIVED" });
    const at = Date.now() + 1;
    insertMessageRow(db, {
      id: "rewind-summary",
      sessionId,
      role: "assistant",
      agent: "context",
      time: { created: at },
    });
    insertPartRow(
      db,
      {
        id: "rewind-summary-part",
        messageId: "rewind-summary",
        sessionId,
        type: "text",
        text: "compacted history",
        orderIndex: 0,
        metadata: { kind: "context-summary" },
      },
      at,
    );
    await expect(
      client.rewindSession({ sessionId, promptId }),
    ).rejects.toMatchObject({ code: "REWIND_BEFORE_COMPACTION" });
    expect(
      db.prepare("SELECT 1 FROM message WHERE rewound_at IS NOT NULL").all(),
    ).toEqual([]);
    expect(
      db
        .prepare("SELECT 1 FROM prompt_submission WHERE rewound_at IS NOT NULL")
        .all(),
    ).toEqual([]);
  });

  function startRewindTestGoal(
    sessionId: string,
  ): ReturnType<PersistentUiBackendClient["executeCommand"]> {
    return client.executeCommand({
      sessionId,
      commandId: "goal",
      path: ["goal"],
      argv: ["inspect files"],
      raw: "/goal inspect files",
      rawArgs: "inspect files",
      surface: "tui",
      clientInvocationId: "goal",
    });
  }

  function backgroundChildCall(): InterfaceProviderStreamEvent {
    return createProviderSubagentControlEvent({
      callId: "spawn",
      action: "spawn",
      arguments: { prompt: "inspect files", role: "explore" },
    });
  }

  it("pauses an idle goal and keeps its retained result pending after rewind until a user request", async () => {
    const releaseChild = createDeferred<undefined>();
    const inCleanup = createDeferred<undefined>();
    const releaseCleanup = createDeferred<undefined>();
    const fallback = model.provider.streamResponse.bind(model.provider);
    let spawn = true;
    vi.spyOn(model.provider, "streamResponse").mockImplementation(
      async (request) => {
        if (isSessionTitleGenerationRequest(request)) return fallback(request);
        if (isPersistentExploreSubagentRequest(request)) {
          await releaseChild.promise;
          return createProviderStream([
            { textDelta: "child result", finishReason: "stop" },
          ]);
        }
        if (spawn) {
          spawn = false;
          return createProviderStream([backgroundChildCall()]);
        }
        return fallback(request);
      },
    );
    client = open();
    const { id: sessionId } = await client.createSession();
    const ledger = createDatabaseRunLedger();
    const mainRuns = (): ReturnType<typeof ledger.listBySession> =>
      ledger.listBySession(sessionId, { mainOnly: true });
    const child = (): Record<string, unknown> | undefined =>
      getDatabase()
        .prepare(
          "SELECT status,rewound_at FROM subagent_execution WHERE root_session_id=?",
        )
        .get(sessionId);
    let observer: PersistentUiBackendClient | undefined;
    try {
      await startRewindTestGoal(sessionId);
      await vi.waitFor(async () => {
        expect(await mainRuns()).toMatchObject([
          { triggerSource: "goal", status: "succeeded" },
        ]);
      });
      const { prompt } = await client.submitPromptAndWait("later user turn", {
        sessionId,
      });
      expect(
        (await client.getSessionView?.({ sessionId }))?.goal,
      ).toMatchObject({ status: "ready", value: { status: "active" } });
      observer = open();
      await observer.initializeSession(sessionId);
      expect(
        (await observer.getSessionView?.({ sessionId }))?.goal,
      ).toMatchObject({
        value: { status: "active" },
      });
      await expect(
        observer.rewindSession({ sessionId, promptId: prompt.promptId }),
      ).rejects.toMatchObject({ code: "SESSION_RUNNING" });
      const barrier = vi.spyOn(
        SessionSubagentHost.prototype,
        "stopRewoundRoot",
      );
      barrier.mockImplementationOnce(async function (
        this: SessionSubagentHost,
        runId,
      ) {
        inCleanup.resolve(undefined);
        await releaseCleanup.promise;
        barrier.mockRestore();
        return this.stopRewoundRoot(runId);
      });
      try {
        const rewind = client.rewindSession({
          sessionId,
          promptId: prompt.promptId,
        });
        await inCleanup.promise;
        expect(child()).toMatchObject({ status: "running", rewound_at: null });
        releaseChild.resolve(undefined);
        await vi.waitFor(() => {
          expect(child()).toMatchObject({
            status: "completed",
            rewound_at: null,
          });
        });
        expect((await mainRuns()).map((run) => run.triggerSource)).toEqual([
          "user",
          "goal",
        ]);
        releaseCleanup.resolve(undefined);
        await rewind;
        expect(
          (await observer.getSessionView?.({ sessionId }))?.goal,
        ).toMatchObject({ value: { status: "paused" } });
      } finally {
        releaseCleanup.resolve(undefined);
        barrier.mockRestore();
      }
      expect(await mainRuns()).toMatchObject([
        { triggerSource: "user" },
        { triggerSource: "goal" },
      ]);
      expect(
        getDatabase()
          .prepare<{
            delivery: string;
          }>("SELECT delivery FROM subagent_execution WHERE root_session_id=?")
          .get(sessionId)?.delivery,
      ).toContain('"state":"pending"');
      await client.submitPromptAndWait(
        "Read the retained result without resuming the Goal",
        { sessionId },
      );
      expect(
        getDatabase()
          .prepare<{
            delivery: string;
          }>("SELECT delivery FROM subagent_execution WHERE root_session_id=?")
          .get(sessionId)?.delivery,
      ).toContain('"state":"processed"');
      expect(
        (await client.getSessionView?.({ sessionId }))?.goal,
      ).toMatchObject({
        status: "ready",
        value: { status: "paused", turnsUsed: 1 },
      });
    } finally {
      releaseCleanup.resolve(undefined);
      releaseChild.resolve(undefined);
      await observer?.dispose();
    }
  });

  it.each(["goal", "subagent"] as const)(
    "interrupts a running %s turn when rewinding an earlier user prompt",
    async (driver) => {
      client = open();
      const { prompt: target } =
        await client.submitPromptAndWait("old question");
      const { sessionId, promptId } = target;
      const releaseChild = createDeferred<undefined>();
      const release = createDeferred<undefined>();
      const startedTexts: string[] = [];
      const blocking = createAbortableBlockingLLMClient({
        release: release.promise,
        startedTexts,
      });
      const fallback = model.provider.streamResponse.bind(model.provider);
      let spawn = driver === "subagent";
      let block = driver === "goal";
      vi.spyOn(model.provider, "streamResponse").mockImplementation(
        async (request) => {
          if (isSessionTitleGenerationRequest(request))
            return fallback(request);
          if (isPersistentExploreSubagentRequest(request)) {
            await releaseChild.promise;
            return createProviderStream([
              { textDelta: "child result", finishReason: "stop" },
            ]);
          }
          if (spawn) {
            spawn = false;
            return createProviderStream([backgroundChildCall()]);
          }
          if (block) return blocking.provider.streamResponse(request);
          return fallback(request);
        },
      );
      try {
        if (driver === "goal") {
          await startRewindTestGoal(sessionId);
        } else {
          await client.submitPromptAndWait("spawn child", { sessionId });
          block = true;
          releaseChild.resolve(undefined);
        }
        await vi.waitFor(() => {
          expect(startedTexts).toHaveLength(1);
        });
        block = false;
        const ledger = createDatabaseRunLedger();
        const [active] = await ledger.listBySession(sessionId, {
          mainOnly: true,
        });
        expect(active).toMatchObject({
          triggerSource: driver,
          status: "running",
        });
        // At a goal run's steering cutoff, new prompts queue for the next turn.
        if (driver === "goal")
          await new DatabaseCurrentRunInputStore().sealSteer(active.runId);
        const drafts = await Promise.all(
          ["draft one", "draft two"].map((text) =>
            client.submitPromptAccepted(text, { sessionId }),
          ),
        );
        expect(drafts.map((p) => p.status)).toEqual(["queued", "queued"]);
        const result = await client.rewindSession({
          sessionId,
          promptId,
          text: "updated",
        });
        if (!result.prompt) throw new Error("Expected replacement prompt");
        expect(
          (await client.waitForPrompt(result.prompt.promptId)).prompt.status,
        ).toBe("succeeded");
        const view = await client.getSessionView?.({ sessionId });
        expect(view?.prompts.map((p) => p.promptId)).toEqual([
          result.prompt.promptId,
        ]);
        expect(view?.runs.map((r) => r.id)).not.toContain(active.runId);
        expect((await ledger.get(active.runId))?.status).toBe("interrupted");
        for (const draft of drafts)
          expect(
            getDatabase()
              .prepare(
                "SELECT status,rewound_at IS NOT NULL AS hidden FROM prompt_submission WHERE prompt_id=?",
              )
              .get(draft.promptId),
          ).toMatchObject({
            status: "cancelled",
            hidden: 1,
          });
        if (driver === "goal")
          expect(view?.goal).toMatchObject({
            status: "ready",
            value: { status: "paused" },
          });
      } finally {
        releaseChild.resolve(undefined);
        release.resolve(undefined);
      }
    },
  );

  it("times out after ten seconds without marking history, then admits a retry when the stopped run settles", async () => {
    const finalizing = createDeferred<undefined>();
    const release = createDeferred<undefined>();
    client = open({
      async execute(point) {
        if (point === "post-run") {
          finalizing.resolve(undefined);
          await release.promise;
        }
      },
    });
    const { promptId, sessionId } =
      await client.submitPromptAccepted("held run");
    try {
      await finalizing.promise;
      const started = performance.now();
      await expect(
        client.rewindSession({ sessionId, promptId, text: "not sent" }),
      ).rejects.toMatchObject({ code: "SESSION_RUNNING" });
      expect(performance.now() - started).toBeGreaterThanOrEqual(9_900);
      for (const table of ["message", "prompt_submission"]) {
        expect(
          getDatabase()
            .prepare(
              `SELECT 1 FROM ${table} WHERE session_id=? AND rewound_at IS NOT NULL`,
            )
            .all(sessionId),
        ).toHaveLength(0);
      }
      expect(
        getDatabase()
          .prepare("SELECT text FROM prompt_submission WHERE session_id=?")
          .all(sessionId),
      ).toEqual([{ text: "held run" }]);
    } finally {
      release.resolve(undefined);
    }
    await client.waitForPrompt(promptId);
    const retry = await client.rewindSession({
      sessionId,
      promptId,
      text: "retry",
    });
    if (!retry.prompt) throw new Error("Expected replacement after timeout");
    expect(
      (await client.waitForPrompt(retry.prompt.promptId)).prompt.status,
    ).toBe("succeeded");
  }, 20_000);

  it("commits a rewind when replacement admission fails and keeps its gate reusable", async () => {
    client = open();
    if (!client.getSessionView || !client.getSessionHistory)
      throw new Error("Expected persistent session recovery support");
    const { prompt: target } = await client.submitPromptAndWait(
      "rewind but fail to replace",
    );
    const { sessionId, promptId } = target;
    const db = getDatabase();
    db.exec(
      "CREATE TEMP TRIGGER fail_replacement BEFORE INSERT ON prompt_submission WHEN NEW.text='cannot send' BEGIN SELECT RAISE(ABORT,'forced admission error'); END",
    );
    const result = await client.rewindSession({
      sessionId,
      promptId,
      text: "cannot send",
    });
    expect(result.prompt).toBeUndefined();
    expect(result.sendError?.message).toContain("forced admission error");
    expect(result.sendError?.code).toEqual(expect.any(String));
    expect((await client.getSessionView({ sessionId })).prompts).toEqual([]);
    await expect(
      client.rewindSession({ sessionId, promptId }),
    ).rejects.toMatchObject({ code: "REWIND_TARGET_INVALID" });
    expect(
      (await client.submitPromptAndWait("next prompt", { sessionId })).prompt
        .status,
    ).toBe("succeeded");
  });

  function countRewoundRows(): number {
    const db = getDatabase();
    return ["message", "prompt_submission", "subagent_execution"].reduce(
      (total, table) =>
        total +
        (db
          .prepare<{
            n: number;
          }>(`SELECT count(*) AS n FROM ${table} WHERE rewound_at IS NOT NULL`)
          .get()?.n ?? 0),
      0,
    );
  }

  it("orders session checks NOT_FOUND, NOT_ROOT, ARCHIVED, SIDE_CHAT_UNSUPPORTED, MOVED when several apply", async () => {
    client = open();
    const { prompt } = await client.submitPromptAndWait("main question");
    const { promptId } = prompt;
    const db = getDatabase();
    const update = (sql: string, id: string): void => {
      db.prepare(sql).run(id);
    };
    const archive = "UPDATE session SET status='archived' WHERE id=?";
    const move =
      "UPDATE session SET pending_working_directory='/moved-elsewhere' WHERE id=?";
    const archivedChild = await client.createSession();
    db.prepare("UPDATE session SET parent_id=? WHERE id=?").run(
      prompt.sessionId,
      archivedChild.id,
    );
    update(archive, archivedChild.id);
    update(move, archivedChild.id);
    const archivedMoved = await client.createSession();
    update(archive, archivedMoved.id);
    update(move, archivedMoved.id);
    const movedSide = await client.openSideChat({
      mainSessionId: prompt.sessionId,
    });
    update(move, movedSide.sideChatId);
    const archivedMovedSide = await client.openSideChat({
      mainSessionId: prompt.sessionId,
    });
    update(archive, archivedMovedSide.sideChatId);
    update(move, archivedMovedSide.sideChatId);
    const moved = await client.createSession();
    update(move, moved.id);
    for (const [id, code] of [
      [archivedChild.id, "SESSION_NOT_ROOT"],
      [archivedMoved.id, "SESSION_ARCHIVED"],
      [archivedMovedSide.sideChatId, "SESSION_ARCHIVED"],
      [movedSide.sideChatId, "SIDE_CHAT_UNSUPPORTED"],
      [moved.id, "SESSION_MOVED"],
    ]) {
      await expect(
        client.rewindSession({ sessionId: id, promptId }),
      ).rejects.toMatchObject({ code });
    }
    expect(countRewoundRows()).toBe(0);
  });

  it("refuses a cut before compaction while a turn runs, leaving that turn and its queue untouched", async () => {
    const release = createDeferred<undefined>();
    const startedTexts: string[] = [];
    const blocking = createAbortableBlockingLLMClient({
      release: release.promise,
      startedTexts,
    });
    const fallback = model.provider.streamResponse.bind(model.provider);
    let block = false;
    vi.spyOn(model.provider, "streamResponse").mockImplementation((request) =>
      block ? blocking.provider.streamResponse(request) : fallback(request),
    );
    client = open();
    try {
      const { prompt: old } = await client.submitPromptAndWait("old question");
      const { sessionId } = old;
      block = true;
      const running = await client.submitPromptAccepted("running question", {
        sessionId,
      });
      await vi.waitFor(() => {
        expect(startedTexts).toEqual(["running question"]);
      });
      const queued = await client.submitPromptAccepted("queued question", {
        sessionId,
      });
      expect(queued.status).toBe("queued");
      const db = getDatabase();
      const at = Date.now() + 1;
      insertMessageRow(db, {
        id: "running-summary",
        sessionId,
        role: "assistant",
        agent: "context",
        time: { created: at },
      });
      insertPartRow(
        db,
        {
          id: "running-summary-part",
          messageId: "running-summary",
          sessionId,
          type: "text",
          text: "compacted history",
          orderIndex: 0,
          metadata: { kind: "context-summary" },
        },
        at,
      );
      await expect(
        withTimeout(
          client.rewindSession({
            sessionId,
            promptId: old.promptId,
            text: "edited",
          }),
          3_000,
          "the precheck waited for the running turn",
        ),
      ).rejects.toMatchObject({ code: "REWIND_BEFORE_COMPACTION" });
      const status = db.prepare<{ status: string }>(
        "SELECT status FROM prompt_submission WHERE prompt_id=?",
      );
      expect(status.get(running.promptId)).toEqual({ status: "running" });
      expect(status.get(queued.promptId)).toEqual({ status: "queued" });
      expect(countRewoundRows()).toBe(0);
      expect(
        db
          .prepare("SELECT rewind_revision FROM session WHERE id=?")
          .get(sessionId),
      ).toEqual({ rewind_revision: 0 });
      release.resolve(undefined);
      for (const id of [running.promptId, queued.promptId])
        expect((await client.waitForPrompt(id)).prompt.status).toBe(
          "succeeded",
        );
      expect(startedTexts).toEqual(["running question", "queued question"]);
      expect(
        db
          .prepare(
            "SELECT count(*) AS n FROM prompt_submission WHERE session_id=?",
          )
          .get(sessionId),
      ).toEqual({ n: 3 });
    } finally {
      release.resolve(undefined);
    }
  });

  it("drops reminders recorded by a rewound turn from the view and the next model request", async () => {
    client = open();
    if (!client.getSessionView)
      throw new Error("Expected persistent session recovery support");
    const { prompt: first } = await client.submitPromptAndWait("auto turn");
    const { sessionId } = first;
    await client.setPermission({ sessionId, mode: "plan" });
    const { prompt: second } = await client.submitPromptAndWait("plan turn", {
      sessionId,
    });
    expect(JSON.stringify(requests.at(-1)?.messages)).toContain(
      "Current mode: plan.",
    );
    const reminderRuns = getDatabase().prepare<{
      id: string;
      run_id: string;
      rewound: number;
    }>(
      `SELECT DISTINCT m.id, json_extract(m.data,'$.runId') AS run_id, m.rewound_at IS NOT NULL AS rewound
       FROM message m JOIN part p ON p.message_id=m.id
       WHERE m.session_id=? AND json_extract(p.data,'$.metadata.kind')='system-reminder:v1'
       ORDER BY m.created_at, m.rowid`,
    );
    const planReminder = reminderRuns
      .all(sessionId)
      .find((row) => row.run_id === second.runId);
    if (!planReminder) throw new Error("Expected the plan turn's reminder");
    await client.rewindSession({ sessionId, promptId: second.promptId });
    expect(reminderRuns.all(sessionId)).toEqual([
      expect.objectContaining({ run_id: first.runId, rewound: 0 }),
      { ...planReminder, rewound: 1 },
    ]);
    const view = await client.getSessionView({ sessionId });
    expect(view.session.messages.map((m) => m.id)).not.toContain(
      planReminder.id,
    );
    // The visible history last reported auto mode. A surviving plan reminder
    // would make the next turn announce that plan mode has ended.
    await client.setPermission({ sessionId, mode: "auto" });
    await client.submitPromptAndWait("auto again", { sessionId });
    const sent = JSON.stringify(requests.at(-1)?.messages);
    expect(sent).toContain("Current mode: auto.");
    expect(sent).not.toContain("Current mode: plan");
    expect(sent).not.toContain("plan-mode constraints have ended");
    expect(sent).not.toContain("plan turn");
  });

  it("hides rewound subagents from the execution and instance lists that clients read", async () => {
    const fallback = model.provider.streamResponse.bind(model.provider);
    const script: InterfaceProviderStreamEvent[][] = [];
    vi.spyOn(model.provider, "streamResponse").mockImplementation(
      async (request) => {
        if (isSessionTitleGenerationRequest(request)) return fallback(request);
        if (isPersistentExploreSubagentRequest(request))
          return createProviderStream([
            { textDelta: "child result", finishReason: "stop" },
          ]);
        return createProviderStream(
          script.shift() ?? [{ textDelta: "Reply", finishReason: "stop" }],
        );
      },
    );
    client = open();
    const executions = new DatabaseSubagentExecutionStore();
    const ledger = createDatabaseRunLedger();
    const settle = async (sessionId: string, count: number): Promise<void> => {
      await vi.waitFor(async () => {
        const records = await executions.list({
          rootSessionId: sessionId,
          limit: 20,
        });
        expect(records).toHaveLength(count);
        for (const record of records)
          expect(record).toMatchObject({
            status: "completed",
            delivery: { state: "processed" },
          });
        expect(
          (await ledger.listBySession(sessionId, { mainOnly: true })).filter(
            (run) => run.status === "pending" || run.status === "running",
          ),
        ).toEqual([]);
      });
    };
    script.push([
      createProviderSubagentControlEvent({
        callId: "spawn-alpha",
        action: "spawn",
        arguments: { prompt: "inspect alpha", role: "explore" },
      }),
    ]);
    const { prompt: first } = await client.submitPromptAndWait("spawn alpha");
    const { sessionId } = first;
    await settle(sessionId, 1);
    const [alpha] = await executions.list({ rootSessionId: sessionId });
    expect(alpha.rootRunId).toBe(first.runId);
    script.push(
      [
        createProviderSubagentControlEvent({
          callId: "send-alpha",
          action: "send",
          arguments: { agent_id: alpha.subagentId, message: "alpha again" },
        }),
      ],
      [
        createProviderSubagentControlEvent({
          callId: "spawn-beta",
          action: "spawn",
          arguments: { prompt: "inspect beta", role: "explore" },
        }),
      ],
    );
    const { prompt: second } = await client.submitPromptAndWait(
      "reuse alpha and spawn beta",
      { sessionId },
    );
    await settle(sessionId, 3);
    expect(script).toEqual([]);
    const all = await executions.list({ rootSessionId: sessionId });
    const rewound = all.filter((r) => r.rootRunId === second.runId);
    expect(rewound).toHaveLength(2);
    const beta = rewound.find((r) => r.subagentId !== alpha.subagentId);
    if (!beta) throw new Error("Expected beta to be spawned by turn two");
    const listed = async (): Promise<{
      executions: string[];
      instances: { subagentId: string; latestExecutionId?: string }[];
    }> => ({
      executions: (
        await client.listSubagentExecutions({ rootSessionId: sessionId })
      ).executions.map((e) => e.executionId),
      instances: (
        await client.listSubagentInstances({ rootSessionId: sessionId })
      ).instances
        .map(({ subagentId, latestExecutionId }) => ({
          subagentId,
          latestExecutionId,
        }))
        .sort((a, b) => a.subagentId.localeCompare(b.subagentId)),
    });
    const before = await listed();
    expect(before.executions).toHaveLength(3);
    expect(before.instances.map((i) => i.subagentId).sort()).toEqual(
      [alpha.subagentId, beta.subagentId].sort(),
    );
    expect(
      before.instances.find((i) => i.subagentId === alpha.subagentId)
        ?.latestExecutionId,
    ).not.toBe(alpha.executionId);

    await client.rewindSession({ sessionId, promptId: second.promptId });
    expect(await listed()).toEqual({
      executions: [alpha.executionId],
      instances: [
        {
          subagentId: alpha.subagentId,
          latestExecutionId: alpha.executionId,
        },
      ],
    });
    // Filtering is a read rule: the rows stay, marked.
    expect(
      (await executions.list({ rootSessionId: sessionId, limit: 20 })).map(
        (r) => [r.executionId, r.rewoundAt !== undefined],
      ),
    ).toEqual(
      expect.arrayContaining([
        [alpha.executionId, false],
        ...rewound.map((r) => [r.executionId, true]),
      ]),
    );
  });

  it("holds subagent wakes while a rewind waits and then wakes only for kept turns", async () => {
    const releaseAlpha = createDeferred<undefined>();
    const releaseBeta = createDeferred<undefined>();
    const fallback = model.provider.streamResponse.bind(model.provider);
    const script: InterfaceProviderStreamEvent[][] = [];
    const wakeRequests: string[] = [];
    vi.spyOn(model.provider, "streamResponse").mockImplementation(
      async (request) => {
        if (isSessionTitleGenerationRequest(request)) return fallback(request);
        const text = JSON.stringify(request.messages);
        if (isPersistentExploreSubagentRequest(request)) {
          const alpha = text.includes("inspect alpha");
          await (alpha ? releaseAlpha : releaseBeta).promise;
          return createProviderStream([
            {
              textDelta: alpha ? "alpha-result" : "beta-result",
              finishReason: "stop",
            },
          ]);
        }
        if (text.includes("alpha-result") || text.includes("beta-result"))
          wakeRequests.push(text);
        return createProviderStream(
          script.shift() ?? [{ textDelta: "Reply", finishReason: "stop" }],
        );
      },
    );
    client = open();
    const executions = new DatabaseSubagentExecutionStore();
    const ledger = createDatabaseRunLedger();
    const spawnChild = (name: string): InterfaceProviderStreamEvent =>
      createProviderSubagentControlEvent({
        callId: `spawn-${name}`,
        action: "spawn",
        arguments: { prompt: `inspect ${name}`, role: "explore" },
      });
    const held = createDeferred<undefined>();
    const resume = createDeferred<undefined>();
    try {
      script.push([spawnChild("alpha")]);
      const { prompt: first } = await client.submitPromptAndWait("spawn alpha");
      const { sessionId } = first;
      script.push([spawnChild("beta")]);
      const { prompt: second } = await client.submitPromptAndWait(
        "spawn beta",
        { sessionId },
      );
      const mainRuns = async (): Promise<string[]> =>
        (await ledger.listBySession(sessionId, { mainOnly: true })).map(
          (run) => `${run.triggerSource}:${run.status}`,
        );
      expect(await mainRuns()).toEqual(["user:succeeded", "user:succeeded"]);
      // Hold the rewind in its stop phase: it is registered, but owns no gate yet.
      vi.spyOn(GoalService.prototype, "getSnapshot").mockImplementationOnce(
        async function (this: GoalService, id: string) {
          held.resolve(undefined);
          await resume.promise;
          return GoalService.prototype.getSnapshot.call(this, id);
        },
      );
      const rewind = client.rewindSession({
        sessionId,
        promptId: second.promptId,
      });
      await held.promise;
      releaseAlpha.resolve(undefined);
      releaseBeta.resolve(undefined);
      await vi.waitFor(async () => {
        expect(
          (await executions.list({ rootSessionId: sessionId })).map(
            (r) => r.status,
          ),
        ).toEqual(["completed", "completed"]);
      });
      // Give the idle supervisor time to try a wake.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await mainRuns()).toEqual(["user:succeeded", "user:succeeded"]);
      expect(wakeRequests).toEqual([]);
      resume.resolve(undefined);
      await rewind;
      await vi.waitFor(async () => {
        expect(await mainRuns()).toEqual([
          "subagent:succeeded",
          "user:succeeded",
          "user:succeeded",
        ]);
      });
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(await mainRuns()).toHaveLength(3);
      expect(wakeRequests).toHaveLength(1);
      expect(wakeRequests[0]).toContain("alpha-result");
      expect(wakeRequests[0]).not.toContain("beta-result");
      const beta = (await executions.list({ rootSessionId: sessionId })).find(
        (r) => r.rootRunId === second.runId,
      );
      expect(beta).toMatchObject({ delivery: { state: "none" } });
      expect(beta?.rewoundAt).toBeDefined();
    } finally {
      releaseAlpha.resolve(undefined);
      releaseBeta.resolve(undefined);
      resume.resolve(undefined);
    }
  });
});
