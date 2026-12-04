import { describe, expect, it } from "vitest";
import { createBus } from "../../bus/index.js";
import type { BusEventPayload } from "../../bus/index.js";
import { createMessageManager, Message } from "./index.js";
import { createInMemoryMessageStore } from "./store.js";
import type { MessageIdGenerator, MessageStore } from "./types.js";

describe("MessageManager", () => {
  it("holds mutations behind the application commit queue and isolates projection failures", async () => {
    const store = createInMemoryMessageStore();
    const bus = createBus();
    const manager = createMessageManager({ store, bus });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const timeline: string[] = [];
    manager.setCommitCoordinator({
      async run(_sessionId, operation) {
        await gate;
        return operation();
      },
      onCommitted(change) {
        timeline.push(`projection:${change.messages?.[0]?.runId ?? "unknown"}`);
        throw new Error("projection failed");
      },
      onProjectionError(sessionId) {
        timeline.push(`unhealthy:${sessionId}`);
      },
    });
    bus.subscribe(Message.Event.Updated, () => {
      timeline.push("notification");
    });
    const creating = manager.createMessage({
      id: "queued",
      sessionId: "session_1",
      role: "assistant",
      agent: "default",
      runId: "real-run",
    });
    await Promise.resolve();
    expect(await store.getMessage("queued")).toBeUndefined();
    release();
    await expect(creating).resolves.toMatchObject({
      id: "queued",
      runId: "real-run",
    });
    expect(timeline).toEqual([
      "projection:real-run",
      "unhealthy:session_1",
      "notification",
    ]);
    timeline.length = 0;
    await manager.saveReasoningPart({
      messageId: "queued",
      partId: "reasoning",
      text: "display only",
      endReason: "normal",
    });
    expect(timeline).toEqual([]);
    expect(
      (await manager.listPageByRun("session_1", "real-run")).messages[0]?.parts,
    ).toMatchObject([{ id: "reasoning", endReason: "normal" }]);
    await expect(manager.toModelMessages("session_1")).resolves.toEqual([]);
  });

  it("preserves source run and context identity in bus payloads", async () => {
    const bus = createBus();
    const manager = createMessageManager({
      bus,
      store: createInMemoryMessageStore(),
    });
    const events: unknown[] = [];
    bus.subscribe(Message.Event.Updated, (payload) => {
      events.push(payload.info);
    });
    bus.subscribe(Message.Event.PartUpdated, (payload) => {
      events.push(payload.part);
    });
    const message = await manager.createMessage({
      sessionId: "s",
      role: "assistant",
      agent: "a",
      runId: "r",
      contextScopeId: "scope",
    });
    await manager.appendPart(message.id, {
      type: "reasoning",
      text: "old explicit append",
      endReason: "interrupted",
    });
    expect(events).toMatchObject([
      { runId: "r", contextScopeId: "scope" },
      { endReason: "interrupted", contextScopeId: "scope" },
    ]);
  });

  it("distinguishes newly created message identities from updates and compaction summaries", async () => {
    const changes: { created: readonly string[] | undefined; ids: string[] }[] =
      [];
    const manager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
      commitCoordinator: {
        run: (_session, operation) => operation(),
        onCommitted(change) {
          changes.push({
            created: change.createdMessageIds,
            ids: change.messages?.map((message) => message.id) ?? [],
          });
        },
        onProjectionError(_session, error) {
          throw error;
        },
      },
    });
    const message = await manager.createMessage({
      sessionId: "session",
      role: "assistant",
      agent: "default",
    });
    await manager.updateMessage(message.id, { finish: "stop" });
    await manager.commitCompaction({
      sessionId: "session",
      compactedAt: 100,
      expectedParts: [],
      summary: { agent: "summary", text: "context" },
    });
    expect(changes).toEqual([
      { created: ["message_1"], ids: ["message_1"] },
      { created: undefined, ids: ["message_1"] },
      { created: ["message_2"], ids: ["message_2"] },
    ]);
  });

  it("rejects malformed message event payloads at runtime", () => {
    const bus = createBus();
    const invalidPayload = {
      info: {
        id: "message_bad",
        role: "assistant",
      },
    } as unknown as BusEventPayload<typeof Message.Event.Updated>;

    expect(() => {
      bus.publish(Message.Event.Updated, invalidPayload);
    }).toThrow();
  });

  it("creates messages, persists them, and publishes message update events", async () => {
    const bus = createBus();
    const store = createInMemoryMessageStore();
    const manager = createMessageManager({
      bus,
      store,
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });
    const events: unknown[] = [];
    bus.subscribe(Message.Event.Updated, (payload) => {
      events.push(payload);
    });

    const message = await manager.createMessage({
      sessionId: "session_1",
      role: "user",
      agent: "default",
    });

    expect(message).toMatchObject({
      id: "message_1",
      sessionId: "session_1",
      role: "user",
      agent: "default",
      time: { created: 1_700_000_000_000 },
    });
    await expect(manager.listBySession("session_1")).resolves.toMatchObject([
      { info: { id: "message_1" }, parts: [] },
    ]);
    expect(events).toEqual([{ info: message }]);
  });

  it("uses a preallocated message id without consuming a generated id", async () => {
    const manager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });

    const reserved = await manager.createMessage({
      agent: "default",
      id: "message_reserved",
      role: "user",
      sessionId: "session_1",
    });
    const generated = await manager.createMessage({
      agent: "default",
      role: "assistant",
      sessionId: "session_1",
    });

    expect(reserved.id).toBe("message_reserved");
    expect(generated.id).toBe("message_1");
  });

  it("skips generated ids that were already preallocated", async () => {
    const manager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });

    await manager.createMessage({
      agent: "default",
      id: "message_1",
      role: "user",
      sessionId: "session_1",
    });
    const generated = await manager.createMessage({
      agent: "default",
      role: "assistant",
      sessionId: "session_1",
    });

    expect(generated.id).toBe("message_2");
  });

  it("appends and updates ordered parts while publishing part update events", async () => {
    const bus = createBus();
    const manager = createMessageManager({
      bus,
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });
    const partEvents: unknown[] = [];
    bus.subscribe(Message.Event.PartUpdated, (payload) => {
      partEvents.push(payload);
    });
    const assistant = await manager.createMessage({
      sessionId: "session_1",
      role: "assistant",
      agent: "default",
      parentId: "message_parent",
    });

    const firstPart = await manager.appendPart(assistant.id, {
      type: "text",
      text: "Hello",
    });
    const secondPart = await manager.appendPart(assistant.id, {
      type: "reasoning",
      text: "thinking",
    });
    const updatedPart = await manager.updatePart(firstPart.id, {
      text: "Hello world",
      delta: " world",
    });

    await expect(manager.listBySession("session_1")).resolves.toMatchObject([
      {
        info: { id: assistant.id },
        parts: [
          { id: firstPart.id, type: "text", text: "Hello world" },
          { id: secondPart.id, type: "reasoning", text: "thinking" },
        ],
      },
    ]);
    expect(updatedPart).toMatchObject({
      id: firstPart.id,
      text: "Hello world",
    });
    expect(partEvents).toEqual([
      { part: firstPart },
      { part: secondPart },
      { part: updatedPart, delta: " world" },
    ]);
  });

  it("filters messages by context scope within the same session", async () => {
    const manager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });
    const first = await manager.createMessage({
      agent: "explore",
      contextScopeId: "subagent_a",
      role: "user",
      sessionId: "child_1",
    });
    const second = await manager.createMessage({
      agent: "research",
      contextScopeId: "subagent_b",
      role: "user",
      sessionId: "child_1",
    });
    const firstPart = await manager.appendPart(first.id, {
      text: "A only",
      type: "text",
    });
    await manager.appendPart(second.id, {
      text: "B only",
      type: "text",
    });

    await expect(
      manager.listBySession("child_1", { contextScopeId: "subagent_a" }),
    ).resolves.toMatchObject([
      {
        info: { contextScopeId: "subagent_a", id: first.id },
        parts: [
          {
            contextScopeId: "subagent_a",
            id: firstPart.id,
            text: "A only",
          },
        ],
      },
    ]);
    await expect(
      manager.toModelMessages("child_1", { contextScopeId: "subagent_b" }),
    ).resolves.toEqual([{ content: "B only", role: "user" }]);
  });

  it("distinguishes an exact primary-scope query from an unfiltered session query", async () => {
    const manager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });
    const primary = await manager.createMessage({
      agent: "build",
      role: "user",
      sessionId: "shared_1",
    });
    const child = await manager.createMessage({
      agent: "explore",
      contextScopeId: "scope_a",
      role: "user",
      sessionId: "shared_1",
    });
    await manager.appendPart(primary.id, {
      text: "primary only",
      type: "text",
    });
    await manager.appendPart(child.id, { text: "child only", type: "text" });

    await expect(manager.listBySession("shared_1")).resolves.toHaveLength(2);
    await expect(
      manager.listBySession("shared_1", { contextScopeId: undefined }),
    ).resolves.toMatchObject([{ info: { id: primary.id } }]);
  });

  it("atomically commits a context summary with all compacted marks", async () => {
    const bus = createBus();
    const manager = createMessageManager({
      bus,
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });
    const first = await manager.createMessage({
      agent: "build",
      role: "user",
      sessionId: "session_1",
    });
    const second = await manager.createMessage({
      agent: "build",
      role: "assistant",
      sessionId: "session_1",
    });
    const firstPart = await manager.appendPart(first.id, {
      text: "first",
      type: "text",
    });
    const secondPart = await manager.appendPart(second.id, {
      text: "second",
      type: "text",
    });

    const committed = await manager.commitCompaction({
      compactedAt: 1_700_000_000_100,
      expectedParts: [firstPart, secondPart],
      sessionId: "session_1",
      summary: { agent: "context-summary", text: "summary" },
    });

    expect(committed?.summary).toMatchObject({
      message: { role: "assistant", sessionId: "session_1" },
      part: {
        metadata: { kind: "context-summary" },
        synthetic: true,
        text: "summary",
      },
    });
    expect(committed?.updatedParts).toMatchObject([
      { id: firstPart.id, time: { compacted: 1_700_000_000_100 } },
      { id: secondPart.id, time: { compacted: 1_700_000_000_100 } },
    ]);
  });

  it("returns stale without writes when a compaction snapshot changed", async () => {
    const manager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });
    const message = await manager.createMessage({
      agent: "build",
      role: "user",
      sessionId: "session_1",
    });
    const part = await manager.appendPart(message.id, {
      text: "active",
      type: "text",
    });
    if (part.type !== "text") {
      throw new Error("Expected a text part");
    }

    await expect(
      manager.commitCompaction({
        compactedAt: 1_700_000_000_100,
        expectedParts: [{ ...part, text: "changed snapshot" }],
        sessionId: "session_1",
        summary: { agent: "context-summary", text: "must-not-persist" },
      }),
    ).resolves.toBeUndefined();

    const history = await manager.listBySession("session_1");
    expect(history).toHaveLength(1);
    expect(history[0]?.parts[0]?.id).toBe(part.id);
    expect(history[0]?.parts[0]?.time?.compacted).toBeUndefined();
  });

  it("allocates distinct part order indexes during concurrent appends", async () => {
    const manager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });
    const message = await manager.createMessage({
      sessionId: "session_1",
      role: "assistant",
      agent: "default",
      parentId: "message_parent",
    });

    const [firstPart, secondPart] = await Promise.all([
      manager.appendPart(message.id, { type: "text", text: "A" }),
      manager.appendPart(message.id, { type: "text", text: "B" }),
    ]);

    expect([firstPart.orderIndex, secondPart.orderIndex].sort()).toEqual([
      0, 1,
    ]);
    await expect(manager.listBySession("session_1")).resolves.toMatchObject([
      {
        parts: [
          { type: "text", orderIndex: 0 },
          { type: "text", orderIndex: 1 },
        ],
      },
    ]);
  });

  it("does not publish message events when the store write fails", async () => {
    const bus = createBus();
    const manager = createMessageManager({
      bus,
      store: createRejectingMessageStore(new Error("insert failed")),
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });
    const events: unknown[] = [];
    bus.subscribe(Message.Event.Updated, (payload) => {
      events.push(payload);
    });

    await expect(
      manager.createMessage({
        sessionId: "session_1",
        role: "user",
        agent: "default",
      }),
    ).rejects.toThrow("insert failed");
    expect(events).toEqual([]);
  });

  it("does not feed reasoning parts to provider model messages", async () => {
    const manager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });
    const user = await manager.createMessage({
      sessionId: "session_1",
      role: "user",
      agent: "default",
    });
    const assistant = await manager.createMessage({
      sessionId: "session_1",
      role: "assistant",
      agent: "default",
      parentId: user.id,
    });

    await manager.appendPart(user.id, { type: "text", text: "Say hello" });
    await manager.appendPart(assistant.id, {
      type: "reasoning",
      text: "briefly",
    });
    await manager.appendPart(assistant.id, {
      type: "text",
      text: "Hello",
    });
    await manager.appendPart(assistant.id, {
      type: "tool",
      callId: "call_1",
      tool: "read_file",
      state: {
        status: "completed",
        input: {},
        output: "file contents",
      },
    });
    const compacted = await manager.appendPart(assistant.id, {
      type: "tool",
      callId: "call_2",
      tool: "read_file",
      state: {
        status: "completed",
        input: {},
        output: "old file contents",
      },
    });
    await manager.updatePart(compacted.id, {
      time: { compacted: 1_700_000_000_001 },
    });

    await expect(manager.toModelMessages("session_1")).resolves.toEqual([
      { role: "user", content: "Say hello" },
      { role: "assistant", content: "Hellofile contents" },
    ]);
  });

  it("orders context summaries before remaining active history", async () => {
    const manager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });
    const old = await manager.createMessage({
      sessionId: "session_1",
      role: "user",
      agent: "default",
    });
    const recent = await manager.createMessage({
      sessionId: "session_1",
      role: "assistant",
      agent: "default",
    });
    const summary = await manager.createMessage({
      sessionId: "session_1",
      role: "assistant",
      agent: "context",
    });
    const oldPart = await manager.appendPart(old.id, {
      type: "text",
      text: "old history",
    });
    await manager.updatePart(oldPart.id, {
      time: { compacted: 1_700_000_000_001 },
    });
    await manager.appendPart(recent.id, {
      type: "text",
      text: "recent history",
    });
    await manager.appendPart(summary.id, {
      type: "text",
      text: "<state_snapshot>summary</state_snapshot>",
      synthetic: true,
      metadata: { kind: "context-summary" },
    });

    await expect(manager.toModelMessages("session_1")).resolves.toEqual([
      {
        role: "assistant",
        content: "<state_snapshot>summary</state_snapshot>",
      },
      { role: "assistant", content: "recent history" },
    ]);
  });

  it("keeps partial aborted tool output before the abort notice in model messages", async () => {
    const manager = createMessageManager({
      bus: createBus(),
      store: createInMemoryMessageStore(),
      idGenerator: createDeterministicIds(),
      now: () => 1_700_000_000_000,
    });
    const assistant = await manager.createMessage({
      sessionId: "session_1",
      role: "assistant",
      agent: "default",
    });
    await manager.appendPart(assistant.id, {
      callId: "call_bash",
      state: {
        error: "Tool execution aborted by user",
        input: {},
        output: "partial stdout before abort",
        status: "aborted",
      },
      tool: "bash",
      type: "tool",
    });

    await expect(manager.toModelMessages("session_1")).resolves.toEqual([
      {
        content:
          "partial stdout before abort\n\nTool execution aborted by user",
        role: "assistant",
      },
    ]);
  });
});

function createDeterministicIds(): MessageIdGenerator {
  let nextMessageId = 1;
  let nextPartId = 1;

  return {
    messageId(): string {
      const id = `message_${String(nextMessageId)}`;
      nextMessageId += 1;
      return id;
    },
    partId(): string {
      const id = `part_${String(nextPartId)}`;
      nextPartId += 1;
      return id;
    },
  };
}

function createRejectingMessageStore(error: Error): MessageStore {
  const store = createInMemoryMessageStore();
  return {
    ...store,
    insertMessage(): Promise<never> {
      return Promise.reject(error);
    },
  };
}
