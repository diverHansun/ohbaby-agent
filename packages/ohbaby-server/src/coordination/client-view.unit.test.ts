import { describe, expect, it, vi } from "vitest";
import type {
  SubmitPromptOptions,
  UiBackendClient,
  UiEvent,
  UiMessage,
  UiSnapshot,
} from "ohbaby-sdk";
import {
  DaemonClientViewCoordinator,
  respondInteractionForClient,
} from "./client-view.js";

const timestamp = "2026-06-12T00:00:00.000Z";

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
  messages: readonly UiMessage[] = [],
  updatedAt = timestamp,
): UiSnapshot["sessions"][number] {
  return {
    createdAt: timestamp,
    id,
    executionMode: "auto",
    permissionLevel: "default",
    messages,
    title: id,
    updatedAt,
  };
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

function snapshotWithSessions(): UiSnapshot &
  Required<Pick<UiSnapshot, "prompts" | "contextWindowUsages">> {
  return {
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
      {
        contextWindowRatio: 0.2,
        contextWindowTokens: 100,
        currentTokens: 20,
        estimatedAt: timestamp,
        modelId: "model",
        sessionId: "session_2",
      },
    ],
    permissions: [
      {
        choices: [{ id: "allow", intent: "allow", label: "Allow" }],
        description: "Allow tool",
        id: "permission_1",
        sessionId: "session_1",
        rootSessionId: "session_1",
        callId: "call_1",
        messageId: "message_1",
        createdAt: 1,
        runId: "run_1",
        title: "Tool permission",
      },
      {
        choices: [{ id: "allow", intent: "allow", label: "Allow" }],
        description: "Allow tool",
        id: "permission_2",
        sessionId: "session_2",
        rootSessionId: "session_2",
        callId: "call_2",
        messageId: "message_2",
        createdAt: 2,
        runId: "run_2",
        title: "Tool permission",
      },
    ],
    prompts: [
      {
        clientRequestId: "request_1",
        createdAt: timestamp,
        promptId: "prompt_1",
        scopeKey: "/repo",
        sessionId: "session_1",
        status: "queued",
        text: "first",
        updatedAt: timestamp,
        userMessageId: "prompt_message_1",
      },
      {
        clientRequestId: "request_2",
        createdAt: timestamp,
        promptId: "prompt_2",
        scopeKey: "/repo",
        sessionId: "session_2",
        status: "queued",
        text: "second",
        updatedAt: timestamp,
        userMessageId: "prompt_message_2",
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
      {
        id: "run_2",
        sessionId: "session_2",
        startedAt: timestamp,
        status: { kind: "running", runId: "run_2" },
        updatedAt: timestamp,
      },
    ],
    sessions: [
      sessionWithMessages("session_1", [
        textMessage("message_1", "current transcript"),
      ]),
      sessionWithMessages("session_2", [
        textMessage("message_2", "hidden transcript"),
      ]),
    ],
    status: { kind: "running", runId: "run_1" },
  };
}

function messageAppended(sessionId: string): UiEvent {
  return {
    message: textMessage(`message_${sessionId}`, `Message ${sessionId}`),
    sessionId,
    type: "message.appended",
  };
}

function commandResult(
  clientInvocationId = "invoke_1",
): Extract<UiEvent, { type: "command.result.delivered" }> {
  return {
    clientInvocationId,
    commandRunId: "command_1",
    output: { kind: "text", text: "done" },
    timestamp: Date.parse(timestamp),
    type: "command.result.delivered",
  };
}

function commandSessionSelected(
  sessionId: string,
  clientInvocationId = "invoke_1",
): Extract<UiEvent, { type: "command.result.delivered" }> {
  return {
    action: {
      data: { choiceId: sessionId },
      kind: "session.selected",
    },
    clientInvocationId,
    commandRunId: "command_1",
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
      surface: "tui",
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

function interactionResolved(
  status: "accepted" | "cancelled" = "accepted",
): Extract<UiEvent, { type: "interaction.resolved" }> {
  return {
    clientInvocationId: "invoke_1",
    commandRunId: "command_1",
    interactionId: "interaction_1",
    status,
    timestamp: Date.parse(timestamp),
    type: "interaction.resolved",
  };
}

function runUpdated(runId: string, sessionId: string): UiEvent {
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

function runtimeRunning(runId: string): UiEvent {
  return {
    status: { kind: "running", runId },
    type: "runtime.updated",
  };
}

type ExecuteCommandInvocation = Parameters<
  UiBackendClient["executeCommand"]
>[0];

function commandInvocation(commandId = "status"): ExecuteCommandInvocation {
  return {
    argv: [],
    clientInvocationId: "invoke_1",
    commandId,
    path: [commandId],
    raw: `/${commandId}`,
    rawArgs: "",
    surface: "tui",
  };
}

describe("DaemonClientViewCoordinator", () => {
  it("expires a permission confirmation when its originating binding is replaced", () => {
    const coordinator = new DaemonClientViewCoordinator();
    coordinator.initializeClient("client_a", snapshotWithSessions(), {
      resumeSessionId: "session_1",
    });
    coordinator.prepareCommandInvocation("client_a", {
      ...commandInvocation("permission"),
      sessionId: "session_1",
    });
    coordinator.observeEvent(commandStarted());
    coordinator.observeEvent(interactionRequested());
    const before = coordinator.binding("client_a", "epoch");
    coordinator.selectSession(
      "client_a",
      "session_2",
      before.bindingGeneration,
    );
    expect(
      coordinator.claimInteractionResponse("interaction_1", "client_a"),
    ).toBeUndefined();
  });
  it("preserves ordinary transcripts and selection for legacy snapshot readers when a side chat opens", () => {
    const coordinator = new DaemonClientViewCoordinator();
    const base = snapshotWithSessions();
    const side = {
      ...sessionWithMessages("side", [textMessage("private", "side question")]),
      isSideChat: true,
      unconsumedSteers: [
        {
          inputId: "i",
          promptId: "p",
          messageId: "m",
          text: "private reminder",
          state: "unconsumed" as const,
        },
      ],
    };
    const todo = { sessionId: "session_2", todos: [], visible: true };
    const goal = {
      sessionId: "session_1",
      goal: {
        status: "active",
        objective: "normal",
        turnsUsed: 0,
        wallClockMs: 0,
      },
    } as const;
    const snapshot: UiSnapshot = {
      ...base,
      sessions: [...base.sessions, side],
      todos: [todo, { ...todo, sessionId: side.id }],
      goals: [goal, { ...goal, sessionId: side.id }],
      prompts: [
        ...base.prompts,
        { ...base.prompts[0], sessionId: side.id, text: "private prompt" },
      ],
      runs: [...base.runs, { ...base.runs[0], sessionId: side.id }],
      permissions: [
        ...base.permissions,
        { ...base.permissions[0], rootSessionId: side.id },
      ],
      contextWindowUsages: [
        ...base.contextWindowUsages,
        { ...base.contextWindowUsages[0], sessionId: side.id },
      ],
    };
    expect(coordinator.projectSnapshot("legacy", snapshot)).toEqual({
      ...base,
      todos: [todo],
      goals: [goal],
    });
    coordinator.initializeClient("main", snapshot, {
      resumeSessionId: "session_1",
    });
    const sideMetadata = coordinator
      .projectSnapshot("main", snapshot)
      .sessions.find((s) => s.id === side.id);
    expect(sideMetadata).toMatchObject({ id: side.id, messages: [] });
    expect(sideMetadata?.unconsumedSteers).toBeUndefined();
  });

  it("only grants prompt access within the client's selected session", () => {
    const coordinator = new DaemonClientViewCoordinator();
    const snapshot = snapshotWithSessions();
    coordinator.initializeClient("client_1", snapshot, {
      resumeSessionId: "session_1",
    });

    expect(coordinator.canAccessPrompt("client_1", snapshot, "prompt_1")).toBe(
      true,
    );
    expect(coordinator.canAccessPrompt("client_1", snapshot, "prompt_2")).toBe(
      false,
    );
  });

  it("does not project a run-scoped error into another selected session", () => {
    const coordinator = new DaemonClientViewCoordinator();
    const base = snapshotWithSessions();
    const snapshot: UiSnapshot = {
      ...base,
      permissions: [],
      runs: base.runs.map((run) =>
        run.sessionId === "session_1"
          ? {
              ...run,
              status: {
                kind: "error",
                message: "session 1 failed",
                recoverable: true,
              },
            }
          : run,
      ),
      status: {
        kind: "error",
        message: "session 1 failed",
        recoverable: true,
      },
    };
    coordinator.initializeClient("client_2", snapshot, {
      resumeSessionId: "session_2",
    });

    expect(coordinator.projectSnapshot("client_2", snapshot).status).toEqual({
      kind: "running",
      runId: "run_2",
    });
  });

  it("does not resurrect an older error after the same session later succeeds", () => {
    const coordinator = new DaemonClientViewCoordinator();
    const base = snapshotWithSessions();
    const snapshot: UiSnapshot = {
      ...base,
      permissions: [],
      runs: [
        {
          id: "run_failed",
          sessionId: "session_1",
          startedAt: timestamp,
          status: {
            kind: "error",
            message: "old failure",
            recoverable: true,
          },
          updatedAt: "2026-06-12T00:00:01.000Z",
        },
        {
          id: "run_succeeded",
          sessionId: "session_1",
          startedAt: timestamp,
          status: { kind: "idle" },
          updatedAt: "2026-06-12T00:00:02.000Z",
        },
      ],
      status: { kind: "idle" },
    };
    coordinator.initializeClient("client_1", snapshot, {
      resumeSessionId: "session_1",
    });

    expect(coordinator.projectSnapshot("client_1", snapshot).status).toEqual({
      kind: "idle",
    });
  });

  it("projects snapshots to the initialized active session", () => {
    const coordinator = new DaemonClientViewCoordinator();
    const snapshot = snapshotWithSessions();

    coordinator.initializeClient("client_a", snapshot, {
      resumeSessionId: "session_1",
      initialPermission: { level: "full-access", mode: "plan" },
    });

    expect(coordinator.projectSnapshot("client_a", snapshot)).toMatchObject({
      activeSessionId: "session_1",
      contextWindowUsages: [{ sessionId: "session_1" }],
      permission: { level: "default", mode: "auto" },
      permissions: [{ id: "permission_1" }],
      runs: [{ id: "run_1" }],
      status: { kind: "waiting-for-permission", requestId: "permission_1" },
      sessions: [
        {
          id: "session_1",
          messages: [textMessage("message_1", "current transcript")],
        },
        { id: "session_2", messages: [] },
      ],
    });
  });

  it("continues with the most recently updated session", () => {
    const coordinator = new DaemonClientViewCoordinator();
    const snapshot = {
      ...emptySnapshot(),
      sessions: [
        sessionWithMessages("session_older", [], "2026-06-12T00:00:00.000Z"),
        sessionWithMessages("session_newer", [], "2026-06-13T00:00:00.000Z"),
      ],
    };

    coordinator.initializeClient("client_a", snapshot, {
      startupSessionMode: { type: "continue" },
    });

    expect(
      coordinator.projectSnapshot("client_a", snapshot).activeSessionId,
    ).toBe("session_newer");
  });

  it("generates an explicit session for fresh prompt submissions", () => {
    const coordinator = new DaemonClientViewCoordinator();

    coordinator.initializeClient("client_a", emptySnapshot(), {
      startupSessionMode: { type: "fresh" },
    });
    const prepared = coordinator.preparePromptSubmit(
      "client_a",
      undefined,
      () => "session_generated",
    );

    expect(prepared).toMatchObject({
      options: { sessionId: "session_generated" },
      sessionId: "session_generated",
    });
    expect(
      coordinator.projectSnapshot("client_a", emptySnapshot()).activeSessionId,
    ).toBe("session_generated");
  });

  describe("SSH first sends", () => {
    const local = {
      workspaceDirectory: null,
      additionalWorkspaceDirectories: [],
    };
    const ssh = { ...local, ssh: { draftId: "draft", selections: ["pi"] } };

    it("rejects targeting an existing session without switching the draft", () => {
      const views = new DaemonClientViewCoordinator();
      views.initializeClient("client", snapshotWithSessions(), {
        startupSessionMode: { type: "fresh" },
      });
      const before = views.binding("client", "epoch");
      expect(before.rootSessionId).toBeNull();
      expect(() =>
        views.preparePromptSubmit(
          "client",
          { sessionId: "session_2", initialWorkspaces: ssh },
          () => "unused",
        ),
      ).toThrow("SSH directory selections require a new session");
      expect(views.binding("client", "epoch")).toEqual(before);
    });

    it.each([
      { from: local, to: ssh },
      { from: ssh, to: local },
      {
        from: ssh,
        to: { ...local, ssh: { draftId: "draft", selections: ["desktop"] } },
      },
    ])(
      "rejects changing device during provisional admission (#%#)",
      ({ from, to }) => {
        const views = new DaemonClientViewCoordinator();
        views.initializeClient("client", emptySnapshot(), {
          startupSessionMode: { type: "fresh" },
        });
        const first = views.preparePromptSubmit(
          "client",
          { initialWorkspaces: from },
          () => "provisional",
        );
        expect(() =>
          views.preparePromptSubmit(
            "client",
            { initialWorkspaces: to },
            () => "unused",
          ),
        ).toThrow("The device changed during first send");
        expect(views.binding("client", "epoch").rootSessionId).toBe(
          "provisional",
        );
        first.finishAdmission(false);
        expect(views.binding("client", "epoch").rootSessionId).toBeNull();
      },
    );
  });

  it("keeps an explicitly submitted prompt visible before its session appears", () => {
    const coordinator = new DaemonClientViewCoordinator();
    coordinator.initializeClient("client_a", emptySnapshot(), {
      startupSessionMode: { type: "fresh" },
    });
    coordinator.preparePromptSubmit(
      "client_a",
      { sessionId: "session_explicit" },
      () => "unused",
    );
    const snapshot = {
      ...emptySnapshot(),
      prompts: [
        {
          clientRequestId: "request_1",
          createdAt: timestamp,
          promptId: "prompt_1",
          scopeKey: "/repo",
          sessionId: "session_explicit",
          status: "queued" as const,
          text: "hello",
          updatedAt: timestamp,
          userMessageId: "message_1",
        },
      ],
    };

    expect(coordinator.projectSnapshot("client_a", snapshot)).toMatchObject({
      activeSessionId: "session_explicit",
      prompts: [{ promptId: "prompt_1" }],
    });
    expect(coordinator.canAccessPrompt("client_a", snapshot, "prompt_1")).toBe(
      true,
    );
  });

  it("filters session scoped events outside a client view", () => {
    const coordinator = new DaemonClientViewCoordinator();
    const snapshot = {
      ...emptySnapshot(),
      sessions: [sessionWithMessages("session_1")],
    };

    coordinator.initializeClient("client_active", snapshot, {
      resumeSessionId: "session_1",
    });
    coordinator.initializeClient("client_fresh", snapshot, {
      startupSessionMode: { type: "fresh" },
    });
    const notice: UiEvent = {
      type: "notice.emitted",
      notice: {
        sessionId: "session_1",
        id: "warning",
        title: "Context compact warning",
        level: "warning",
        message: "private model response",
        createdAt: timestamp,
      },
    };
    expect(coordinator.routeEventForClient(notice, "client_active")).toEqual(
      notice,
    );
    expect(
      coordinator.routeEventForClient(notice, "client_fresh"),
    ).toBeUndefined();

    expect(
      coordinator.routeEventForClient(
        messageAppended("session_1"),
        "client_active",
      ),
    ).toEqual(messageAppended("session_1"));
    expect(
      coordinator.routeEventForClient(
        messageAppended("session_1"),
        "client_fresh",
      ),
    ).toBeUndefined();
  });

  it("routes instance invalidations only to clients still viewing their root", () => {
    const coordinator = new DaemonClientViewCoordinator();
    const snapshot = snapshotWithSessions();
    coordinator.initializeClient("first", snapshot, {
      resumeSessionId: "session_1",
    });
    coordinator.initializeClient("second", snapshot, {
      resumeSessionId: "session_2",
    });
    const event: UiEvent = {
      type: "subagent.instances.invalidated",
      rootSessionId: "session_1",
      runtimeEpoch: "epoch",
      revision: 3,
    };
    expect(coordinator.routeEventForClient(event, "first")).toEqual(event);
    expect(coordinator.routeEventForClient(event, "second")).toBeUndefined();
    const shellEvent: UiEvent = {
      type: "shell-jobs.invalidated",
      rootSessionId: "session_1",
      runtimeEpoch: "epoch",
      revision: 4,
    };
    expect(coordinator.routeEventForClient(shellEvent, "first")).toEqual(
      shellEvent,
    );
    expect(
      coordinator.routeEventForClient(shellEvent, "second"),
    ).toBeUndefined();
    coordinator.selectSession(
      "first",
      "session_2",
      coordinator.binding("first", "epoch").bindingGeneration,
    );
    expect(coordinator.routeEventForClient(event, "first")).toBeUndefined();
  });

  it("routes child changes only to the active watch and releases old tokens", () => {
    const coordinator = new DaemonClientViewCoordinator();
    const released: string[] = [];
    coordinator.setSubagentUnwatchHandler((selection) => {
      released.push(selection.watchId);
    });
    coordinator.initializeClient(
      "client",
      { sessions: [sessionWithMessages("root")] },
      { resumeSessionId: "root" },
    );
    const binding = coordinator.binding("client", "epoch");
    const childEvent: UiEvent = {
      type: "subagent.conversation.changed",
      rootSessionId: "root",
      subagentId: "child",
      change: {
        type: "session.changed",
        version: {
          runtimeEpoch: "epoch",
          sessionId: "real-child-session",
          viewGeneration: "scope-generation",
          sessionRevision: 1,
        },
      },
    };
    expect(
      coordinator.routeEventForClient(childEvent, "client"),
    ).toBeUndefined();
    coordinator.watchSubagentConversation(
      "client",
      binding,
      "epoch",
      "child",
      "watch-1",
    );
    expect(coordinator.routeEventForClient(childEvent, "client")).toMatchObject(
      {
        watchId: "watch-1",
      },
    );
    coordinator.watchSubagentConversation(
      "client",
      binding,
      "epoch",
      "child",
      "watch-2",
    );
    coordinator.unwatchSubagentConversation("client", "watch-1");
    expect(coordinator.currentSubagentWatchId("client")).toBe("watch-2");
    expect(released).toEqual(["watch-1"]);
    coordinator.selectSession("client", null, binding.bindingGeneration);
    expect(
      coordinator.routeEventForClient(childEvent, "client"),
    ).toBeUndefined();
    expect(released).toEqual(["watch-1", "watch-2"]);
    const nextBinding = coordinator.binding("client", "epoch");
    coordinator.selectSession("client", "root", nextBinding.bindingGeneration);
    coordinator.watchSubagentConversation(
      "client",
      coordinator.binding("client", "epoch"),
      "epoch",
      "child",
      "watch-3",
    );
    coordinator.disconnectClient("client");
    expect(released).toEqual(["watch-1", "watch-2", "watch-3"]);
  });

  it("invalidates pending watch admissions on a newer watch, root switch, and disconnect", () => {
    const views = new DaemonClientViewCoordinator();
    views.initializeClient(
      "client",
      { sessions: [sessionWithMessages("root")] },
      { resumeSessionId: "root" },
    );
    const a = views.beginSubagentWatchAdmission("client", "a", "watch-a");
    const b = views.beginSubagentWatchAdmission("client", "b", "watch-b");
    expect(a.assertCurrent).toThrow("superseded");
    expect(b.assertCurrent).not.toThrow();
    a.invalidate();
    expect(b.assertCurrent).not.toThrow();
    views.watchSubagentConversation(
      "client",
      views.binding("client", "epoch"),
      "epoch",
      "old",
      "watch-old",
    );
    views.unwatchSubagentConversation("client", "watch-old", "old");
    expect(b.assertCurrent).not.toThrow();
    views.selectSession(
      "client",
      null,
      views.binding("client", "epoch").bindingGeneration,
    );
    expect(b.assertCurrent).toThrow("superseded");
    const c = views.beginSubagentWatchAdmission("client", "c", "watch-c");
    views.disconnectClient("client");
    expect(c.assertCurrent).toThrow("superseded");
  });

  it("routes command events only to the invoking client", () => {
    const coordinator = new DaemonClientViewCoordinator();

    coordinator.prepareCommandInvocation("client_a", commandInvocation());

    expect(
      coordinator.routeEventForClient(commandResult(), "client_a"),
    ).toEqual(commandResult());
    expect(
      coordinator.routeEventForClient(commandResult(), "client_b"),
    ).toBeUndefined();
  });

  it("updates only the invoking client when a command selects a session", () => {
    const coordinator = new DaemonClientViewCoordinator();
    const snapshot = {
      ...emptySnapshot(),
      sessions: [
        sessionWithMessages("session_1", [textMessage("m1", "one")]),
        sessionWithMessages("session_2", [textMessage("m2", "two")]),
      ],
    };

    coordinator.initializeClient("client_a", snapshot, {
      resumeSessionId: "session_1",
    });
    coordinator.initializeClient("client_b", snapshot, {
      resumeSessionId: "session_1",
    });
    coordinator.prepareCommandInvocation(
      "client_a",
      commandInvocation("sessions"),
    );
    coordinator.observeEvent(commandSessionSelected("session_2"));

    expect(
      coordinator.projectSnapshot("client_a", snapshot).activeSessionId,
    ).toBe("session_2");
    expect(
      coordinator.projectSnapshot("client_b", snapshot).activeSessionId,
    ).toBe("session_1");
  });

  it("routes runtime updates only to clients that own the run session", () => {
    const coordinator = new DaemonClientViewCoordinator();
    const snapshot = {
      ...emptySnapshot(),
      sessions: [sessionWithMessages("session_1")],
    };

    coordinator.initializeClient("client_active", snapshot, {
      resumeSessionId: "session_1",
    });
    coordinator.initializeClient("client_fresh", snapshot, {
      startupSessionMode: { type: "fresh" },
    });
    coordinator.promptStarted({
      clientId: "client_active",
      options: { sessionId: "session_1" } satisfies SubmitPromptOptions,
      sessionId: "session_1",
      text: "hello",
    });
    const status = runtimeRunning("run_1");
    coordinator.observeEvent(runUpdated("run_1", "session_1"));
    expect(
      coordinator.routeEventForClient(
        { type: "runtime.updated", status: { kind: "idle" } },
        "client_active",
      ),
    ).toBeDefined();
    coordinator.initializeClient(
      "panel",
      { sessions: [sessionWithMessages("side")] },
      { resumeSessionId: "side" },
    );
    coordinator.promptStarted({
      clientId: "panel",
      sessionId: "side",
      text: "question",
    });
    coordinator.observeEvent(status);
    expect(coordinator.routeEventForClient(status, "client_active")).toEqual(
      status,
    );
    expect(coordinator.routeEventForClient(status, "panel")).toBeUndefined();
    expect(
      coordinator.routeEventForClient(status, "client_fresh"),
    ).toBeUndefined();
    const waiting = {
      type: "runtime.updated",
      status: { kind: "waiting-for-permission", requestId: "main-only" },
    } as const;
    expect(coordinator.routeEventForClient(waiting, "panel")).toBeUndefined();
    expect(
      coordinator.routeEventForClient(
        { ...waiting, sessionId: "session_1" },
        "client_active",
      ),
    ).toBeDefined();
    expect(
      coordinator.routeEventForClient(
        { ...waiting, sessionId: "session_1" },
        "panel",
      ),
    ).toBeUndefined();
  });

  it("keeps command routing after failure until the handler completes", () => {
    const coordinator = new DaemonClientViewCoordinator();
    coordinator.prepareCommandInvocation("client_a", commandInvocation());
    const started = commandStarted();
    coordinator.observeEvent(started);
    const failed = {
      type: "command.failed" as const,
      commandRunId: started.command.commandRunId,
      clientInvocationId: started.command.clientInvocationId,
      timestamp: 1,
      error: { code: "FAIL", message: "failed" },
    };
    coordinator.observeEvent(failed);
    coordinator.afterEventBroadcast(failed);
    const output = {
      ...failed,
      type: "command.result.delivered" as const,
      output: { kind: "text" as const, text: "details after failure" },
    };
    expect(coordinator.routeEventForClient(output, "client_a")).toEqual(output);
    coordinator.completeCommandInvocation(started.command.clientInvocationId);
    expect(coordinator.routeEventForClient(output, "client_a")).toBeUndefined();
  });

  it("atomically claims an interaction only for its command owner", () => {
    const coordinator = new DaemonClientViewCoordinator();
    coordinator.prepareCommandInvocation("client_a", commandInvocation());
    coordinator.observeEvent(commandStarted());
    coordinator.observeEvent(interactionRequested());

    expect(
      coordinator.claimInteractionResponse(
        "interaction_1",
        "client_b",
        () => "claim_wrong",
      ),
    ).toBeUndefined();
    expect(
      coordinator.claimInteractionResponse(
        "interaction_1",
        "client_a",
        () => "claim_1",
      ),
    ).toEqual({ claimToken: "claim_1" });
    expect(
      coordinator.claimInteractionResponse(
        "interaction_1",
        "client_a",
        () => "claim_2",
      ),
    ).toBeUndefined();
  });

  it("rolls back only the matching live interaction claim", () => {
    const coordinator = new DaemonClientViewCoordinator();
    coordinator.prepareCommandInvocation("client_a", commandInvocation());
    coordinator.observeEvent(commandStarted());
    coordinator.observeEvent(interactionRequested());
    const claim = coordinator.claimInteractionResponse(
      "interaction_1",
      "client_a",
      () => "claim_1",
    );
    if (claim === undefined) {
      throw new Error("expected interaction claim");
    }

    expect(coordinator.releaseInteractionClaim("interaction_1", "wrong")).toBe(
      false,
    );
    expect(
      coordinator.releaseInteractionClaim("interaction_1", claim.claimToken),
    ).toBe(true);
    expect(
      coordinator.claimInteractionResponse(
        "interaction_1",
        "client_a",
        () => "claim_2",
      ),
    ).toEqual({ claimToken: "claim_2" });
  });

  it("does not restore a claim after the interaction resolved", () => {
    const coordinator = new DaemonClientViewCoordinator();
    coordinator.prepareCommandInvocation("client_a", commandInvocation());
    coordinator.observeEvent(commandStarted());
    coordinator.observeEvent(interactionRequested());
    const claim = coordinator.claimInteractionResponse(
      "interaction_1",
      "client_a",
      () => "claim_1",
    );
    if (claim === undefined) {
      throw new Error("expected interaction claim");
    }

    coordinator.observeEvent(interactionResolved());

    expect(
      coordinator.releaseInteractionClaim("interaction_1", claim.claimToken),
    ).toBe(false);
    expect(
      coordinator.claimInteractionResponse(
        "interaction_1",
        "client_a",
        () => "claim_2",
      ),
    ).toBeUndefined();
  });

  it("clears interaction ownership for cancelled terminal events", () => {
    const coordinator = new DaemonClientViewCoordinator();
    coordinator.prepareCommandInvocation("client_a", commandInvocation());
    coordinator.observeEvent(commandStarted());
    coordinator.observeEvent(interactionRequested());

    coordinator.observeEvent(interactionResolved("cancelled"));

    expect(
      coordinator.claimInteractionResponse(
        "interaction_1",
        "client_a",
        () => "claim_after_abort_or_timeout",
      ),
    ).toBeUndefined();
  });

  it("does not restore a claim after client removal wins the race", () => {
    const coordinator = new DaemonClientViewCoordinator();
    coordinator.prepareCommandInvocation("client_a", commandInvocation());
    coordinator.observeEvent(commandStarted());
    coordinator.observeEvent(interactionRequested());
    const claim = coordinator.claimInteractionResponse(
      "interaction_1",
      "client_a",
      () => "claim_1",
    );
    if (claim === undefined) {
      throw new Error("expected interaction claim");
    }

    expect(coordinator.disconnectClient("client_a")).toEqual(["interaction_1"]);

    expect(
      coordinator.releaseInteractionClaim("interaction_1", claim.claimToken),
    ).toBe(false);
    expect(
      coordinator.claimInteractionResponse(
        "interaction_1",
        "client_a",
        () => "claim_2",
      ),
    ).toBeUndefined();
  });

  it("retains the client projection when routing owners are disconnected", () => {
    const coordinator = new DaemonClientViewCoordinator();
    const snapshot = snapshotWithSessions();
    coordinator.initializeClient("client_a", snapshot, {
      resumeSessionId: "session_2",
    });

    coordinator.disconnectClient("client_a");

    expect(coordinator.projectSnapshot("client_a", snapshot)).toMatchObject({
      activeSessionId: "session_2",
      sessions: [
        { id: "session_1", messages: [] },
        {
          id: "session_2",
          messages: [textMessage("message_2", "hidden transcript")],
        },
      ],
    });
  });

  it("clears interaction ownership when runtime state resets on shutdown", () => {
    const coordinator = new DaemonClientViewCoordinator();
    coordinator.prepareCommandInvocation("client_a", commandInvocation());
    coordinator.observeEvent(commandStarted());
    coordinator.observeEvent(interactionRequested());

    coordinator.resetRuntimeState();

    expect(
      coordinator.claimInteractionResponse(
        "interaction_1",
        "client_a",
        () => "claim_after_shutdown",
      ),
    ).toBeUndefined();
  });
});

it.each([
  { outcomes: [false, false], order: [0, 1], root: null },
  { outcomes: [false, false], order: [1, 0], root: null },
  { outcomes: [false, true], order: [0, 1], root: "provisional" },
  { outcomes: [false, true], order: [1, 0], root: "provisional" },
])(
  "settles concurrent provisional prompt admissions without losing successful bindings ($outcomes, $order)",
  ({ outcomes, order, root }) => {
    const coordinator = new DaemonClientViewCoordinator();
    coordinator.initializeClient("client", emptySnapshot(), {
      startupSessionMode: { type: "fresh" },
    });
    const selection = {
      workspaceDirectory: "/a",
      additionalWorkspaceDirectories: ["/b"],
    };
    const first = coordinator.preparePromptSubmit(
      "client",
      { initialWorkspaces: selection },
      () => "provisional",
    );
    const second = coordinator.preparePromptSubmit(
      "client",
      {
        initialWorkspaces: {
          ...selection,
          additionalWorkspaceDirectories: ["/c"],
        },
      },
      () => "unused",
    );
    expect(second.options).toMatchObject({
      sessionId: "provisional",
      initialWorkspaces: selection,
    });
    const prepared = [first, second];
    prepared[order[0]].finishAdmission(outcomes[order[0]]);
    if (!outcomes[order[0]])
      expect(coordinator.isPromptBindingProvisional("client")).toBe(true);
    prepared[order[1]].finishAdmission(outcomes[order[1]]);
    expect(coordinator.binding("client", "epoch")).toMatchObject({
      rootSessionId: root,
      bindingGeneration: 3,
    });
    expect(coordinator.isPromptBindingProvisional("client")).toBe(false);
    if (root === null)
      expect(
        coordinator.preparePromptSubmit("client", undefined, () => "next")
          .sessionId,
      ).toBe("next");
  },
);

it("does not roll back a concurrent explicit session selection when admission fails", () => {
  const coordinator = new DaemonClientViewCoordinator();
  coordinator.initializeClient("client", emptySnapshot(), {
    startupSessionMode: { type: "fresh" },
  });
  const prepared = coordinator.preparePromptSubmit(
    "client",
    undefined,
    () => "provisional",
  );
  coordinator.selectSession("client", "other", 2);
  prepared.finishAdmission(false);
  expect(coordinator.binding("client", "epoch")).toMatchObject({
    rootSessionId: "other",
    bindingGeneration: 3,
  });
  expect(coordinator.isPromptBindingProvisional("client")).toBe(false);
});

it("preserves an in-flight provisional admission when invalid registration fails", () => {
  const release = vi.fn();
  const coordinator = new DaemonClientViewCoordinator(release);
  coordinator.initializeClient("client", emptySnapshot(), {
    startupSessionMode: { type: "fresh" },
  });
  const prepared = coordinator.preparePromptSubmit(
    "client",
    undefined,
    () => "provisional",
  );
  expect(release.mock.calls).toEqual([["client"]]);
  expect(() => {
    coordinator.initializeClient("client", emptySnapshot(), {
      resumeSessionId: "missing",
    });
  }).toThrow("Session not found");
  expect(release.mock.calls).toEqual([["client"]]);
  prepared.finishAdmission(false);
  expect(release.mock.calls).toEqual([["client"], ["client"]]);
  expect(coordinator.binding("client", "epoch")).toMatchObject({
    rootSessionId: null,
    bindingGeneration: 3,
  });
  expect(coordinator.isPromptBindingProvisional("client")).toBe(false);
});

describe("DaemonClientViewCoordinator sessionIdsBoundByOtherClients", () => {
  it("lists other live clients' roots and forgets disconnected clients", () => {
    const views = new DaemonClientViewCoordinator();
    const intent = { startupSessionMode: { type: "fresh" } } as const;
    views.initializeClient("a", { sessions: [] }, intent);
    views.initializeClient("b", { sessions: [] }, intent);
    views.selectSession(
      "a",
      "session_a",
      views.binding("a", "e").bindingGeneration,
    );
    views.selectSession(
      "b",
      "session_b",
      views.binding("b", "e").bindingGeneration,
    );

    expect(views.sessionIdsBoundByOtherClients("a")).toEqual(["session_b"]);
    views.disconnectClient("b");
    expect(views.sessionIdsBoundByOtherClients("a")).toEqual([]);
    views.initializeClient("b", { sessions: [] }, intent);
    views.selectSession(
      "b",
      "session_b",
      views.binding("b", "e").bindingGeneration,
    );
    expect(views.sessionIdsBoundByOtherClients("a")).toEqual(["session_b"]);
  });
});

describe("short session admissions", () => {
  it("retains every in-flight target after SSE occupancy ends, including concurrent requests", () => {
    const views = new DaemonClientViewCoordinator();
    views.initializeClient("owner", { sessions: [] }, {});
    const finishFirst = views.beginSessionOperation("owner", "target");
    const finishSecond = views.beginSessionOperation("owner", "target");
    views.setClientSessionOccupancy("owner", false);
    expect(views.protectedSessionIds()).toEqual(["target"]);
    finishSecond();
    finishSecond();
    expect(views.protectedSessionIds()).toEqual(["target"]);
    expect(views.hasPendingSessionOperation("owner")).toBe(true);
    finishFirst();
    expect(views.protectedSessionIds()).toEqual([]);
    expect(views.hasPendingSessionOperation("owner")).toBe(false);
  });
  it("invalidates an empty check even when an intervening admission has already settled", () => {
    const views = new DaemonClientViewCoordinator();
    const check = views.beginSessionAdmissionCheck();
    const finish = views.beginSessionOperation("owner", "target");
    finish();
    expect(check.changedSessionIds.has("target")).toBe(true);
    expect(check.changedSessionIds.has("unrelated")).toBe(false);
    check.release();
    check.release();
    views.beginSessionOperation("owner", "later")();
    expect(check.changedSessionIds.has("later")).toBe(false);
  });
});

it("does not accept a stale permission picker after another client enables Auto-review", async () => {
  const views = new DaemonClientViewCoordinator();
  const snapshot = snapshotWithSessions();
  const clientId = "legacy";
  views.initializeClient(clientId, snapshot, { resumeSessionId: "session_1" });
  views.prepareCommandInvocation(clientId, {
    ...commandInvocation("permission"),
    sessionId: "session_1",
  });
  views.observeEvent(commandStarted());
  views.observeEvent(interactionRequested());
  const session = {
    ...snapshot.sessions[0],
    permissionLevel: "auto-review" as const,
  };
  const respondInteraction = vi.fn(() => Promise.resolve());
  const backend = {
    getSessionIndex: () => Promise.resolve([session]),
    respondInteraction,
  } as unknown as UiBackendClient;
  expect(() =>
    views.projectSnapshot(clientId, { ...snapshot, sessions: [session] }),
  ).toThrow(/Update the client/);
  await expect(
    respondInteractionForClient({
      clientId,
      clientViews: views,
      backend,
      interactionId: "interaction_1",
      response: { kind: "accepted", choiceId: "default" },
    }),
  ).rejects.toThrow(/Update the client/);
  expect(respondInteraction).toHaveBeenCalledWith(
    "interaction_1",
    expect.objectContaining({ kind: "cancelled" }),
  );
});

describe("questions while a session changes hands", () => {
  const question = (
    interactionId: string,
    owner: { readonly clientInvocationId?: string } = {},
  ): UiEvent => ({
    type: "interaction.requested",
    timestamp: 1,
    request: {
      interactionId,
      commandRunId: "command",
      sessionId: "root",
      kind: "confirm",
      subject: "question",
      ...owner,
    },
  });
  function twoWindows(): {
    views: DaemonClientViewCoordinator;
    respondInteraction: ReturnType<typeof vi.fn>;
    answer: (clientId: string, interactionId?: string) => Promise<void>;
  } {
    const views = new DaemonClientViewCoordinator();
    for (const clientId of ["a", "b"])
      views.initializeClient(
        clientId,
        { sessions: [sessionWithMessages("root")] },
        { resumeSessionId: "root" },
      );
    const respondInteraction = vi.fn(() => Promise.resolve());
    return {
      views,
      respondInteraction,
      answer: (clientId, interactionId = "question") =>
        respondInteractionForClient({
          backend: {
            getSessionIndex: () => Promise.resolve([]),
            respondInteraction,
          } as unknown as UiBackendClient,
          clientId,
          clientViews: views,
          interactionId,
          response: { kind: "accepted", value: true },
        }),
    };
  }

  it("hands a session's question to the next operator and accepts one answer", async () => {
    const { views, respondInteraction, answer } = twoWindows();
    await views.ownership.operate("a", "root", () => Promise.resolve());
    const event = question("question");
    views.observeEvent(event);
    expect(views.routeEventForClient(event, "b")).toBe(event);
    await expect(answer("b")).rejects.toMatchObject({
      code: "SESSION_OCCUPIED",
    });
    expect(respondInteraction).not.toHaveBeenCalled();

    // Leaving neither cancels nor answers the question.
    expect(views.disconnectClient("a")).toEqual([]);
    expect(views.pendingSessionInteractions("b")).toEqual([event]);
    const answers = await Promise.allSettled([answer("b"), answer("a")]);
    expect(answers.map(({ status }) => status)).toEqual([
      "fulfilled",
      "rejected",
    ]);
    await expect(answer("b")).rejects.toThrow("already answered");
    expect(respondInteraction).toHaveBeenCalledTimes(1);
    expect(views.pendingSessionInteractions("b")).toEqual([]);
    expect(views.ownership.isOccupiedFor("a", "root")).toBe(false);
  });

  it("keeps a command's own picker with the window that opened it", () => {
    const { views } = twoWindows();
    views.prepareCommandInvocation("a", {
      argv: [],
      clientInvocationId: "invocation",
      commandId: "sessions",
      path: ["sessions"],
      raw: "/sessions",
      rawArgs: "",
      surface: "tui",
    });
    const event = question("picker", { clientInvocationId: "invocation" });
    views.observeEvent(event);
    expect(views.routeEventForClient(event, "b")).toBeUndefined();
    // An open picker is not work: the other window may still operate.
    expect(views.ownership.isOccupiedFor("b", "root")).toBe(false);
    expect(views.disconnectClient("a")).toEqual(["picker"]);
    expect(views.pendingSessionInteractions("b")).toEqual([]);
  });

  it("refuses a permission choice made after another window took the session", async () => {
    const { views, respondInteraction, answer } = twoWindows();
    views.prepareCommandInvocation("a", {
      argv: [],
      clientInvocationId: "invocation",
      commandId: "permission",
      path: ["permission"],
      raw: "/permission",
      rawArgs: "",
      sessionId: "root",
      surface: "tui",
    });
    views.observeEvent(question("level", { clientInvocationId: "invocation" }));
    await views.ownership.operate("b", "root", () => Promise.resolve());
    const at = { startedAt: timestamp, updatedAt: timestamp };
    const run = { id: "run", sessionId: "root", ...at };
    views.observeEvent({
      type: "run.updated",
      run: { ...run, status: { kind: "running", runId: "run" } },
    });
    await expect(answer("a", "level")).rejects.toMatchObject({
      code: "SESSION_OCCUPIED",
    });
    expect(respondInteraction).not.toHaveBeenCalled();
    // The picker stays usable once the session is free again.
    views.observeEvent({
      type: "run.updated",
      run: { ...run, status: { kind: "idle" } },
    });
    await expect(answer("a", "level")).resolves.toBeUndefined();
    expect(respondInteraction).toHaveBeenCalledTimes(1);
  });
});
