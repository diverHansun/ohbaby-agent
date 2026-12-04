import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createOpenAICompatibleProvider } from "ohbaby-llm";
import { expect, it, vi } from "vitest";
import { createPersistentUiBackendClient } from "../../../../packages/ohbaby-agent/src/adapters/ui-persistent.js";
import { AgentManager } from "../../../../packages/ohbaby-agent/src/agents/manager.js";
import { AgentRegistry } from "../../../../packages/ohbaby-agent/src/agents/registry.js";
import { buildRuntimeInputMessage } from "../../../../packages/ohbaby-agent/src/core/message/runtime-input.js";
import { DatabaseCurrentRunInputStore } from "../../../../packages/ohbaby-agent/src/runtime/prompt-scheduler/current-run-inputs.js";
import {
  closeDatabase,
  getDatabase,
} from "../../../../packages/ohbaby-agent/src/services/database/index.js";

interface WireMessage {
  role: string;
  content: unknown;
}

function deferred<T = void>(): {
  promise: Promise<T>;
  resolve(value: T): void;
} {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function completion(
  delta: object,
  finish: "stop" | "tool_calls" | "length",
): Response {
  const event = {
    id: "completion",
    object: "chat.completion.chunk",
    created: 0,
    model: "fixture",
    choices: [{ index: 0, delta, finish_reason: finish }],
  };
  return new Response(
    "data: " + JSON.stringify(event) + "\n\ndata: [DONE]\n\n",
    {
      headers: { "content-type": "text/event-stream" },
    },
  );
}

function open(
  directory: string,
): ReturnType<typeof createPersistentUiBackendClient> {
  const baseUrl = "https://steer-delivery.invalid/v1";
  return createPersistentUiBackendClient({
    workdir: directory,
    projectDirectory: directory,
    dbPath: join(directory, "agent.db"),
    storageRoot: join(directory, "storage"),
    enableSnapshots: false,
    agentManager: new AgentManager({
      registry: new AgentRegistry({
        configLoader: () => ({ agents: {} }),
        builtinAgents: [
          {
            name: "main",
            mode: "primary",
            description: "Main agent",
            default: true,
            tools: { include: ["agent", "UpdateGoal", "bash", "task", "read"] },
          },
          {
            name: "generic",
            mode: "subagent",
            description: "Child agent",
            tools: { include: ["read"] },
          },
        ],
      }),
    }),
    llmClient: {
      config: {
        provider: "fixture",
        model: "fixture",
        baseUrl,
        interfaceProvider: "openai-compatible",
        maxTokens: 128,
        modelProfiles: [{ model: "fixture", contextWindowTokens: 128_000 }],
      },
      provider: createOpenAICompatibleProvider({
        id: "fixture",
        apiKey: "test",
        baseUrl,
      }),
    },
  });
}

function textCompletion(text: string): Response {
  return completion({ content: text }, "stop");
}

function pauseAfterInputSelection(
  matches: (runId: string) => boolean = () => true,
): { reached: Promise<string>; resume(): void } {
  const prepared = deferred<string>();
  const resume = deferred();
  // Keep the selected inputs fixed while new inputs arrive, just as when the
  // step is preparing a slow context before it creates its assistant message.
  // eslint-disable-next-line @typescript-eslint/unbound-method
  const readInputs = DatabaseCurrentRunInputStore.prototype.getMessages;
  let firstStep = true;
  vi.spyOn(
    DatabaseCurrentRunInputStore.prototype,
    "getMessages",
  ).mockImplementation(async function (
    this: DatabaseCurrentRunInputStore,
    runId,
  ) {
    const inputs = await readInputs.call(this, runId);
    if (firstStep && matches(runId)) {
      firstStep = false;
      prepared.resolve(runId);
      await resume.promise;
    }
    return inputs;
  });
  return {
    reached: prepared.promise,
    resume: (): void => {
      resume.resolve();
    },
  };
}

function serve(
  respond: (messages: WireMessage[]) => Response | Promise<Response>,
): void {
  vi.stubGlobal("fetch", (_url: unknown, init: RequestInit) => {
    assert(typeof init.body === "string");
    const { messages } = JSON.parse(init.body) as { messages: WireMessage[] };
    return Promise.resolve(
      JSON.stringify(messages).includes("Write a short conversation title")
        ? textCompletion("Test conversation")
        : respond(messages),
    );
  });
}

it.each(["stop", "length"] as const)(
  "after %s, keeps accepted input order in the first delivered request, the next step and the reopened SQLite conversation",
  async (firstFinish) => {
    const directory = await mkdtemp(join(tmpdir(), "steer-history-"));
    vi.stubEnv("OHBABY_HOME", join(directory, "home"));
    const preparing = pauseAfterInputSelection();
    const secondStream = deferred();
    const finishSecondStream = deferred();
    const calls: WireMessage[][] = [];
    serve(async (messages) => {
      calls.push(messages);
      if (calls.length === 2) {
        secondStream.resolve();
        await finishSecondStream.promise;
      }
      return completion(
        { content: "reply-" + String(calls.length) },
        calls.length === 1 ? firstFinish : "stop",
      );
    });
    let client = open(directory);
    try {
      const start = await client.submitPromptAccepted(
        "start this conversation",
      );
      const { sessionId } = start;
      const runId = await preparing.reached;
      const steer = async (text: string): Promise<string> => {
        const queued = await client.submitPromptAccepted(text, { sessionId });
        const result = await client.steerQueuedPrompt({
          promptId: queued.promptId,
          expectedRunId: runId,
          clientRequestId: "steer-" + queued.promptId,
        });
        expect(result.status).toBe("steered");
        return queued.userMessageId;
      };
      const messageId = await steer("guidance during preparation");
      // This result was ready before the run. Its old ready time must not make
      // it precede either the user's steer or the step that could not see it.
      const origin = {
        kind: "background-task-result" as const,
        targetRunId: runId,
        inputId: "background-input",
        sourceId: "batch",
      };
      const inputs = new DatabaseCurrentRunInputStore({ db: getDatabase() });
      await inputs.acceptRuntimeInput({
        runId,
        sessionId,
        inputId: origin.inputId,
        source: origin.kind,
        sourceId: origin.sourceId,
        message: buildRuntimeInputMessage({
          messageId: "background-message",
          sessionId,
          agent: "main",
          createdAt: 1,
          origin,
          text: "finished background result",
        }),
      });
      preparing.resume();
      await secondStream.promise;
      await steer("guidance during streaming");
      finishSecondStream.resolve();
      const finished = await client.waitForPrompt(start.promptId);
      expect(
        finished.prompt.status,
        JSON.stringify(finished.prompt.error),
      ).toBe("succeeded");
      expect(calls).toHaveLength(3);
      expect(JSON.stringify(calls[0])).not.toMatch(
        /guidance during preparation|finished background result/,
      );
      const assistant = calls[1].findIndex(
        (entry) =>
          entry.role === "assistant" &&
          String(entry.content).endsWith("reply-1"),
      );
      expect(assistant).toBeGreaterThan(0);
      if (firstFinish === "length") {
        expect(calls[1][assistant + 1].role).toBe("user");
        expect(JSON.stringify(calls[1][assistant + 1].content)).toContain(
          "Continue directly",
        );
      }
      expect(
        calls[1].slice(assistant + (firstFinish === "length" ? 2 : 1)),
      ).toEqual([
        { role: "user", content: "guidance during preparation" },
        { role: "user", content: "finished background result" },
      ]);
      expect(calls[2].slice(-2)).toEqual([
        { role: "assistant", content: "reply-2" },
        { role: "user", content: "guidance during streaming" },
      ]);
      expect(calls[2].slice(0, calls[1].length)).toEqual(calls[1]);
      await client.dispose();
      closeDatabase();
      client = open(directory);
      await client.submitPromptAndWait("after reopening", { sessionId });
      expect(calls).toHaveLength(4);
      expect(calls[3].slice(0, calls[2].length)).toEqual(calls[2]);
      // Recreate a closed, pre-upgrade steer at its old acceptance time. Opening
      // and appending a new run must leave this historical ordering intact.
      getDatabase()
        .prepare(
          "UPDATE message SET created_at = 1, data = json_set(data, '$.time.created', 1) WHERE id = ?",
        )
        .run(messageId);
      await client.dispose();
      closeDatabase();
      client = open(directory);
      await client.submitPromptAndWait("resume legacy history", { sessionId });
      const legacy = calls[4];
      expect(legacy).toContainEqual({
        role: "user",
        content: "guidance during preparation",
      });
      expect(
        legacy.findIndex(
          (entry) => entry.content === "guidance during preparation",
        ),
      ).toBeLessThan(
        legacy.findIndex(
          (entry) =>
            entry.role === "assistant" &&
            String(entry.content).endsWith("reply-1"),
        ),
      );
      expect(
        getDatabase()
          .prepare("SELECT created_at FROM message WHERE id = ?")
          .get(messageId),
      ).toEqual({ created_at: 1 });
    } finally {
      preparing.resume();
      finishSecondStream.resolve();
      await client.dispose();
      closeDatabase();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  },
  15_000,
);

function toolCompletion(id: string, name: string, args: object): Response {
  return completion(
    {
      tool_calls: [
        {
          index: 0,
          id,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        },
      ],
    },
    "tool_calls",
  );
}

it("delivers each repeat reminder after the tool result and starts fresh after a steer or a new run", async () => {
  const directory = await mkdtemp(join(tmpdir(), "repeat-tool-history-"));
  const file = join(directory, "note.txt");
  await writeFile(file, "repeat fixture");
  vi.stubEnv("OHBABY_HOME", join(directory, "home"));
  const calls: WireMessage[][] = [];
  const secondRead = deferred();
  const resumeRead = deferred();
  let step = 0;
  let nextRun = false;
  serve(async (messages) => {
    calls.push(messages);
    step++;
    if (nextRun && step === 2) {
      secondRead.resolve();
      await resumeRead.promise;
    }
    if (step <= (nextRun ? 5 : 4)) {
      return toolCompletion("read-" + String(step), "read", {
        file_path: file,
      });
    }
    return textCompletion("read complete");
  });
  const client = open(directory);
  const reminders = (messages: WireMessage[]): WireMessage[] =>
    messages.filter(
      (message) =>
        message.role === "user" &&
        JSON.stringify(message.content).includes("with the same arguments"),
    );
  try {
    const first = await client.submitPromptAndWait(
      "read the fixture four times",
    );
    expect(first.prompt.status).toBe("succeeded");
    const sessionId = first.prompt.sessionId;
    expect(calls).toHaveLength(5);
    expect(reminders(calls[2])).toHaveLength(0);
    expect(
      reminders(calls[3]),
      JSON.stringify(calls[3].slice(-4)).slice(-2200),
    ).toHaveLength(1);
    expect(calls[3].at(-2)?.role).toBe("tool");
    expect(calls[3].at(-1)).toEqual(reminders(calls[3])[0]);
    expect(calls[4].slice(0, calls[3].length)).toEqual(calls[3]);
    expect(reminders(calls[4])).toHaveLength(1);
    const view = await client.getSessionView?.({ sessionId });
    expect(view?.session.messages.length).toBeGreaterThan(0);
    expect(JSON.stringify(view?.session.messages)).not.toContain(
      "with the same arguments",
    );
    const stored = getDatabase()
      .prepare<{
        anchor: string;
      }>(
        "SELECT json_extract(data, '$.metadata.anchorAssistantId') AS anchor FROM part WHERE json_extract(data, '$.metadata.reminderType') = 'repeat-tool'",
      )
      .all();
    expect(stored).toHaveLength(1);
    expect(
      getDatabase()
        .prepare("SELECT id FROM message WHERE role = 'assistant' AND id = ?")
        .get(stored[0].anchor),
    ).toBeDefined();

    step = 0;
    nextRun = true;
    const second = await client.submitPromptAccepted("repeat again", {
      sessionId,
    });
    await secondRead.promise;
    const queued = await client.submitPromptAccepted("changed instructions", {
      sessionId,
    });
    const running = (await client.getSnapshot()).runs.find(
      (run) => run.sessionId === sessionId && run.status.kind === "running",
    );
    assert(running);
    const steer = await client.steerQueuedPrompt({
      promptId: queued.promptId,
      expectedRunId: running.id,
      clientRequestId: "repeat-steer",
    });
    expect(steer.status).toBe("steered");
    resumeRead.resolve();
    expect((await client.waitForPrompt(second.promptId)).prompt.status).toBe(
      "succeeded",
    );
    expect(calls).toHaveLength(11);
    expect(calls[7]).toContainEqual({
      role: "user",
      content: "changed instructions",
    });
    // The first run's reminder stays in replay. A second appears only after
    // three calls made with the new instructions in the second run.
    for (const request of calls.slice(5, 10))
      expect(reminders(request)).toHaveLength(1);
    expect(reminders(calls[10])).toHaveLength(2);
    expect(calls[10].at(-1)).toEqual(reminders(calls[10])[1]);
  } finally {
    resumeRead.resolve();
    await client.dispose();
    closeDatabase();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
}, 15_000);

it("replays only the two continuation instructions after three incomplete tool calls", async () => {
  const directory = await mkdtemp(join(tmpdir(), "limited-tool-history-"));
  vi.stubEnv("OHBABY_HOME", join(directory, "home"));
  const calls: WireMessage[][] = [];
  serve((messages) => {
    calls.push(messages);
    return calls.length <= 3
      ? completion(
          {
            content: "cut " + String(calls.length),
            tool_calls: [
              {
                index: 0,
                id: "never-execute",
                type: "function",
                function: { name: "read", arguments: '{"file_path":' },
              },
            ],
          },
          "length",
        )
      : textCompletion("new task");
  });
  let client = open(directory);
  try {
    const first = await client.submitPromptAndWait("inspect a file");
    expect(first.prompt.error?.code).toBe("OUTPUT_LENGTH");
    await client.dispose();
    closeDatabase();
    client = open(directory);
    const next = await client.submitPromptAndWait("start again", {
      sessionId: first.prompt.sessionId,
    });
    expect(next.prompt.status).toBe("succeeded");
    expect(calls).toHaveLength(4);
    const replay = calls[3];
    const notes = replay.flatMap((m, i) =>
      m.role === "user" &&
      JSON.stringify(m.content).includes("were not executed")
        ? [i]
        : [],
    );
    expect(notes).toHaveLength(2);
    expect(String(replay[notes[0] - 1].content)).toContain("cut 1");
    expect(String(replay[notes[1] - 1].content)).toContain("cut 2");
    expect(String(replay.at(-2)?.content)).toContain("cut 3");
    expect(replay.every((m) => m.role !== "tool")).toBe(true);
  } finally {
    await client.dispose();
    closeDatabase();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
});

it.each(["active", "idle"] as const)(
  "delivers parent instructions to the child and its final result to an %s parent",
  async (parentState) => {
    const directory = await mkdtemp(join(tmpdir(), "subagent-steer-history-"));
    await writeFile(join(directory, "note.txt"), "child fixture");
    vi.stubEnv("OHBABY_HOME", join(directory, "home"));
    const child = pauseAfterInputSelection((runId) =>
      Boolean(
        getDatabase()
          .prepare(
            "SELECT 1 FROM run_ledger WHERE run_id = ? AND context_scope_id IS NOT NULL",
          )
          .get(runId),
      ),
    );
    const parentSent = deferred();
    const releaseParent = deferred();
    const childCalls: WireMessage[][] = [];
    const parentCalls: WireMessage[][] = [];
    serve(async (messages) => {
      if (JSON.stringify(messages).includes("You are a focused subagent")) {
        childCalls.push(messages);
        if (childCalls.length === 1)
          return parentState === "active"
            ? completion(
                {
                  content: "first child response",
                  tool_calls: [
                    {
                      index: 0,
                      id: "incomplete-read",
                      type: "function",
                      function: { name: "read", arguments: '{"file_path":' },
                    },
                  ],
                },
                "length",
              )
            : textCompletion("first child response");
        if (childCalls.length === 2)
          return toolCompletion("read-note", "read", {
            file_path: join(directory, "note.txt"),
          });
        return textCompletion("CHILD-FINAL-REPORT");
      }
      parentCalls.push(messages);
      if (parentCalls.length === 1)
        return toolCompletion("spawn", "agent", {
          action: "spawn",
          role: "generic",
          prompt: "inspect the workspace",
        });
      if (parentCalls.length === 2) {
        await child.reached;
        const spawnReceipt = messages.find((msg) => msg.role === "tool");
        const agentId = /agent_id: ([^\s\\"]+)/.exec(
          JSON.stringify(spawnReceipt?.content),
        )?.[1];
        assert(agentId, "real spawn tool returned the child id");
        return toolCompletion("instruct", "agent", {
          action: "send",
          agent_id: agentId,
          message: "specific child guidance",
        });
      }
      if (parentCalls.length === 3) {
        parentSent.resolve();
        if (parentState === "active") await releaseParent.promise;
      }
      return textCompletion("parent reply " + String(parentCalls.length));
    });
    const client = open(directory);
    try {
      const first = await client.submitPromptAccepted("delegate a task");
      await parentSent.promise;
      const db = getDatabase();
      const getResult = (): { status: string; delivery: string } | undefined =>
        db
          .prepare<{
            status: string;
            delivery: string;
          }>("SELECT status, delivery FROM subagent_execution")
          .get();
      if (parentState === "idle") {
        expect((await client.waitForPrompt(first.promptId)).prompt.status).toBe(
          "succeeded",
        );
      } else {
        const queued = await client.submitPromptAccepted(
          "guidance for active parent",
          { sessionId: first.sessionId },
        );
        const run = (await client.getSnapshot()).runs.find(
          (entry) =>
            entry.status.kind === "running" &&
            entry.sessionId === first.sessionId,
        );
        assert(run);
        expect(
          (
            await client.steerQueuedPrompt({
              promptId: queued.promptId,
              expectedRunId: run.id,
              clientRequestId: "active-parent-steer",
            })
          ).status,
        ).toBe("steered");
      }
      child.resume();
      await vi.waitFor(
        () => {
          expect(getResult()?.status).toBe("completed");
        },
        { timeout: 5000 },
      );
      releaseParent.resolve();
      await vi.waitFor(
        () => {
          expect(JSON.parse(getResult()?.delivery ?? "{}")).toMatchObject({
            state: "processed",
          });
        },
        { timeout: 5000 },
      );
      expect(childCalls).toHaveLength(3);
      expect(JSON.stringify(childCalls[0])).not.toContain(
        "specific child guidance",
      );
      const childText = childCalls[1].at(parentState === "active" ? -3 : -2);
      expect(childText?.role).toBe("assistant");
      expect(childText?.content).toContain("first child response");
      if (parentState === "active") {
        expect(JSON.stringify(childCalls[1].at(-2)?.content)).toContain(
          "not executed",
        );
        expect(JSON.stringify(childCalls[1])).not.toContain("incomplete-read");
      }
      expect(JSON.stringify(childCalls[1].at(-1))).toContain(
        "specific child guidance",
      );
      expect(childCalls[2].slice(0, childCalls[1].length)).toEqual(
        childCalls[1],
      );
      expect(parentCalls).toHaveLength(4);
      expect(JSON.stringify(parentCalls[2])).not.toContain(
        "CHILD-FINAL-REPORT",
      );
      const delivered = parentCalls[3];
      const reportIndex = delivered.findIndex((msg) =>
        JSON.stringify(msg.content).includes("CHILD-FINAL-REPORT"),
      );
      expect(reportIndex).toBeGreaterThan(0);
      if (parentState === "active") {
        expect(delivered[reportIndex - 1]).toEqual({
          role: "user",
          content: "guidance for active parent",
        });
        expect(JSON.stringify(childCalls)).not.toContain(
          "guidance for active parent",
        );
      }
      const target = db
        .prepare<{
          run_id: string;
        }>(
          "SELECT run_id FROM current_run_input WHERE source = 'subagent-result'",
        )
        .get();
      assert(target);
      const original = (await client.waitForPrompt(first.promptId)).prompt;
      expect(target.run_id === original.runId).toBe(parentState === "active");
    } finally {
      child.resume();
      releaseParent.resolve();
      await client.dispose();
      closeDatabase();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  },
  15_000,
);

it("automatically steers a user message into the next step of the current Goal run", async () => {
  const directory = await mkdtemp(join(tmpdir(), "goal-steer-history-"));
  vi.stubEnv("OHBABY_HOME", join(directory, "home"));
  const preparing = pauseAfterInputSelection();
  const calls: WireMessage[][] = [];
  serve((messages) => {
    calls.push(messages);
    if (calls.length === 2)
      return toolCompletion("finish-goal", "UpdateGoal", {
        status: "complete",
      });
    return textCompletion("goal step " + String(calls.length));
  });
  const client = open(directory);
  try {
    const { id: sessionId } = await client.createSession();
    const objective = "test automatic steering";
    await client.executeCommand({
      argv: [objective],
      clientInvocationId: "create-goal",
      commandId: "goal",
      path: ["goal"],
      raw: "/goal " + objective,
      rawArgs: objective,
      sessionId,
      surface: "tui",
    });
    const runId = await preparing.reached;
    const receipt = await client.submitPromptAccepted(
      "guidance during goal preparation",
      { sessionId },
    );
    expect(receipt).toMatchObject({
      status: "steered",
      steer: { status: "steered", receipt: { acceptedTargetRunId: runId } },
    });
    preparing.resume();
    await vi.waitFor(
      () => {
        expect(calls).toHaveLength(3);
      },
      { timeout: 5000 },
    );
    expect(JSON.stringify(calls[0])).not.toContain(
      "guidance during goal preparation",
    );
    expect(calls[1].slice(-2)).toEqual([
      { role: "assistant", content: "goal step 1" },
      { role: "user", content: "guidance during goal preparation" },
    ]);
    expect(calls[2].slice(0, calls[1].length)).toEqual(calls[1]);
  } finally {
    preparing.resume();
    await client.dispose();
    closeDatabase();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
}, 15_000);

it("interrupts a blocking task output wait and keeps its result before the user steer", async () => {
  const directory = await mkdtemp(join(tmpdir(), "task-steer-history-"));
  vi.stubEnv("OHBABY_HOME", join(directory, "home"));
  const calls: WireMessage[][] = [];
  serve((messages) => {
    calls.push(messages);
    if (calls.length === 1)
      return toolCompletion("start-job", "bash", {
        command: 'node -e "setTimeout(function () {}, 30000)"',
        description: "Hold a job open for the steer",
        run_in_background: true,
      });
    if (calls.length === 2) {
      const job = getDatabase()
        .prepare<{ job_id: string }>("SELECT job_id FROM shell_job")
        .get();
      assert(job, "bash started the background job");
      return toolCompletion("wait-for-job", "task", {
        action: "output",
        job_id: job.job_id,
        block: true,
        wait_ms: 20_000,
      });
    }
    return textCompletion("wait interrupted");
  });
  const subscriptions = vi.spyOn(
    DatabaseCurrentRunInputStore.prototype,
    "subscribe",
  );
  const client = open(directory);
  try {
    const { id: sessionId } = await client.createSession();
    await client.setPermission({ sessionId, level: "full-access" });
    const start = await client.submitPromptAccepted(
      "wait for a background job",
      { sessionId },
    );
    await vi.waitFor(
      () => {
        expect(calls).toHaveLength(2);
        expect(subscriptions.mock.calls.length).toBeGreaterThan(0);
      },
      { timeout: 5000 },
    );
    const runId = subscriptions.mock.calls.at(-1)?.[0];
    assert(runId);
    const queued = await client.submitPromptAccepted("interrupt the wait", {
      sessionId,
    });
    expect(
      (
        await client.steerQueuedPrompt({
          promptId: queued.promptId,
          expectedRunId: runId,
          clientRequestId: "steer-wait",
        })
      ).status,
    ).toBe("steered");
    const done = await client.waitForPrompt(start.promptId);
    expect(done.prompt.status, JSON.stringify(done.prompt.error)).toBe(
      "succeeded",
    );
    expect(calls).toHaveLength(3);
    expect(JSON.stringify(calls[2].at(-2))).toContain(
      "Read wait interrupted by new user input",
    );
    expect(calls[2].at(-1)).toEqual({
      role: "user",
      content: "interrupt the wait",
    });
    const next = await client.submitPromptAndWait("check replay", {
      sessionId,
    });
    expect(next.prompt.status).toBe("succeeded");
    expect(calls[3].slice(0, calls[2].length)).toEqual(calls[2]);
  } finally {
    await client.dispose();
    closeDatabase();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await rm(directory, { recursive: true, force: true });
  }
}, 15_000);

it.each(["before", "after"] as const)(
  "stops %s durable admission without launching a provider request for the steer",
  async (when) => {
    const directory = await mkdtemp(join(tmpdir(), "steer-admission-stop-"));
    vi.stubEnv("OHBABY_HOME", join(directory, "home"));
    const preparing = pauseAfterInputSelection();
    const reached = deferred();
    const resume = deferred();
    // eslint-disable-next-line @typescript-eslint/unbound-method
    const admit = DatabaseCurrentRunInputStore.prototype.admitRequestAttempt;
    vi.spyOn(
      DatabaseCurrentRunInputStore.prototype,
      "admitRequestAttempt",
    ).mockImplementation(async function (
      this: DatabaseCurrentRunInputStore,
      request,
      signal,
    ) {
      if (!request.inputIds?.length) return admit.call(this, request, signal);
      if (when === "after") await admit.call(this, request, signal);
      reached.resolve();
      await resume.promise;
      if (when === "before") await admit.call(this, request, signal);
    });
    const calls: WireMessage[][] = [];
    serve((messages) => {
      calls.push(messages);
      return textCompletion("first answer");
    });
    const client = open(directory);
    try {
      const start = await client.submitPromptAccepted("start");
      const { sessionId } = start;
      const runId = await preparing.reached;
      const queued = await client.submitPromptAccepted(
        "instruction at the boundary",
        { sessionId },
      );
      const receipt = await client.steerQueuedPrompt({
        promptId: queued.promptId,
        expectedRunId: runId,
        clientRequestId: "stop-steer",
      });
      assert(receipt.status === "steered");
      const db = getDatabase();
      const row = (): { created_at: number } | undefined =>
        db
          .prepare<{
            created_at: number;
          }>("SELECT created_at FROM message WHERE id=?")
          .get(queued.userMessageId);
      const accepted = row()?.created_at;
      preparing.resume();
      await reached.promise;
      const positioned = row()?.created_at;
      expect(calls).toHaveLength(1);
      const stop = client.abortRun(runId);
      await stop;
      resume.resolve();
      expect((await client.waitForPrompt(start.promptId)).prompt.status).toBe(
        "interrupted",
      );
      expect(calls).toHaveLength(1);
      expect(JSON.stringify(calls[0])).not.toContain(
        "instruction at the boundary",
      );
      const inputs = new DatabaseCurrentRunInputStore({ db });
      const record = await inputs.getInput(receipt.receipt.inputId);
      expect(record?.processedRequestId).toBeUndefined();
      const attempted = when === "after";
      if (attempted) {
        expect(record?.firstAttemptRequestId).toBeTruthy();
        expect(positioned).toBeGreaterThan(accepted ?? 0);
      } else {
        expect(record?.firstAttemptRequestId).toBeUndefined();
        expect(positioned).toEqual(accepted);
      }
      const view = await client.getSessionView?.({ sessionId });
      expect(view?.session.unconsumedSteers).toContainEqual(
        expect.objectContaining({
          inputId: receipt.receipt.inputId,
          state: attempted ? "unconfirmed" : "unconsumed",
        }),
      );
      await client.submitPromptAndWait("a later run", { sessionId });
      expect(
        calls[1].some((m) => m.content === "instruction at the boundary"),
      ).toBe(attempted);
    } finally {
      preparing.resume();
      resume.resolve();
      await client.dispose();
      closeDatabase();
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      await rm(directory, { recursive: true, force: true });
    }
  },
  15_000,
);
