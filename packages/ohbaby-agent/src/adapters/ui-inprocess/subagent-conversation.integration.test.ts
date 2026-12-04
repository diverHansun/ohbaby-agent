import { InMemorySubagentInstanceStore } from "../../agents/subagents/in-memory-store.js";
import { createSubagentMonitor } from "../../agents/subagents/monitor.js";
import { describe, expect, it, vi } from "vitest";
import { createBus } from "../../bus/index.js";
import {
  buildRuntimeInputMessage,
  createInMemoryMessageStore,
  createMessageManager,
} from "../../core/message/index.js";
import { InMemorySubagentExecutionStore } from "../../agents/subagents/execution-store.js";
import { SourceSessionProjection } from "../ui-state/source-session-projection.js";
import { SubagentConversationProjection } from "./subagent-conversation.js";
import { InMemoryCurrentRunInputStore } from "../../runtime/prompt-scheduler/current-run-inputs.js";
import { InMemoryPromptSubmissionStore } from "../../runtime/prompt-scheduler/in-memory-store.js";
import { createInMemoryRunLedger } from "../../runtime/run-ledger/index.js";
import type { UiEvent } from "ohbaby-sdk";

function required(value: string | undefined): string {
  if (!value) throw new Error("Expected reserved user message ID");
  return value;
}

function fixture() {
  const messages = createMessageManager({
    bus: createBus(),
    store: createInMemoryMessageStore(),
  });
  const ledger = createInMemoryRunLedger();
  const inputs = new InMemoryCurrentRunInputStore({
    messageManager: messages,
    runLedger: ledger,
    promptStore: new InMemoryPromptSubmissionStore(),
  });
  const executions = new InMemorySubagentExecutionStore();
  const instances = new InMemorySubagentInstanceStore();
  const events: UiEvent[] = [];
  const source = new SourceSessionProjection({
    runtimeEpoch: "epoch",
    messageManager: messages,
    inputs: (): typeof inputs => inputs,
    metadata: (id) =>
      Promise.resolve({
        id,
        title: id,
        createdAt: new Date(0).toISOString(),
        updatedAt: new Date(0).toISOString(),
      }),
    currentRuns: (): Promise<[]> => Promise.resolve([]),
    runsByIds: (): Promise<[]> => Promise.resolve([]),
    prompts: () => Promise.resolve([]),
    publish: () => undefined,
  });
  const conversations = new SubagentConversationProjection({
    runtimeEpoch: "epoch",
    executions,
    instances,
    messages,
    source,
    publish: (event) => {
      events.push(event);
    },
    validateRoot: (id) => {
      return id === "root"
        ? Promise.resolve()
        : Promise.reject(new Error("Wrong root"));
    },
    runs: () => Promise.resolve([]),
  });
  async function createInstance(subagentId: string): Promise<void> {
    if (await instances.get({ parentSessionId: "root", subagentId })) return;
    await instances.create({
      subagentId,
      parentSessionId: "root",
      sessionId: "shared-child",
      contextScopeId: subagentId,
      role: "explore",
      initialPrompt: "Task",
      status: "running",
      pendingQueue: [],
      createdAt: 1,
      updatedAt: 1,
      name:
        subagentId === "a"
          ? "Researcher\nalpha"
          : subagentId === "long"
            ? "Researcher ".repeat(20)
            : undefined,
      description: subagentId === "b" ? "First task B" : undefined,
    });
  }
  async function accept(id: string, subagentId = "a") {
    await createInstance(subagentId);
    const { record } = await executions.accept({
      executionId: id,
      requestId: id,
      requesterRunId: "root-run",
      requesterScopeId: "primary",
      rootSessionId: "root",
      rootRunId: "root-run",
      parentSessionId: "root",
      subagentId,
      mode: "background",
      prompt: `Prompt ${id}`,
      createdAt: 1,
    });
    await executions.bindChild(
      record,
      { sessionId: "shared-child", contextScopeId: subagentId },
      2,
    );
    return record;
  }
  return {
    messages,
    instances,
    executions,
    events,
    source,
    conversations,
    accept,
    createInstance,
    inputs,
    ledger,
  };
}

describe("continuous subagent live projection", () => {
  it("shows a message from the parent together with the first child request carrying it", async () => {
    const f = fixture();
    const runId = "child-run",
      sessionId = "shared-child",
      contextScopeId = "a";
    const query = { rootSessionId: "root", subagentId: contextScopeId };
    try {
      const execution = await f.accept("delegation");
      await f.executions.start(execution, runId, 3);
      await f.ledger.createPending({
        sessionId,
        contextScopeId,
        runId,
        triggerSource: "subagent",
      });
      await f.ledger.markRunning(runId);
      await f.conversations.retain({ ...query, watchId: "watch" });
      f.inputs.setRequestCommitObserver((batch) => {
        void f.source.owner.run(sessionId, () =>
          f.source.commitRequestMessages(batch),
        );
      });
      await f.inputs.acceptRuntimeInput({
        sessionId,
        contextScopeId,
        runId,
        inputId: "insert",
        source: "subagent-message",
        sourceId: "send",
        message: buildRuntimeInputMessage({
          messageId: "instruction",
          sessionId,
          contextScopeId,
          agent: "child",
          createdAt: 11,
          origin: {
            kind: "subagent-message",
            inputId: "insert",
            targetRunId: runId,
            sourceId: "send",
          },
          text: "Follow up",
        }),
      });
      await f.messages.createMessage({
        id: "reply",
        role: "assistant",
        agent: "child",
        sessionId,
        contextScopeId,
        runId,
        modelRequests: [],
      });
      const before = await f.conversations.read(query);
      expect(before.messages.map((m) => m.id)).toEqual([
        execution.childUserMessageId,
      ]);
      expect(before.view.session.messages.map((m) => m.id)).toEqual([
        execution.childUserMessageId,
      ]);
      await f.inputs.admitRequestAttempt({
        requestId: "req",
        messageId: "reply",
        runId,
        step: 1,
        attempt: 1,
        purpose: "agent-step",
        startedAt: 12,
        outcome: "running",
        inputIds: ["insert"],
      });
      await vi.waitFor(async () => {
        const view = await f.conversations.read(query);
        expect(view.messages.map((m) => m.id)).toEqual([
          execution.childUserMessageId,
          "instruction",
          "reply",
        ]);
        expect(view.view.session.messages.map((m) => m.id)).toEqual(
          view.messages.map((m) => m.id),
        );
        expect(view.messages[1]).toMatchObject({
          role: "system",
          runtimeInputKind: "subagent-message",
        });
      });
      expect(
        f.events.some(
          (event) =>
            event.type === "subagent.conversation.changed" &&
            event.change.messages?.some(
              (message) => message.id === "instruction",
            ) &&
            event.change.messages.some((message) => message.id === "reply"),
        ),
      ).toBe(true);
    } finally {
      f.conversations.dispose();
      f.source.reasoning.dispose();
      f.source.owner.dispose();
    }
  });

  it("opens an empty pending instance and follows its first execution without exposing the parent", async () => {
    const f = fixture();
    const query = { rootSessionId: "root", subagentId: "a" };
    await f.createInstance("a");
    await f.instances.update("a", { status: "pending" });
    try {
      const pending = await f.conversations.read(query);
      expect(pending.messages).toEqual([]);
      expect(pending.executions).toEqual([]);
      expect(pending.view.runs).toEqual([]);
      expect(pending.displayName).toBe("Researcher alpha");
      await f.conversations.retain({ ...query, watchId: "pending-watch" });
      await f.accept("first");
      const started = await f.conversations.read(query);
      expect(started.executions).toMatchObject([{ executionId: "first" }]);
      expect(started.messages.map((message) => message.role)).toEqual(["user"]);
      await expect(
        f.conversations.read({ ...query, subagentId: "missing" }),
      ).rejects.toMatchObject({ code: "SUBAGENT_NOT_FOUND" });
      await f.instances.update("a", { closedAt: 4 });
      await expect(f.conversations.read(query)).rejects.toMatchObject({
        code: "SUBAGENT_CLOSED",
      });
    } finally {
      f.conversations.dispose();
      f.source.reasoning.dispose();
      f.source.owner.dispose();
    }
  });

  it.each(["running", "completed"] as const)(
    "closes a %s instance without requiring another execution event and preserves monitor history",
    async (status) => {
      const f = fixture();
      const execution = await f.accept("a1");
      await f.executions.start(execution, "run-a", 2);
      if (status === "completed")
        await f.executions.finish(execution, {
          status,
          output: "Saved result",
          completedAt: 3,
        });
      const input = { rootSessionId: "root", subagentId: "a" };
      await f.conversations.retain({ ...input, watchId: "watch" });
      f.events.length = 0;
      await f.instances.update("a", { closedAt: 4, updatedAt: 4 });
      expect(f.events).toMatchObject([
        {
          type: "subagent.conversation.unavailable",
          code: "SUBAGENT_CLOSED",
          subagentId: "a",
        },
      ]);
      await expect(f.conversations.read(input)).rejects.toMatchObject({
        code: "SUBAGENT_CLOSED",
      });
      await expect(
        f.conversations.retain({ ...input, watchId: "later" }),
      ).rejects.toMatchObject({ code: "SUBAGENT_CLOSED" });
      const monitor = createSubagentMonitor({
        instances: f.instances,
        executions: f.executions,
        messages: f.messages,
      });
      expect(
        (await monitor({ parentSessionId: "root", subagentIds: ["a"] }))
          .targets[0].error,
      ).toBeUndefined();
      f.events.length = 0;
      await f.accept("a2");
      await f.source.owner.runControl("shared-child", () => Promise.resolve());
      expect(f.events).toEqual([]);
      f.conversations.dispose();
      f.source.reasoning.dispose();
      f.source.owner.dispose();
    },
  );

  it("rejects a close that arrives while an existing conversation read is awaiting history", async () => {
    const f = fixture();
    const execution = await f.accept("a1");
    await f.executions.start(execution, "run-a", 2);
    const input = { rootSessionId: "root", subagentId: "a" };
    await f.conversations.read(input);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const original = f.messages.listPageByRun.bind(f.messages);
    vi.spyOn(f.messages, "listPageByRun").mockImplementationOnce(
      async (...args) => {
        entered();
        await gate;
        return original(...args);
      },
    );
    const reading = f.conversations.read(input);
    const rejected = expect(reading).rejects.toMatchObject({
      code: "SUBAGENT_CLOSED",
    });
    await started;
    await f.instances.update("a", { closedAt: 4, updatedAt: 4 });
    release();
    await rejected;
    f.conversations.dispose();
    f.source.reasoning.dispose();
    f.source.owner.dispose();
  });
  it("uses stable instance names for different anchors sharing one physical session", async () => {
    const f = fixture();
    await f.accept("a1");
    await f.accept("a2");
    await f.accept("b1", "b");
    const read = (
      subagentId: string,
      anchorExecutionId: string,
    ): ReturnType<SubagentConversationProjection["read"]> =>
      f.conversations.read({
        rootSessionId: "root",
        subagentId,
        anchorExecutionId,
      });
    expect((await read("a", "a1")).displayName).toBe("Researcher alpha");
    expect((await read("a", "a2")).displayName).toBe("Researcher alpha");
    expect((await read("b", "b1")).displayName).toBe("First task B");
    await f.conversations.retain({
      rootSessionId: "root",
      subagentId: "a",
      watchId: "watch",
    });
    await f.conversations.release({
      rootSessionId: "root",
      subagentId: "a",
      watchId: "watch",
    });
    expect((await read("a", "a1")).displayName).toBe("Researcher alpha");
    await f.accept("missing", "missing");
    expect((await read("missing", "missing")).displayName).toBe("Subagent");
    await f.accept("long", "long");
    const longName = (await read("long", "long")).displayName;
    expect(longName?.length).toBeLessThanOrEqual(80);
    expect(longName).toMatch(/^Researcher .*\.\.\.$/u);
    f.conversations.dispose();
  });

  it("exposes stored output only for the selected execution without a child run", async () => {
    const f = fixture();
    const a = await f.accept("stored-a");
    const b = await f.accept("stored-b", "b");
    await f.executions.finish(a, {
      status: "completed",
      output: "Stored answer A",
      completedAt: 3,
    });
    await f.executions.finish(b, {
      status: "completed",
      output: "Private answer B",
      completedAt: 3,
    });
    const selected = await f.conversations.read({
      rootSessionId: "root",
      subagentId: "a",
      anchorExecutionId: a.executionId,
    });
    expect(selected.storedResult).toBe("Stored answer A");
    expect(JSON.stringify(selected)).not.toContain("Private answer B");
    const latest = await f.conversations.read({
      rootSessionId: "root",
      subagentId: "a",
    });
    expect(latest.storedResult).toBeUndefined();
    f.conversations.dispose();
  });

  it("keeps accepted prompts display-only, streams scoped messages and reasoning", async () => {
    const f = fixture();
    const a = await f.accept("a1");
    await f.executions.start(a, "run-a", 3);
    await f.accept("b1", "b");
    const first = await f.conversations.read({
      rootSessionId: "root",
      subagentId: "a",
      anchorExecutionId: "a1",
    });
    expect(first.messages.map((m) => m.id)).toContain(a.childUserMessageId);
    expect(
      await f.messages.listByIds("shared-child", [
        required(a.childUserMessageId),
      ]),
    ).toEqual([]);
    await f.messages.createMessage({
      id: "assistant-a",
      sessionId: "shared-child",
      contextScopeId: "a",
      runId: "run-a",
      role: "assistant",
      agent: "explore",
    });
    const part = await f.messages.appendPart("assistant-a", {
      type: "text",
      text: "first",
    });
    await f.messages.createMessage({
      id: "assistant-b",
      sessionId: "shared-child",
      contextScopeId: "b",
      runId: "run-b",
      role: "assistant",
      agent: "explore",
    });
    await f.messages.appendPart("assistant-b", {
      type: "text",
      text: "PRIVATE B",
    });
    await f.source.reasoning.update(
      {
        sessionId: "shared-child",
        contextScopeId: "a",
        runId: "run-a",
        messageId: "assistant-a",
        partId: "reason-a",
      },
      "thinking now",
    );
    await f.messages.updatePart(part.id, { text: "first second" });
    const last = await f.conversations.read({
      rootSessionId: "root",
      subagentId: "a",
    });
    expect(
      last.view.session.messages.find((m) => m.id === "assistant-a")?.parts,
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "text", text: "first second" }),
        expect.objectContaining({ type: "reasoning", text: "thinking now" }),
      ]),
    );
    expect(JSON.stringify(last)).not.toContain("PRIVATE B");
    expect(last.view.version.sessionRevision).toBeGreaterThan(
      first.view.version.sessionRevision,
    );
    expect(
      f.events.some((e) => e.type === "subagent.conversation.changed"),
    ).toBe(true);
    f.conversations.dispose();
    f.source.reasoning.dispose();
    f.source.owner.dispose();
  });

  it("retains queued parent identity when the real message starts and rejects foreign anchors", async () => {
    const f = fixture();
    const a = await f.accept("a1");
    const before = await f.conversations.read({
      rootSessionId: "root",
      subagentId: "a",
    });
    await f.executions.start(a, "run-a", 4);
    await f.messages.createMessage({
      id: required(a.childUserMessageId),
      sessionId: "shared-child",
      contextScopeId: "a",
      role: "user",
      agent: "explore",
    });
    await f.messages.appendPart(required(a.childUserMessageId), {
      type: "text",
      text: "Prompt a1",
    });
    const after = await f.conversations.read({
      rootSessionId: "root",
      subagentId: "a",
    });
    expect(before.messages[0]?.id).toBe(after.messages[0]?.id);
    expect(
      after.messages.filter((m) => m.id === a.childUserMessageId),
    ).toHaveLength(1);
    await f.accept("b1", "b");
    await expect(
      f.conversations.read({
        rootSessionId: "root",
        subagentId: "a",
        anchorExecutionId: "b1",
      }),
    ).rejects.toThrow();
    await expect(
      f.conversations.read({ rootSessionId: "other", subagentId: "a" }),
    ).rejects.toThrow();
    f.conversations.dispose();
    f.source.reasoning.dispose();
    f.source.owner.dispose();
  });
  it("publishes only changed execution metadata and keeps an empty real prompt visible", async () => {
    const f = fixture();
    const a = await f.accept("a1");
    await f.conversations.retain({
      rootSessionId: "root",
      subagentId: "a",
      watchId: "watch-a",
    });
    f.events.length = 0;
    const a2 = await f.accept("a2");
    await f.conversations.read({ rootSessionId: "root", subagentId: "a" });
    const accepted = f.events.filter(
      (e) => e.type === "subagent.conversation.changed",
    );
    expect(
      accepted.some((e) => e.executions?.some((r) => r.executionId === "a2")),
    ).toBe(true);
    expect(accepted.every((e) => (e.executions?.length ?? 0) <= 1)).toBe(true);
    await f.executions.start(a, "run-a", 4);
    await f.messages.createMessage({
      id: required(a.childUserMessageId),
      sessionId: "shared-child",
      contextScopeId: "a",
      role: "user",
      agent: "explore",
    });
    const snapshot = await f.conversations.read({
      rootSessionId: "root",
      subagentId: "a",
      anchorExecutionId: "a1",
    });
    expect(
      snapshot.messages.find((m) => m.id === a.childUserMessageId)?.parts,
    ).toEqual(
      expect.arrayContaining([expect.objectContaining({ text: "Prompt a1" })]),
    );
    f.events.length = 0;
    await f.messages.appendPart(required(a.childUserMessageId), {
      type: "text",
      text: "Prompt a1",
    });
    await f.conversations.read({ rootSessionId: "root", subagentId: "a" });
    expect(
      f.events
        .filter((e) => e.type === "subagent.conversation.changed")
        .every((e) => e.executions === undefined),
    ).toBe(true);
    expect(a2.childUserMessageId).not.toBe(a.childUserMessageId);
    f.conversations.dispose();
    f.source.reasoning.dispose();
    f.source.owner.dispose();
  });

  it("releases only the matching watch and stops projecting after the last viewer closes", async () => {
    const f = fixture();
    const a = await f.accept("a1");
    await f.conversations.retain({
      rootSessionId: "root",
      subagentId: "a",
      watchId: "old",
    });
    await f.conversations.retain({
      rootSessionId: "root",
      subagentId: "a",
      watchId: "new",
    });
    await f.conversations.release({
      rootSessionId: "root",
      subagentId: "a",
      watchId: "old",
    });
    f.events.length = 0;
    await f.executions.start(a, "run-a", 4);
    await f.conversations.read({ rootSessionId: "root", subagentId: "a" });
    expect(
      f.events.some((e) => e.type === "subagent.conversation.changed"),
    ).toBe(true);
    await f.conversations.release({
      rootSessionId: "root",
      subagentId: "a",
      watchId: "new",
    });
    f.events.length = 0;
    await f.accept("a2");
    await f.source.owner.runControl("shared-child", () =>
      Promise.resolve(undefined),
    );
    expect(f.events).toEqual([]);
    f.conversations.dispose();
    f.source.reasoning.dispose();
    f.source.owner.dispose();
  });
  it("never treats the root as a transcript source while a new child is unbound", async () => {
    const f = fixture();
    await f.createInstance("new");
    await f.executions.accept({
      executionId: "unbound",
      requestId: "unbound",
      requesterRunId: "root-run",
      requesterScopeId: "primary",
      rootSessionId: "root",
      rootRunId: "root-run",
      parentSessionId: "root",
      subagentId: "new",
      mode: "background",
      prompt: "Queued child prompt",
      createdAt: 1,
    });
    await f.conversations.retain({
      rootSessionId: "root",
      subagentId: "new",
      watchId: "unbound-watch",
    });
    await f.messages.createMessage({
      id: "root-answer",
      sessionId: "root",
      role: "assistant",
      agent: "primary",
    });
    await f.messages.appendPart("root-answer", {
      type: "text",
      text: "ROOT_ONLY_TEXT",
    });
    const child = await f.conversations.read({
      rootSessionId: "root",
      subagentId: "new",
    });
    expect(JSON.stringify(child)).not.toContain("ROOT_ONLY_TEXT");
    expect(child.messages).toHaveLength(1);
    expect(child.view.session.messages).toHaveLength(1);
    f.conversations.dispose();
    f.source.reasoning.dispose();
    f.source.owner.dispose();
  });
});
