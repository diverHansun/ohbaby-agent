import { parseContextOccupancyComposition } from "../index.js";
import { describe, expect, it } from "vitest";
import type {
  CoreAPI,
  UiContextWindowUsage,
  UiEvent,
  UiMessage,
  UiPromptCompletion,
  UiSnapshot,
} from "../index.js";

function promptCompletion(): UiPromptCompletion {
  return {
    prompt: {
      clientRequestId: "request_1",
      createdAt: "2026-08-14T00:00:00.000Z",
      endedAt: "2026-08-14T00:00:01.000Z",
      promptId: "prompt_1",
      scopeKey: "/workspace",
      sessionId: "session_1",
      status: "succeeded",
      text: "hello",
      updatedAt: "2026-08-14T00:00:01.000Z",
      userMessageId: "message_1",
    },
  };
}

describe("context window UI contract", () => {
  it("represents session scoped context window usage in snapshots and events", () => {
    const usage: UiContextWindowUsage = {
      composition: {
        "system-prompt": 10_000,
        "builtin-tools": 5_000,
        mcp: 2_000,
        skills: 1_000,
        conversation: 15_000,
        "summarized-conversation": 4_000,
        "subagent-exchanges": 1_400,
      },
      contextWindowRatio: 0.0384,
      contextWindowTokens: 1_000_000,
      currentTokens: 38_400,
      estimatedAt: "2026-06-06T00:00:00.000Z",
      modelId: "deepseek-v4-pro",
      sessionId: "session_1",
    };

    const snapshot: UiSnapshot = {
      activeSessionId: "session_1",
      contextWindowUsages: [usage],
      permissions: [],
      runs: [],
      sessions: [],
      status: { kind: "idle" },
    };

    const event: UiEvent = {
      type: "context.window.updated",
      usage,
    };

    expect(snapshot.contextWindowUsages).toEqual([usage]);
    expect(event).toEqual({
      type: "context.window.updated",
      usage,
    });
    expect(event.usage.composition?.["summarized-conversation"]).toBe(4_000);
  });

  it("allows message lifecycle metadata for precise reasoning folding", () => {
    const message: UiMessage = {
      completedAt: "2026-06-06T00:00:01.000Z",
      createdAt: "2026-06-06T00:00:00.000Z",
      finishReason: "stop",
      id: "msg_1",
      parts: [{ text: "Thought details", type: "reasoning" }],
      role: "assistant",
      status: "completed",
      updatedAt: "2026-06-06T00:00:01.000Z",
    };

    expect(message.status).toBe("completed");
    expect(message.completedAt).toBe("2026-06-06T00:00:01.000Z");
  });

  it("exposes a query-only CoreAPI method for context window usage", async () => {
    const usage: UiContextWindowUsage = {
      contextWindowRatio: 0.04,
      contextWindowTokens: 1_000_000,
      currentTokens: 40_000,
      estimatedAt: "2026-06-06T00:00:00.000Z",
      modelId: "deepseek-v4-pro",
      sessionId: "session_1",
    };

    const core = {
      getSessionIndex(): ReturnType<CoreAPI["getSessionIndex"]> {
        return Promise.resolve([]);
      },
      getSelectedSessionId(): ReturnType<CoreAPI["getSelectedSessionId"]> {
        return Promise.resolve(null);
      },
      getPermissionSnapshot(): ReturnType<CoreAPI["getPermissionSnapshot"]> {
        return Promise.resolve({
          permissionEpoch: "test",
          rootSessionId: null,
          permissionRevision: 0,
          requests: [],
        });
      },
      subscribePermissionEvents(): ReturnType<
        CoreAPI["subscribePermissionEvents"]
      > {
        return (): void => undefined;
      },
      createSession(): ReturnType<CoreAPI["createSession"]> {
        return Promise.resolve({
          id: "session_1",
          title: "Test",
          createdAt: "2026-09-24",
          updatedAt: "2026-09-24",
        });
      },
      selectSession(): ReturnType<CoreAPI["selectSession"]> {
        return Promise.resolve();
      },
      acquirePromptEditLease(): ReturnType<CoreAPI["acquirePromptEditLease"]> {
        return Promise.reject(new Error("No queued prompt"));
      },
      abortRun(_runId: string): ReturnType<CoreAPI["abortRun"]> {
        return Promise.resolve();
      },
      compactSession(): ReturnType<CoreAPI["compactSession"]> {
        return Promise.resolve({
          sessionId: "session_1",
          status: "not-needed",
          usageAfter: {
            contextLimit: 1_000_000,
            currentTokens: 40_000,
            modelId: "deepseek-v4-pro",
            remainingTokens: 960_000,
            usageRatio: 0.04,
          },
          usageBefore: {
            contextLimit: 1_000_000,
            currentTokens: 40_000,
            modelId: "deepseek-v4-pro",
            remainingTokens: 960_000,
            usageRatio: 0.04,
          },
        });
      },
      updateSessionModel(): Promise<import("./snapshot.js").UiSession> {
        throw new Error("unused");
      },
      selectDefaultModel(): Promise<
        import("./settings.js").UiSettingsModelsResponse
      > {
        throw new Error("unused");
      },
      selectSubagentModel(): ReturnType<CoreAPI["selectSubagentModel"]> {
        throw new Error("unused");
      },
      updateSessionReasoning(): ReturnType<CoreAPI["updateSessionReasoning"]> {
        return Promise.reject(new Error("Unused reasoning test stub"));
      },
      renameSession(): ReturnType<CoreAPI["renameSession"]> {
        return Promise.reject(new Error("Unused rename test stub"));
      },
      exportSession(): ReturnType<CoreAPI["exportSession"]> {
        return Promise.reject(new Error("Not implemented"));
      },
      forkSession(): Promise<never> {
        throw new Error("unused");
      },
      rewindSession(): Promise<never> {
        throw new Error("unused");
      },
      openSideChat(): Promise<never> {
        throw new Error("unused");
      },
      listSideChats(): Promise<never> {
        throw new Error("unused");
      },
      closeSideChat(): Promise<never> {
        throw new Error("unused");
      },
      archiveSession(): ReturnType<CoreAPI["archiveSession"]> {
        return Promise.resolve();
      },
      resendSteerInput(
        _input: Parameters<CoreAPI["resendSteerInput"]>[0],
      ): ReturnType<CoreAPI["resendSteerInput"]> {
        return Promise.reject(new Error("unused"));
      },
      steerQueuedPrompt(): ReturnType<CoreAPI["steerQueuedPrompt"]> {
        return Promise.reject(new Error("unused"));
      },
      cancelQueuedPrompt(): ReturnType<CoreAPI["cancelQueuedPrompt"]> {
        return Promise.reject(new Error("No queued prompt"));
      },
      connectModel(): ReturnType<CoreAPI["connectModel"]> {
        return Promise.resolve({
          apiKeyEnv: "ZENMUX_API_KEY",
          baseUrl: "https://api.example.com",
          contextWindowSource: "default",
          contextWindowTokens: 128_000,
          envPath: ".env",
          interfaceProvider: "openai-compatible",
          model: "example-model",
          modelJsonPath: "model.json",
          provider: "example",
          saved: true,
        } as const);
      },
      probeModelContextWindow(): ReturnType<
        CoreAPI["probeModelContextWindow"]
      > {
        return Promise.resolve({
          contextWindowSource: "default",
          contextWindowTokens: 128_000,
        } as const);
      },
      setSearchApiKey(): ReturnType<CoreAPI["setSearchApiKey"]> {
        return Promise.resolve({
          apiKeyEnv: "TAVILY_API_KEY",
          envPath: ".env",
          provider: "tavily",
          searchJsonPath: "search.json",
        } as const);
      },
      executeCommand(): ReturnType<CoreAPI["executeCommand"]> {
        return Promise.resolve({
          status: "completed" as const,
          commandRunId: "command_1",
          clientInvocationId: "invoke_1",
          outputCount: 0,
          eventCount: 0,
        });
      },
      resubmitRetainedPrompt(): Promise<never> {
        return Promise.reject(new Error("Unused retained resubmission stub"));
      },
      editQueuedPrompt(): ReturnType<CoreAPI["editQueuedPrompt"]> {
        return Promise.reject(new Error("No queued prompt"));
      },
      getContextWindowUsage(input: {
        readonly sessionId: string;
      }): ReturnType<CoreAPI["getContextWindowUsage"]> {
        return Promise.resolve(
          input.sessionId === usage.sessionId ? usage : null,
        );
      },
      getCurrentModel(): ReturnType<CoreAPI["getCurrentModel"]> {
        return Promise.resolve(null);
      },
      getSnapshot(): ReturnType<CoreAPI["getSnapshot"]> {
        return Promise.resolve({
          activeSessionId: null,
          permissions: [],
          runs: [],
          sessions: [],
          status: { kind: "idle" },
        });
      },
      listCommands(): ReturnType<CoreAPI["listCommands"]> {
        return Promise.resolve({ commands: [], version: "test" });
      },
      respondInteraction(): ReturnType<CoreAPI["respondInteraction"]> {
        return Promise.resolve();
      },
      respondPermission(): ReturnType<CoreAPI["respondPermission"]> {
        return Promise.resolve();
      },
      releasePromptEditLease(): ReturnType<CoreAPI["releasePromptEditLease"]> {
        return Promise.reject(new Error("No queued prompt"));
      },
      renewPromptEditLease(): ReturnType<CoreAPI["renewPromptEditLease"]> {
        return Promise.reject(new Error("No queued prompt"));
      },
      setPermission(): ReturnType<CoreAPI["setPermission"]> {
        return Promise.resolve({
          level: "default",
          mode: "auto",
          sessionRules: [],
        });
      },
      submitPromptAccepted(): ReturnType<CoreAPI["submitPromptAccepted"]> {
        return Promise.resolve({
          clientRequestId: "request_1",
          createdAt: "2026-08-14T00:00:00.000Z",
          promptId: "prompt_1",
          sessionId: "session_1",
          status: "queued",
          userMessageId: "message_1",
        });
      },
      submitPromptAndWait(): ReturnType<CoreAPI["submitPromptAndWait"]> {
        return Promise.resolve(promptCompletion());
      },
      waitForPrompt(): ReturnType<CoreAPI["waitForPrompt"]> {
        return Promise.resolve(promptCompletion());
      },
    } satisfies CoreAPI;

    await expect(
      core.getContextWindowUsage({ sessionId: "session_1" }),
    ).resolves.toEqual(usage);
  });
});

it("rejects inconsistent totals and strips unrecognized context data", () => {
  const original = {
    "system-prompt": 10,
    "builtin-tools": 4,
    mcp: 1,
    skills: 2,
    conversation: 15,
    "summarized-conversation": 0,
    "subagent-exchanges": 3,
  };
  const breakdown = {
    systemReminders: 1,
    messages: {
      user: 3,
      assistant: 1,
      replayedReasoning: 0,
      userAttachments: 1,
    },
    toolActivity: {
      toolCalls: 1,
      toolResults: 5,
      toolAttachments: 2,
      backgroundResults: 1,
    },
  };
  const data = { ...original, breakdown };
  expect(parseContextOccupancyComposition(original, 200)).toEqual(original);
  expect(
    parseContextOccupancyComposition(
      { ...data, breakdown: { ...breakdown, raw: "private" } },
      35,
    ),
  ).toEqual(data);
  expect(parseContextOccupancyComposition(data, 36)).toBeUndefined();
  expect(
    parseContextOccupancyComposition(
      { ...data, breakdown: { ...breakdown, systemReminders: 2 } },
      35,
    ),
  ).toBeUndefined();
  expect(
    parseContextOccupancyComposition(
      { ...data, breakdown: { ...breakdown, messages: { user: -1 } } },
      35,
    ),
  ).toBeUndefined();
});
