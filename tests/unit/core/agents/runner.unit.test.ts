import { createTestEnvironment } from "../../../../packages/ohbaby-agent/src/execution/testing.js";
import type { RunModel } from "../../../../packages/ohbaby-agent/src/core/run-model.js";
import { testRunModel } from "../../../fixtures/model-fixtures.js";
import { describe, expect, it, vi } from "vitest";
import { runAgent } from "../../../../packages/ohbaby-agent/src/core/agents/runner.js";
import type {
  AgentRunCompletion,
  AgentRunCoordinator,
  AgentRunDeps,
  AgentRunInput,
  AgentRunEventSource,
} from "../../../../packages/ohbaby-agent/src/core/agents/types.js";
import type {
  CoreMessage,
  MessageManager,
  MessageWithParts,
  Part,
} from "../../../../packages/ohbaby-agent/src/core/message/index.js";
import type {
  ToolDefinition,
  ToolSchedulerInstance,
} from "../../../../packages/ohbaby-agent/src/core/tool-scheduler/index.js";
import { SessionRunBusyError } from "../../../../packages/ohbaby-agent/src/runtime/run-ledger/index.js";

function userMessage(id: string): CoreMessage {
  return {
    id,
    agent: "build",
    role: "user",
    sessionId: "session_child",
    time: { created: 1 },
  };
}

function assistantText(text: string): MessageWithParts {
  return {
    info: {
      id: "assistant_1",
      agent: "build",
      role: "assistant",
      sessionId: "session_child",
      time: { created: 2 },
    },
    parts: [
      {
        id: "part_1",
        messageId: "assistant_1",
        orderIndex: 0,
        sessionId: "session_child",
        text,
        type: "text",
      },
    ],
  };
}

interface MessageManagerFixture {
  readonly appendPart: ReturnType<typeof vi.fn>;
  readonly createMessage: ReturnType<typeof vi.fn>;
  readonly listBySession: ReturnType<typeof vi.fn>;
  readonly manager: MessageManager;
  readonly removeMessage: ReturnType<typeof vi.fn>;
}

function createMessageManager(
  messages: readonly MessageWithParts[] = [assistantText("final answer")],
): MessageManagerFixture {
  const appendPart = vi.fn<MessageManager["appendPart"]>(
    (messageId, input): Promise<Part> => {
      if (input.type === "model-state") {
        throw new Error("Native state is not appended by this runner fixture");
      }
      if (input.type === "tool") {
        return Promise.resolve({
          callId: input.callId,
          id: "part_user",
          messageId,
          orderIndex: 0,
          sessionId: "session_child",
          state: input.state,
          tool: input.tool,
          type: "tool",
        });
      }
      return Promise.resolve({
        id: "part_user",
        messageId,
        orderIndex: 0,
        sessionId: "session_child",
        text: input.text,
        type: input.type,
      });
    },
  );
  const createMessage = vi.fn<MessageManager["createMessage"]>(
    (input): Promise<CoreMessage> =>
      Promise.resolve(userMessage(input.id ?? "user_1")),
  );
  const listBySession = vi.fn<MessageManager["listBySession"]>(
    (): Promise<MessageWithParts[]> => Promise.resolve([...messages]),
  );
  const removeMessage = vi.fn((): Promise<void> => Promise.resolve());
  const manager: MessageManager = {
    getPart: vi.fn().mockResolvedValue(undefined),
    setCommitCoordinator: vi.fn(),
    saveReasoningPart: vi.fn(() =>
      Promise.reject(
        new Error("Display persistence is not used by this fixture"),
      ),
    ),
    listPageBySession: vi.fn(() =>
      Promise.reject(new Error("Recovery paging is not used by this fixture")),
    ),
    listPageByRun: vi.fn(() =>
      Promise.reject(new Error("Recovery paging is not used by this fixture")),
    ),
    listByIds: vi.fn(() =>
      Promise.reject(new Error("Recovery reads are not used by this fixture")),
    ),
    commitModelStep: vi.fn<MessageManager["commitModelStep"]>(() =>
      Promise.reject(new Error("Native steps are not used by this fixture")),
    ),
    appendPart,
    appendModelContextPart: vi.fn<MessageManager["appendModelContextPart"]>(
      (messageId, text) =>
        Promise.resolve({
          id: "runtime_part",
          messageId,
          metadata: { kind: "model-context:runtime:v1" },
          orderIndex: 1,
          sessionId: "session_child",
          synthetic: true,
          text,
          type: "text",
        }),
    ),
    commitCompaction: vi.fn<MessageManager["commitCompaction"]>(() =>
      Promise.reject(new Error("Compaction is not used by this fixture")),
    ),
    createMessage,
    listBySession,
    removeMessage,
    markRewound: vi.fn((): Promise<string[]> => Promise.resolve([])),
    notifyRewound: vi.fn((): Promise<void> => Promise.resolve()),
    removeMessages: vi.fn((): Promise<void> => Promise.resolve()),
    toModelMessages: vi.fn(() => Promise.resolve([])),
    updateMessage: vi.fn(
      (): Promise<CoreMessage> => Promise.resolve(userMessage("updated")),
    ),
    updatePart: vi.fn(
      (): Promise<Part> =>
        Promise.resolve({
          id: "updated_part",
          messageId: "updated",
          orderIndex: 0,
          sessionId: "session_child",
          text: "updated",
          type: "text",
        }),
    ),
  };
  return { appendPart, createMessage, listBySession, manager, removeMessage };
}

type MockToolScheduler = ToolSchedulerInstance & {
  readonly getAvailableTools: ReturnType<
    typeof vi.fn<ToolSchedulerInstance["getAvailableTools"]>
  >;
};

function createToolScheduler(
  tools: readonly ToolDefinition[] = [
    {
      category: "readonly",
      description: "Run a shell command",
      name: "bash",
      parameters: { type: "object" },
      source: "builtin",
    },
  ],
): MockToolScheduler {
  const getAvailableTools = vi.fn<ToolSchedulerInstance["getAvailableTools"]>(
    (): Promise<ToolDefinition[]> => Promise.resolve([...tools]),
  );
  return {
    cancel: vi.fn(),
    cancelAll: vi.fn(),
    execute: vi.fn(),
    executeBatch: vi.fn(),
    get: vi.fn(),
    getAvailableTools,
    getCategory: vi.fn(),
    getPendingCalls: vi.fn(),
    getRunCleanup: () => ({ confirmed: true }),
    getStatus: vi.fn(),
    register: vi.fn(),
    registerCategory: vi.fn(),
    unregister: vi.fn(),
  };
}

async function collectAsync<T>(input: AsyncIterable<T>): Promise<T[]> {
  const values: T[] = [];
  for await (const value of input) {
    values.push(value);
  }
  return values;
}

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

interface RunCoordinatorFixture {
  readonly cancel: ReturnType<typeof vi.fn>;
  readonly coordinator: AgentRunCoordinator;
  readonly create: ReturnType<typeof vi.fn>;
  readonly waitForCompletion: ReturnType<typeof vi.fn>;
}

function createRunCoordinator(
  completion: Awaited<ReturnType<AgentRunCoordinator["waitForCompletion"]>> = {
    status: "succeeded",
    finalResponse: "final answer",
  },
): RunCoordinatorFixture {
  const cancel = vi.fn<AgentRunCoordinator["cancel"]>();
  const create = vi.fn<AgentRunCoordinator["create"]>(() =>
    Promise.resolve({
      runId: "run_1",
      sessionId: "session_child",
    }),
  );
  const waitForCompletion = vi.fn<AgentRunCoordinator["waitForCompletion"]>(
    () => Promise.resolve(completion),
  );
  return {
    cancel,
    coordinator: {
      cancel,
      create,
      waitForCompletion,
    },
    create,
    waitForCompletion,
  };
}

function baseInput(patch: Partial<AgentRunInput> = {}): AgentRunInput {
  return {
    triggerSource: "user",
    runModel: testRunModel("fake-model"),
    agentName: "build",
    initialUserPrompt: "hello",
    maxSteps: 5,
    modelId: "fake-model",
    parentSessionId: "session_parent",
    projectRoot: "D:/repo",
    sessionId: "session_child",
    waitMode: "waitForCompletion",
    ...patch,
  };
}

function createDeps(
  input: {
    readonly messageManager?: MessageManager;
    readonly runEventSource?: AgentRunEventSource;
    readonly runCoordinator?: AgentRunCoordinator;
    readonly toolScheduler?: ToolSchedulerInstance;
  } = {},
): AgentRunDeps {
  return {
    messageManager: input.messageManager ?? createMessageManager().manager,
    runEventSource: input.runEventSource,
    runCoordinator: input.runCoordinator ?? createRunCoordinator().coordinator,
    toolScheduler: input.toolScheduler ?? createToolScheduler(),
  };
}

describe("runAgent", () => {
  it.each(["stream", "waitForCompletion"] as const)(
    "cancels the actual run and revokes approvals on a mismatched %s run id",
    async (waitMode) => {
      const runCoordinator = createRunCoordinator();
      const revokePermissionsForRun = vi.fn();
      const pending = new Set(["run_1"]);
      revokePermissionsForRun.mockImplementation((runId: string) =>
        pending.delete(runId),
      );
      await expect(
        runAgent(
          createDeps({
            runCoordinator: {
              ...runCoordinator.coordinator,
              revokePermissionsForRun,
            },
            runEventSource: {
              subscribeRunEvents: () => ({
                [Symbol.asyncIterator](): AsyncIterator<never> {
                  return {
                    next: () =>
                      Promise.resolve({ done: true, value: undefined }),
                  };
                },
              }),
            },
          }),
          baseInput({ runId: "run_expected", waitMode }),
        ),
      ).rejects.toThrow("unexpected run id");
      expect(runCoordinator.cancel).toHaveBeenCalledWith(
        "run_1",
        expect.stringContaining("unexpected run id"),
      );
      expect(pending.size).toBe(0);
      expect(runCoordinator.waitForCompletion).not.toHaveBeenCalled();
    },
  );

  it("writes the initial user prompt, starts a session run, and returns final output", async () => {
    const messageManager = createMessageManager();
    const runCoordinator = createRunCoordinator();
    const toolScheduler = createToolScheduler();
    const environment = createTestEnvironment({ workdir: "D:/repo" });
    const input = baseInput({ environment });

    const result = await runAgent(
      createDeps({
        messageManager: messageManager.manager,
        runCoordinator: runCoordinator.coordinator,
        toolScheduler,
      }),
      input,
    );

    expect(messageManager.createMessage).toHaveBeenCalledWith({
      appendToHistory: true,
      agent: "build",
      role: "user",
      sessionId: "session_child",
    });
    expect(messageManager.appendPart).toHaveBeenCalledWith("user_1", {
      text: "hello",
      type: "text",
    });
    expect(runCoordinator.create).toHaveBeenCalledWith({
      runModel: expect.objectContaining({ entryId: "fixture" }) as RunModel,
      agent: "build",
      directory: "D:/repo",
      parentSessionId: "session_parent",
      projectRoot: "D:/repo",
      isSubagent: true,
      initiatingUserMessageId: "user_1",
      maxSteps: 5,
      modelId: "fake-model",
      parentMessageId: "user_1",
      sessionId: "session_child",
      tools: [
        {
          description: "Run a shell command",
          name: "bash",
          inputSchema: { type: "object" },
        },
      ],
      triggerSource: "user",
    });
    expect(runCoordinator.waitForCompletion).toHaveBeenCalledWith("run_1");
    expect(messageManager.listBySession).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      finalOutput: "final answer",
      mode: "waitForCompletion",
      sessionId: "session_child",
      success: true,
    });
  });

  it("uses the preallocated id for the initial user message", async () => {
    const messageManager = createMessageManager();

    await runAgent(
      createDeps({ messageManager: messageManager.manager }),
      baseInput({ initialUserMessageId: "message_reserved" }),
    );

    expect(messageManager.createMessage).toHaveBeenCalledWith({
      appendToHistory: true,
      agent: "build",
      id: "message_reserved",
      role: "user",
      sessionId: "session_child",
    });
  });

  it("uses an explicit parent message id when no initial prompt is provided", async () => {
    const messageManager = createMessageManager();
    const runCoordinator = createRunCoordinator();

    await runAgent(
      createDeps({
        messageManager: messageManager.manager,
        runCoordinator: runCoordinator.coordinator,
      }),
      baseInput({
        initialUserPrompt: undefined,
        parentMessageId: "parent_message",
        parentSessionId: undefined,
      }),
    );

    expect(messageManager.createMessage).not.toHaveBeenCalled();
    expect(runCoordinator.create).toHaveBeenCalledWith(
      expect.objectContaining({
        isSubagent: false,
        parentMessageId: "parent_message",
      }),
    );
    expect(runCoordinator.create.mock.calls[0]?.[0]).not.toHaveProperty(
      "initiatingUserMessageId",
    );
  });

  it("keeps primary runs on the requested project root", async () => {
    const runCoordinator = createRunCoordinator();
    const environment = createTestEnvironment({
      workdir: "/private/var/folders/project",
    });

    await runAgent(
      createDeps({
        runCoordinator: runCoordinator.coordinator,
      }),
      baseInput({
        environment,
        parentSessionId: undefined,
        projectRoot: "/var/folders/project",
        sessionId: "session_primary",
      }),
    );

    expect(runCoordinator.create).toHaveBeenCalledWith(
      expect.objectContaining({
        directory: "/var/folders/project",
        initiatingUserMessageId: "user_1",
        isSubagent: false,
        sessionId: "session_primary",
      }),
    );
  });

  it("keeps the admitted primary cwd separate from its routing root", async () => {
    const runCoordinator = createRunCoordinator();
    await runAgent(
      createDeps({ runCoordinator: runCoordinator.coordinator }),
      baseInput({
        parentSessionId: undefined,
        projectRoot: "/default",
        sessionId: "session_primary",
        workdir: "/session-files/session_primary/scratch",
      }),
    );
    expect(runCoordinator.create).toHaveBeenCalledWith(
      expect.objectContaining({
        directory: "/session-files/session_primary/scratch",
        projectRoot: "/default",
        isSubagent: false,
      }),
    );
  });

  it("runs subagents in their workdir while keeping the session project root", async () => {
    const runCoordinator = createRunCoordinator();

    await runAgent(
      createDeps({
        runCoordinator: runCoordinator.coordinator,
      }),
      baseInput({
        environment: createTestEnvironment({
          workdir: "/repo/.worktrees/child",
        }),
        projectRoot: "/repo",
      }),
    );

    expect(runCoordinator.create).toHaveBeenCalledWith(
      expect.objectContaining({
        directory: "/repo/.worktrees/child",
        isSubagent: true,
        projectRoot: "/repo",
      }),
    );
  });

  it("uses explicit instance scope for subagent identity and message queries", async () => {
    const messageManager = createMessageManager();
    const runCoordinator = createRunCoordinator();
    const toolScheduler = createToolScheduler();

    await runAgent(
      createDeps({
        messageManager: messageManager.manager,
        runCoordinator: runCoordinator.coordinator,
        toolScheduler,
      }),
      baseInput({
        agentInstanceId: "subagent_1",
        contextScopeId: "subagent_1",
        isSubagent: true,
        parentSessionId: undefined,
        runId: "run_1",
        configScope: "global",
      }),
    );

    expect(messageManager.createMessage).toHaveBeenCalledWith({
      appendToHistory: true,
      agent: "build",
      contextScopeId: "subagent_1",
      role: "user",
      sessionId: "session_child",
    });
    expect(runCoordinator.create).toHaveBeenCalledWith(
      expect.objectContaining({
        agentInstanceId: "subagent_1",
        contextScopeId: "subagent_1",
        isSubagent: true,
      }),
    );
    expect(toolScheduler.getAvailableTools).toHaveBeenCalledWith({
      agentName: "build",
      isSubagent: true,
      sessionId: "session_child",
      contextScopeId: "subagent_1",
      runId: "run_1",
      configScope: "global",
    });
    expect(messageManager.listBySession).not.toHaveBeenCalled();
  });

  it("returns only the current run's final body, without old history or reasoning", async () => {
    const messageManager = createMessageManager([assistantText("old answer")]);
    const runCoordinator = createRunCoordinator({
      status: "succeeded",
      finalResponse: "current answer",
    });

    const result = await runAgent(
      createDeps({
        messageManager: messageManager.manager,
        runCoordinator: runCoordinator.coordinator,
      }),
      baseInput({ contextScopeId: "subagent_1" }),
    );

    expect(result).toMatchObject({
      success: true,
      finalOutput: "current answer",
    });
    expect(messageManager.listBySession).not.toHaveBeenCalled();
  });

  it.each([
    {
      status: "succeeded",
      terminalReason: "max_steps_finalized",
      finalResponse: "Partial findings",
    },
    {
      status: "failed",
      terminalReason: "provider_retry_exhausted",
      error: "Provider unavailable",
    },
  ] as const)(
    "preserves $terminalReason across the agent completion boundary",
    async (completion) => {
      const coordinator = createRunCoordinator(completion);
      const result = await runAgent(
        createDeps({ runCoordinator: coordinator.coordinator }),
        baseInput(),
      );
      expect(result).toMatchObject({
        runStatus: completion.status,
        terminalReason: completion.terminalReason,
        success: completion.status === "succeeded",
        ...(completion.status === "succeeded"
          ? { finalOutput: "Partial findings" }
          : { error: "Provider unavailable" }),
      });
    },
  );

  it("keeps a successful empty final body empty instead of reusing prior text", async () => {
    const messageManager = createMessageManager([assistantText("old answer")]);
    const runCoordinator = createRunCoordinator({
      status: "succeeded",
      finalResponse: "",
    });

    const result = await runAgent(
      createDeps({
        messageManager: messageManager.manager,
        runCoordinator: runCoordinator.coordinator,
      }),
      baseInput(),
    );

    expect(result).toMatchObject({ success: true, finalOutput: "" });
    expect(messageManager.listBySession).not.toHaveBeenCalled();
    expect(runCoordinator.waitForCompletion).toHaveBeenCalledTimes(1);
  });

  it("returns the failure reason without reading a partial or older report", async () => {
    const messageManager = createMessageManager([
      assistantText("partial report"),
    ]);
    const runCoordinator = createRunCoordinator({
      status: "failed",
      error: "provider disconnected",
    });

    const result = await runAgent(
      createDeps({
        messageManager: messageManager.manager,
        runCoordinator: runCoordinator.coordinator,
      }),
      baseInput(),
    );

    expect(result).toMatchObject({
      success: false,
      error: "provider disconnected",
    });
    expect(result).toHaveProperty("runStatus", "failed");
    expect(result).not.toHaveProperty("finalOutput");
    expect(messageManager.listBySession).not.toHaveBeenCalled();
  });

  it("removes the initial user message when run creation fails", async () => {
    const messageManager = createMessageManager();
    const runCoordinator = createRunCoordinator();
    runCoordinator.create.mockRejectedValue(
      new SessionRunBusyError("session_child", ["run_active"]),
    );

    await expect(
      runAgent(
        createDeps({
          messageManager: messageManager.manager,
          runCoordinator: runCoordinator.coordinator,
        }),
        baseInput(),
      ),
    ).rejects.toBeInstanceOf(SessionRunBusyError);

    expect(messageManager.createMessage).toHaveBeenCalledTimes(1);
    expect(messageManager.appendPart).toHaveBeenCalledTimes(1);
    expect(messageManager.removeMessage).toHaveBeenCalledWith("user_1");
    expect(runCoordinator.waitForCompletion).not.toHaveBeenCalled();
    expect(messageManager.listBySession).not.toHaveBeenCalled();
  });

  it("can retry a busy run with the same preallocated user message id", async () => {
    const messageManager = createMessageManager();
    const runCoordinator = createRunCoordinator();
    runCoordinator.create.mockRejectedValueOnce(
      new SessionRunBusyError("session_child", ["run_active"]),
    );
    const input = baseInput({ initialUserMessageId: "message_reserved" });

    await expect(
      runAgent(
        createDeps({
          messageManager: messageManager.manager,
          runCoordinator: runCoordinator.coordinator,
        }),
        input,
      ),
    ).rejects.toBeInstanceOf(SessionRunBusyError);
    await expect(
      runAgent(
        createDeps({
          messageManager: messageManager.manager,
          runCoordinator: runCoordinator.coordinator,
        }),
        input,
      ),
    ).resolves.toMatchObject({ success: true });

    expect(messageManager.createMessage).toHaveBeenNthCalledWith(1, {
      appendToHistory: true,
      agent: "build",
      id: "message_reserved",
      role: "user",
      sessionId: "session_child",
    });
    expect(messageManager.createMessage).toHaveBeenNthCalledWith(2, {
      appendToHistory: true,
      agent: "build",
      id: "message_reserved",
      role: "user",
      sessionId: "session_child",
    });
    expect(messageManager.removeMessage).toHaveBeenCalledWith(
      "message_reserved",
    );
  });

  it("preserves the run creation error when initial user message cleanup fails", async () => {
    const messageManager = createMessageManager();
    const runCoordinator = createRunCoordinator();
    const busyError = new SessionRunBusyError("session_child", ["run_active"]);
    runCoordinator.create.mockRejectedValue(busyError);
    messageManager.removeMessage.mockRejectedValue(new Error("cleanup failed"));

    await expect(
      runAgent(
        createDeps({
          messageManager: messageManager.manager,
          runCoordinator: runCoordinator.coordinator,
        }),
        baseInput(),
      ),
    ).rejects.toBe(busyError);

    expect(messageManager.removeMessage).toHaveBeenCalledWith("user_1");
    expect(runCoordinator.waitForCompletion).not.toHaveBeenCalled();
    expect(messageManager.listBySession).not.toHaveBeenCalled();
  });

  it("cancels the run when the caller aborts", async () => {
    const runCoordinator = createRunCoordinator({ status: "cancelled" });
    const abortController = new AbortController();

    const promise = runAgent(
      createDeps({ runCoordinator: runCoordinator.coordinator }),
      baseInput({ signal: abortController.signal }),
    );
    abortController.abort("stop");
    const result = await promise;

    expect(runCoordinator.cancel).toHaveBeenCalledWith("run_1", "stop");
    expect(result).toMatchObject({
      error: "stop",
      mode: "waitForCompletion",
      runStatus: "cancelled",
      success: false,
    });
  });

  it("starts a run in stream mode, returns lifecycle events, and cleans up after completion", async () => {
    const runCoordinator = createRunCoordinator();
    const completion = deferred<AgentRunCompletion>();
    runCoordinator.waitForCompletion.mockImplementation(
      () => completion.promise,
    );
    const event = {
      content: "hello",
      messageSnapshot: { content: "hello" },
      delta: "hello",
      sessionId: "session_child",
      timestamp: 1,
      type: "llm:delta",
    } as const;
    const subscribeRunEvents = vi.fn<AgentRunEventSource["subscribeRunEvents"]>(
      (): AsyncIterable<typeof event> =>
        (async function* (): AsyncIterable<typeof event> {
          await Promise.resolve();
          yield event;
        })(),
    );
    const runEventSource: AgentRunEventSource = { subscribeRunEvents };
    const environment = createTestEnvironment({ workdir: "D:/repo" });

    const result = await runAgent(
      createDeps({
        runCoordinator: runCoordinator.coordinator,
        runEventSource,
      }),
      baseInput({ environment, waitMode: "stream" }),
    );

    expect(result.mode).toBe("stream");
    if (result.mode !== "stream") {
      throw new Error("Expected stream mode result");
    }
    expect(result).toMatchObject({
      runId: "run_1",
      sessionId: "session_child",
    });
    expect(subscribeRunEvents).toHaveBeenCalledWith("run_1");
    expect(runCoordinator.create).toHaveBeenCalledWith(
      expect.objectContaining({
        directory: "D:/repo",
      }),
    );
    await expect(collectAsync(result.events)).resolves.toEqual([event]);
    completion.resolve({ status: "succeeded" });
  });

  it("subscribes before creating a streaming run when the run id is known", async () => {
    const callOrder: string[] = [];
    const runCoordinator = createRunCoordinator();
    runCoordinator.create.mockImplementation(() => {
      callOrder.push("create");
      return Promise.resolve({
        runId: "run_known",
        sessionId: "session_child",
      });
    });
    const subscribeRunEvents = vi.fn<AgentRunEventSource["subscribeRunEvents"]>(
      (): AsyncIterable<never> => {
        callOrder.push("subscribe");
        return {
          [Symbol.asyncIterator](): AsyncIterator<never> {
            return {
              next(): Promise<IteratorResult<never>> {
                return Promise.resolve({
                  done: true,
                  value: undefined as never,
                });
              },
            };
          },
        };
      },
    );

    await runAgent(
      createDeps({
        runCoordinator: runCoordinator.coordinator,
        runEventSource: { subscribeRunEvents },
      }),
      baseInput({ runId: "run_known", waitMode: "stream" }),
    );

    expect(callOrder).toEqual(["subscribe", "create"]);
    expect(runCoordinator.create).toHaveBeenCalledWith(
      expect.objectContaining({ runId: "run_known" }),
    );
  });
});
