import { describe, expect, it } from "vitest";
import type { UiEvent } from "ohbaby-sdk";
import {
  createDaemonRpcFailure,
  createDaemonRpcRequest,
  createDaemonRpcSuccess,
  DAEMON_RPC_METHODS,
  parseDaemonRpcRequest,
  parseDaemonSseEvent,
} from "./protocol.js";

describe("daemon protocol", () => {
  it("creates serializable rpc requests", () => {
    expect(
      createDaemonRpcRequest({
        clientId: "client_1",
        id: "rpc_1",
        method: "getSnapshot",
        params: [],
      }),
    ).toEqual({
      clientId: "client_1",
      id: "rpc_1",
      method: "getSnapshot",
      params: [],
    });
  });

  it("accepts supported rpc methods and rejects unknown methods", () => {
    expect(
      parseDaemonRpcRequest({
        clientId: "client_1",
        id: "rpc_1",
        method: "initializeClient",
        params: [{ resumeSessionId: "session_1" }],
      }),
    ).toEqual({
      clientId: "client_1",
      id: "rpc_1",
      method: "initializeClient",
      params: [{ resumeSessionId: "session_1" }],
    });

    expect(() =>
      parseDaemonRpcRequest({
        clientId: "client_1",
        id: "rpc_1",
        method: "unknown",
        params: [],
      }),
    ).toThrow("Unsupported daemon rpc method");
  });

  it("requires a non-empty UiRun id for abortRun", () => {
    const request = {
      clientId: "client_1",
      id: "rpc_abort",
      method: "abortRun",
    } as const;

    expect(() => parseDaemonRpcRequest({ ...request, params: [] })).toThrow(
      "abortRun requires a non-empty runId",
    );
    expect(() => parseDaemonRpcRequest({ ...request, params: ["  "] })).toThrow(
      "abortRun requires a non-empty runId",
    );
    expect(
      parseDaemonRpcRequest({ ...request, params: ["run_1"] }),
    ).toMatchObject({ method: "abortRun", params: ["run_1"] });
  });

  it("round-trips success and failure responses through JSON", () => {
    const success = createDaemonRpcSuccess("rpc_1", {
      activeSessionId: null,
    });
    const failure = createDaemonRpcFailure("rpc_2", new TypeError("bad rpc"));

    expect(JSON.parse(JSON.stringify(success))).toEqual({
      id: "rpc_1",
      ok: true,
      result: { activeSessionId: null },
    });
    expect(JSON.parse(JSON.stringify(failure))).toEqual({
      error: {
        message: "bad rpc",
        name: "TypeError",
      },
      id: "rpc_2",
      ok: false,
    });
  });

  it("serializes structured scheduler errors without losing their source", () => {
    const error = Object.assign(new Error("queue full"), {
      code: "QUEUE_FULL",
      limit: 100,
      retryable: true,
      source: "scheduler" as const,
    });

    expect(createDaemonRpcFailure("rpc_queue", error)).toMatchObject({
      error: {
        code: "QUEUE_FULL",
        limit: 100,
        message: "queue full",
        retryable: true,
        source: "scheduler",
      },
      id: "rpc_queue",
      ok: false,
    });
  });

  it("parses supported SSE event envelopes", () => {
    const uiEvent: UiEvent = {
      session: {
        createdAt: "2026-06-12T00:00:00.000Z",
        id: "session_1",
        messages: [],
        title: "Session",
        updatedAt: "2026-06-12T00:00:00.000Z",
      },
      type: "session.updated",
    };

    expect(
      parseDaemonSseEvent({
        type: "hello",
        permissionEpoch: "test-epoch",
        rootSessionId: null,
        bindingGeneration: 1,
        clientId: "client_1",
      }),
    ).toEqual({
      clientId: "client_1",
      type: "hello",
      permissionEpoch: "test-epoch",
      rootSessionId: null,
      bindingGeneration: 1,
    });
    expect(parseDaemonSseEvent({ type: "ui.event", event: uiEvent })).toEqual({
      event: uiEvent,
      type: "ui.event",
    });
    expect(
      parseDaemonSseEvent({ type: "error", message: "stream died" }),
    ).toEqual({ message: "stream died", type: "error" });
  });

  it("covers every CoreAPI method", () => {
    expect(DAEMON_RPC_METHODS).toEqual([
      "getSnapshot",
      "listSubagentExecutions",
      "listShellJobs",
      "getShellJobOutput",
      "readShellJobLog",
      "stopShellJob",
      "abandonShellJob",
      "listSubagentInstances",
      "stopSubagent",
      "getSubagentExecutionView",
      "getSubagentConversationView",
      "watchSubagentConversation",
      "unwatchSubagentConversation",
      "getSessionView",
      "getSessionHistory",
      "getSessionControl",
      "getPromptReceipt",
      "getSessionIndex",
      "exportSession",
      "getSelectedSessionId",
      "getPermissionSnapshot",
      "createSession",
      "selectSession",
      "initializeClient",
      "disconnectClient",
      "getContextWindowUsage",
      "listCommands",
      "submitPromptAccepted",
      "editQueuedPrompt",
      "resubmitRetainedPrompt",
      "cancelQueuedPrompt",
      "steerQueuedPrompt",
      "resendSteerInput",
      "acquirePromptEditLease",
      "renewPromptEditLease",
      "releasePromptEditLease",
      "waitForPrompt",
      "compactSession",
      "archiveSession",
      "forkSession",
      "rewindSession",
      "previewRewind",
      "checkUndoRewind",
      "undoRewind",
      "openSideChat",
      "listSideChats",
      "closeSideChat",
      "updateSessionReasoning",
      "renameSession",
      "markSessionSeen",
      "updateSessionModel",
      "selectDefaultModel",
      "selectSubagentModel",
      "getCurrentModel",
      "probeModelContextWindow",
      "connectModel",
      "setSearchApiKey",
      "setPermission",
      "executeCommand",
      "respondPermission",
      "respondInteraction",
      "abortRun",
    ]);
  });
});
