// eslint-disable-next-line no-restricted-imports -- Test resolves Ink's Chalk instance to verify actual ANSI color output.
import { createRequire } from "node:module";
import { dirname } from "node:path";
import { pathToFileURL } from "node:url";
import chalk from "chalk";
import { applyTuiEvent, createStateFromSnapshot } from "./store/events.js";
// eslint-disable-next-line no-restricted-imports -- This contract fixture uses the real durable-operation behavior; production TUI only calls the SDK.
import { InMemoryPromptSubmissionStore } from "../../../ohbaby-agent/src/runtime/prompt-scheduler/in-memory-store.js";
import type { UiSessionView } from "ohbaby-sdk";
import { render as renderInk } from "ink-testing-library";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type {
  UiCommandInvocation,
  UiCompletedPromptSubmission,
  UiConnectModelResult,
  UiContextWindowUsage,
  UiEvent,
  UiEventHandler,
  UiPermissionEvent,
  UiPermissionRequest,
  UiPermissionSnapshot,
  UiPromptCompletion,
  UiPromptReceipt,
  UiPromptTerminalStatus,
  UiSetSearchApiKeyResult,
  UiRun,
  UiSnapshot,
} from "ohbaby-sdk";
import {
  NEW_SESSION_CLEAR_SEQUENCE,
  SESSION_VIEW_CLEAR_SEQUENCE,
} from "./app.js";
import { OhbabyTerminalApp } from "./index.js";
import { renderOhbabyLogo } from "./render/logo.js";
import { createTheme } from "./theme/index.js";
// eslint-disable-next-line no-restricted-imports -- Export acceptance must use the production command catalog, not a duplicated fixture.
import {
  buildCommandCatalog,
  filterCommandCatalogBySurface,
} from "../../../ohbaby-agent/src/commands/catalog.js";
import * as exportSaving from "./session-export/save-export.js";
import {
  fakeTaskClient,
  typicalRows,
} from "./components/background-tasks/test-fixtures.js";
import type {
  TerminalClient,
  TuiCommandCatalog,
  TuiCommandSpec,
} from "./store/snapshot.js";

vi.mock("./pending-prompts.js", () => ({
  createPendingPromptStorage: (): { read(): never[]; write(): void } => ({
    read: (): never[] => [],
    write: (): void => undefined,
  }),
}));

function snapshot(): UiSnapshot {
  return {
    activeSessionId: "session_1",
    permissions: [],
    runs: [],
    sessions: [
      {
        createdAt: "2026-05-14T00:00:00.000Z",
        id: "session_1",
        executionMode: "auto",
        permissionLevel: "default",
        messages: [
          {
            createdAt: "2026-05-14T00:00:01.000Z",
            id: "message_1",
            parts: [{ text: "Hel", type: "text" }],
            role: "assistant",
          },
        ],
        title: "Main",
        updatedAt: "2026-05-14T00:00:02.000Z",
      },
    ],
    status: { kind: "idle" },
  };
}

function promptReceipt(promptId = "prompt_tui"): UiPromptReceipt {
  return {
    clientRequestId: `request_${promptId}`,
    createdAt: "2026-08-14T00:00:00.000Z",
    promptId,
    sessionId: "session_1",
    status: "queued",
    userMessageId: `message_${promptId}`,
  };
}

function completedPrompt(
  status: UiPromptTerminalStatus,
): UiCompletedPromptSubmission {
  const base = {
    clientRequestId: "request_terminal",
    createdAt: "2026-08-14T00:00:00.000Z",
    endedAt: "2026-08-14T00:00:02.000Z",
    promptId: "prompt_terminal",
    scopeKey: "/repo",
    sessionId: "session_1",
    text: "queued terminal",
    updatedAt: "2026-08-14T00:00:02.000Z",
    userMessageId: "message_terminal",
  };
  if (status === "failed" || status === "interrupted") {
    return {
      ...base,
      error: {
        code: status === "failed" ? "PROVIDER_FAILED" : "RUN_INTERRUPTED",
        message: status === "failed" ? "provider failed" : "run interrupted",
        retryable: status === "failed",
        source: status === "failed" ? "provider" : "runtime",
      },
      status,
    };
  }
  return { ...base, status };
}

function contextWindowUsage(
  sessionId = "session_1",
  currentTokens = 38_400,
): UiContextWindowUsage {
  return {
    contextWindowRatio: currentTokens / 1_000_000,
    contextWindowTokens: 1_000_000,
    currentTokens,
    estimatedAt: "2026-06-06T00:00:00.000Z",
    modelId: "fake-model",
    sessionId,
  };
}

const catalog: TuiCommandCatalog = {
  commands: [
    command({
      description: "Show current model",
      id: "models",
      path: ["models"],
    }),
    command({
      description: "Choose a session",
      id: "sessions",
      path: ["sessions"],
    }),
    command({
      description: "Start a new session",
      id: "new",
      path: ["new"],
    }),
    command({
      description: "Choose permission level",
      id: "permission",
      path: ["permission"],
    }),
  ],
  version: "v1",
};

const displayCommandCatalog: TuiCommandCatalog = {
  commands: [
    command({
      description: "Show status",
      id: "status",
      path: ["status"],
    }),
    command({
      description: "List available commands",
      id: "help",
      path: ["help"],
    }),
    command({
      description: "Show current model",
      id: "models",
      path: ["models"],
    }),
    command({
      description: "List MCP server status",
      id: "mcps",
      path: ["mcps"],
    }),
    command({
      description: "List available skills",
      id: "skills",
      path: ["skills"],
    }),
    command({
      description: "Start a new session",
      id: "new",
      path: ["new"],
    }),
  ],
  version: "display",
};

const connectCommandCatalog: TuiCommandCatalog = {
  commands: [
    command({
      description: "Connect a model provider",
      id: "connect",
      path: ["connect"],
    }),
  ],
  version: "connect",
};

const connectSearchCommandCatalog: TuiCommandCatalog = {
  commands: [
    command({
      description: "Connect a search provider",
      id: "connect-search",
      path: ["connect-search"],
    }),
  ],
  version: "connect-search",
};

const effortCommandCatalog: TuiCommandCatalog = {
  commands: [
    command({
      description: "Adjust reasoning",
      id: "effort",
      path: ["effort"],
    }),
  ],
  version: "effort",
};

const previousNoAnimation = process.env.OHBABY_TUI_NO_ANIM;
const mountedApps = new Set<ReturnType<typeof renderInk>>();

function render(
  tree: Parameters<typeof renderInk>[0],
): ReturnType<typeof renderInk> {
  const instance = renderInk(tree);
  const app = {
    ...instance,
    unmount(): void {
      if (!mountedApps.delete(app)) {
        return;
      }
      instance.unmount();
      instance.cleanup();
    },
  };
  mountedApps.add(app);
  return app;
}

beforeEach(() => {
  // Disable spinner/shimmer intervals: these content-level contract tests do not
  // assert animation, and leaked timers from un-unmounted running-state apps
  // otherwise pollute later tests.
  process.env.OHBABY_TUI_NO_ANIM = "1";
});

afterEach(() => {
  for (const app of [...mountedApps]) {
    app.unmount();
  }
  vi.restoreAllMocks();
  if (previousNoAnimation === undefined) {
    delete process.env.OHBABY_TUI_NO_ANIM;
  } else {
    process.env.OHBABY_TUI_NO_ANIM = previousNoAnimation;
  }
});

describe("session export through the real TUI command catalog", () => {
  const exportCatalog = filterCommandCatalogBySurface(
    buildCommandCatalog(),
    "tui",
  );

  it.each([
    ["/export", "html"],
    ["/export html", "html"],
    ["/export jsonl", "jsonl"],
  ] as const)(
    "resolves %s and saves on the TUI machine",
    async (input, format) => {
      const client = createFakeClient(snapshot(), exportCatalog);
      const exportSession = vi
        .spyOn(client, "exportSession")
        .mockResolvedValue({
          filename: `fixture.${format}`,
          content: "export fixture",
          mimeType: "text/plain",
          messageCount: 2,
        });
      const save = vi
        .spyOn(exportSaving, "saveExportFile")
        .mockResolvedValue(`/temporary/Downloads/fixture.${format}`);
      const app = render(
        <OhbabyTerminalApp
          client={client}
          subscribeEvents={client.subscribeEvents}
        />,
      );
      await flush();
      app.stdin.write(input);
      await flush();
      app.stdin.write("\r");
      const frame = await waitForFrame(app, (value) =>
        value.includes("Exported 2 messages"),
      );
      expect(frame).toContain("notice Session exported:");
      expect(frame.replace(/\s+/g, " ")).toContain("review it before sharing");
      expect(exportSession).toHaveBeenCalledTimes(1);
      expect(exportSession).toHaveBeenCalledWith({
        sessionId: "session_1",
        format,
      });
      expect(save).toHaveBeenCalledWith(
        expect.objectContaining({
          filename: `fixture.${format}`,
          content: "export fixture",
        }),
      );
      expect(client.executeCommand).not.toHaveBeenCalled();
      expect(client.submitPromptAccepted).not.toHaveBeenCalled();
    },
  );

  it.each(["/export foo", "/export html extra"])(
    "rejects %s without export or prompt calls",
    async (input) => {
      const client = createFakeClient(snapshot(), exportCatalog);
      const exportSession = vi.spyOn(client, "exportSession");
      const save = vi.spyOn(exportSaving, "saveExportFile");
      const app = render(
        <OhbabyTerminalApp
          client={client}
          subscribeEvents={client.subscribeEvents}
        />,
      );
      await flush();
      app.stdin.write(input);
      await flush();
      app.stdin.write("\r");
      await waitForFrame(app, (value) =>
        value.includes("Usage: /export [html|jsonl]"),
      );
      expect(exportSession).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
      expect(client.executeCommand).not.toHaveBeenCalled();
      expect(client.submitPromptAccepted).not.toHaveBeenCalled();
    },
  );

  it.each([
    [
      new Error("Unsupported daemon rpc method: exportSession"),
      "not supported",
    ],
    [Object.assign(new Error("Not Found"), { status: 404 }), "not supported"],
    [new Error("Session storage is not available"), "not supported"],
    [
      Object.assign(new Error("empty"), { code: "EMPTY_SESSION" }),
      "Nothing to export",
    ],
    [
      Object.assign(new Error("permission denied"), { code: "EACCES" }),
      "permission denied",
    ],
  ])("shows export failures and never saves: %s", async (error, message) => {
    const client = createFakeClient(snapshot(), exportCatalog);
    vi.spyOn(client, "exportSession").mockRejectedValue(error);
    const save = vi.spyOn(exportSaving, "saveExportFile");
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await flush();
    app.stdin.write("/export");
    await flush();
    app.stdin.write("\r");
    await waitForFrame(app, (value) => value.includes(message));
    expect(save).not.toHaveBeenCalled();
  });

  it("reports a local save failure after a successful backend export", async () => {
    const client = createFakeClient(snapshot(), exportCatalog);
    vi.spyOn(client, "exportSession").mockResolvedValue({
      filename: "fixture.html",
      content: "fixture",
      mimeType: "text/html",
      messageCount: 2,
    });
    vi.spyOn(exportSaving, "saveExportFile").mockRejectedValue(
      Object.assign(new Error("disk full"), { code: "ENOSPC" }),
    );
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await flush();
    app.stdin.write("/export");
    await flush();
    app.stdin.write("\r");
    const frame = await waitForFrame(app, (value) =>
      value.includes("disk full"),
    );
    expect(frame).toContain("Export failed:");
    expect(frame).not.toContain("Session exported:");
  });

  it("reports no active session without contacting the export backend", async () => {
    const client = createFakeClient(
      { ...snapshot(), activeSessionId: null, sessions: [] },
      exportCatalog,
    );
    const exportSession = vi.spyOn(client, "exportSession");
    const save = vi.spyOn(exportSaving, "saveExportFile");
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await flush();
    app.stdin.write("/export");
    await flush();
    app.stdin.write("\r");
    await waitForFrame(app, (value) => value.includes("No session to export"));
    expect(exportSession).not.toHaveBeenCalled();
    expect(save).not.toHaveBeenCalled();
  });

  it("shows the production export argument hint in completion", async () => {
    const client = createFakeClient(snapshot(), exportCatalog);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await flush();
    app.stdin.write("/expo");
    await waitForFrame(app, (value) => value.includes("/export [html|jsonl]"));
  });
});

describe("OhbabyTerminalApp", () => {
  it("shows startup and active diagnostics warnings inside the TUI", async () => {
    const client = createFakeClient(snapshot());
    let diagnosticsUnavailable: (() => void) | undefined;
    const unsubscribe = vi.fn();
    const app = render(
      <OhbabyTerminalApp
        client={client}
        initialNotices={["Legacy configuration needs attention."]}
        subscribeDiagnosticsUnavailable={(listener) => {
          diagnosticsUnavailable = listener;
          return unsubscribe;
        }}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    expect(app.lastFrame()).toContain("Startup warning");
    expect(app.lastFrame()).toContain("Legacy configuration needs attention.");

    diagnosticsUnavailable?.();
    await flush();
    expect(app.lastFrame()).toContain("Diagnostics");
    expect(app.lastFrame()).toContain("unavailable:");
    expect(app.lastFrame()).toContain("File logging became unavailable;");
    expect(app.lastFrame()?.replace(/\s+/g, " ")).toContain(
      "continuing without it.",
    );

    app.unmount();
    expect(unsubscribe).toHaveBeenCalledTimes(1);
  });

  it("defaults to a Tasks summary and preserves the chosen summary through approvals", async () => {
    const todos = Array.from({ length: 10 }, (_, index) => ({
      content: `todo ${String(index + 1)}`,
      status: index === 0 ? ("in_progress" as const) : ("pending" as const),
    }));
    const client = createFakeClient({
      ...snapshot(),
      runs: [
        {
          id: "run_1",
          sessionId: "session_1",
          startedAt: "2026-05-14T00:00:03.000Z",
          status: { kind: "running", runId: "run_1" },
          updatedAt: "2026-05-14T00:00:03.000Z",
        },
      ],
      status: { kind: "running", runId: "run_1" },
      todos: [{ sessionId: "session_1", todos, visible: true }],
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    expect(app.lastFrame()).toContain("Tasks 0/10 completed · Ctrl+T expand");
    expect(app.lastFrame()).not.toContain("todo 10");
    app.stdin.write("\u0014");
    await flush();
    expect(app.lastFrame()).toContain("todo 10");
    expect(app.lastFrame()).toContain("Tasks 0/10 completed");
    app.stdin.write("\u0014");
    await flush();
    expect(app.lastFrame()).toContain("Tasks 0/10 completed · Ctrl+T expand");
    expect(app.lastFrame()).not.toContain("todo 1");

    client.emit({
      request: {
        sessionId: "session_1",
        rootSessionId: "session_1",
        callId: "call_test",
        messageId: "message_test",
        createdAt: 100,
        choices: [{ id: "allow", intent: "allow", label: "Allow" }],
        description: "Run command",
        id: "permission_1",
        runId: "run_1",
        title: "Permission",
      },
      type: "permission.requested",
      permissionEpoch: "epoch",
      rootSessionId: "session_1",
      permissionRevision: 1,
    });
    await flush();
    expect(app.lastFrame()).not.toContain("Tasks");
    expect(app.lastFrame()).not.toContain("todo 10");
    expect(app.lastFrame()).toContain("Permission");

    client.emit({
      requestId: "permission_1",
      type: "permission.resolved",
      permissionEpoch: "epoch",
      rootSessionId: "session_1",
      permissionRevision: 2,
      sessionId: "session_1",
      reason: "once",
    });
    await flush();
    expect(app.lastFrame()).toContain("Tasks 0/10 completed · Ctrl+T expand");
    expect(app.lastFrame()).not.toContain("todo 10");

    client.emit({
      sessionId: "session_1",
      todos,
      type: "todo.updated",
      visible: false,
    });
    await flush();
    expect(app.lastFrame()).not.toContain("Tasks");

    client.emit({
      sessionId: "session_1",
      todos,
      type: "todo.updated",
      visible: true,
    });
    await flush();
    expect(app.lastFrame()).toContain("Tasks 0/10 completed · Ctrl+T expand");
    expect(app.lastFrame()).not.toContain("todo 10");
    app.unmount();
  });

  it("hides confirmed stopped Tasks and explicitly reviews raw hidden unfinished todos", async () => {
    const initial = snapshot();
    const run = {
      id: "run_tasks",
      sessionId: "session_1",
      startedAt: "2026-05-14T00:00:03Z",
      updatedAt: "2026-05-14T00:00:03Z",
      status: { kind: "running" as const, runId: "run_tasks" },
    };
    const todos = [
      { content: "unfinished task", status: "in_progress" as const },
    ];
    const client = createFakeClient({
      ...initial,
      runs: [run],
      status: run.status,
      todos: [{ sessionId: "session_1", visible: true, todos }],
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await waitForFrame(app, (frame) => frame.includes("Tasks 0/1 completed"));
    app.stdin.write("\u0014");
    await waitForFrame(app, (frame) => frame.includes("unfinished task"));
    client.emit({
      type: "runtime.updated",
      status: {
        kind: "error",
        message: "connection unknown",
        recoverable: true,
      },
    });
    await flush();
    expect(app.lastFrame()).toContain("unfinished task");
    client.emit({
      type: "run.updated",
      run: {
        ...run,
        endedAt: "2026-05-14T00:00:05Z",
        status: { kind: "idle" },
        terminalReason: "interrupted",
      },
    });
    client.emit({
      type: "todo.updated",
      sessionId: "session_1",
      visible: false,
      todos,
    });
    await flush();
    expect(app.lastFrame()).not.toContain("Tasks");
    app.stdin.write("\u0014");
    await flush();
    expect(app.lastFrame()).toContain("Tasks · Stopped 0/1 completed");
    expect(app.lastFrame()).toContain("● unfinished task");
    app.stdin.write("\u0014");
    await flush();
    expect(app.lastFrame()).not.toContain("Tasks");
    app.unmount();
  });

  it("retains a same-run Tasks choice across session return and child completion, resetting for a real new run", async () => {
    const initial = snapshot();
    const run = {
      id: "run_tasks",
      sessionId: "session_1",
      startedAt: "2026-05-14T00:00:03Z",
      updatedAt: "2026-05-14T00:00:03Z",
      status: { kind: "running" as const, runId: "run_tasks" },
    };
    const value: UiSnapshot = {
      ...initial,
      runs: [run],
      status: run.status,
      todos: [
        {
          sessionId: "session_1",
          visible: true,
          todos: [{ content: "parent task", status: "pending" }],
        },
      ],
    };
    const client = createFakeClient(value);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await waitForFrame(app, (frame) => frame.includes("Tasks 0/1 completed"));
    app.stdin.write("\u0014");
    await waitForFrame(app, (frame) => frame.includes("parent task"));
    app.stdin.write("\u0014");
    await flush();
    expect(app.lastFrame()).toContain("Tasks 0/1 completed · Ctrl+T expand");
    const other = { ...initial.sessions[0], id: "session_2" };
    client.installSourceSnapshot({
      ...value,
      activeSessionId: "session_2",
      sessions: [...initial.sessions, other],
      status: { kind: "idle" },
    });
    await flush();
    expect(app.lastFrame()).not.toContain("Tasks");
    client.installSourceSnapshot(value);
    await flush();
    expect(app.lastFrame()).toContain("Tasks 0/1 completed · Ctrl+T expand");
    client.emit({
      type: "run.updated",
      run: {
        ...run,
        id: "child_run",
        sessionId: "child_session",
        endedAt: "2026-05-14T00:00:05Z",
        status: { kind: "idle" },
      },
    });
    await flush();
    expect(app.lastFrame()).toContain("Tasks 0/1 completed · Ctrl+T expand");
    client.installSourceSnapshot({
      ...value,
      runs: [
        {
          ...run,
          id: "new_parent",
          startedAt: "2026-05-14T00:00:06Z",
          status: { kind: "running", runId: "new_parent" },
        },
      ],
      status: { kind: "running", runId: "new_parent" },
    });
    client.emit({
      type: "run.updated",
      run: {
        ...run,
        id: "new_parent",
        startedAt: "2026-05-14T00:00:06Z",
        status: { kind: "running", runId: "new_parent" },
      },
    });
    await flush();
    expect(app.lastFrame()).toContain("Tasks 0/1 completed · Ctrl+T expand");
    expect(app.lastFrame()).not.toContain("parent task");
    app.unmount();
  });

  it("can manually review retained hidden todos in a confirmed idle session without run records", async () => {
    const client = createFakeClient({
      ...snapshot(),
      runs: [],
      status: { kind: "idle" },
      todos: [
        {
          sessionId: "session_1",
          visible: false,
          todos: [{ content: "retained fact", status: "pending" }],
        },
      ],
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await flush();
    expect(app.lastFrame()).not.toContain("Tasks");
    app.stdin.write("\u0014");
    await flush();
    expect(app.lastFrame()).toContain("Tasks · Stopped 0/1 completed");
    expect(app.lastFrame()).toContain("retained fact");
    app.unmount();
  });

  it("renders an empty-state logo and branded prompt", async () => {
    const client = createFakeClient({
      activeSessionId: null,
      permissions: [],
      runs: [],
      sessions: [],
      status: { kind: "idle" },
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();

    const logoAnchor = renderOhbabyLogo({ maxWidth: 80 })[0]?.trim();
    expect(app.lastFrame()).toContain("─");
    expect(app.lastFrame()).not.toMatch(/╭|╰/u);
    expect(app.lastFrame()).toContain(logoAnchor);
    expect(app.lastFrame()).not.toContain("___  _   _");
    expect(app.lastFrame()).toContain(">");
    expect(app.lastFrame()).not.toContain("▌");
    expect(app.lastFrame()).not.toContain("> message");
    expect(app.lastFrame()).not.toContain("ohbaby >");
    expect(app.lastFrame()).not.toContain("single-process coding agent");
    expect(app.lastFrame()).not.toContain("/ for commands");
  });

  it("shows the launch directory in the footer before a session exists", async () => {
    const client = createFakeClient({
      activeSessionId: null,
      permissions: [],
      runs: [],
      sessions: [],
      status: { kind: "idle" },
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
        pendingPromptWorkspace="/launch/project"
      />,
    );

    await flush();

    expect(app.lastFrame()).toContain("/launch/project");
  });

  it("renders typed prompt text without adding a cursor glyph to the buffer", async () => {
    const client = createFakeClient(snapshot());
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    app.stdin.write("hello");
    await flush();

    expect(app.lastFrame()).toContain("> hello");
    expect(app.lastFrame()).not.toContain("▌");

    app.stdin.write("\u001B[H");
    await flush();

    expect(app.lastFrame()).toContain("> hello");
    expect(app.lastFrame()).not.toContain("▌");

    app.stdin.write("\u001B[F");
    await flush();

    expect(app.lastFrame()).toContain("> hello");
    expect(app.lastFrame()).not.toContain("▌");
    expect(app.lastFrame()).not.toContain("> hello |");
    expect(app.lastFrame()).not.toContain("ohbaby >");
  });

  it("treats terminal delete control fallbacks as editor deletion", async () => {
    const client = createFakeClient(snapshot());
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    app.stdin.write("hello");
    await flush();
    app.stdin.write("\u001B[P");
    await flush();

    expect(app.lastFrame()).toContain("> hell");
    expect(app.lastFrame()).not.toContain("[P");
  });

  it("does not clear the transcript surface while editing the prompt or receiving runtime updates", async () => {
    const client = createFakeClient(snapshot());
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    const frameCount = app.stdout.frames.length;
    app.stdin.write("hello");
    await flush();
    app.stdin.write("\u001B[P");
    await flush();
    client.emit({
      status: { kind: "running", runId: "run_prompt_edit" },
      timestamp: Date.now(),
      type: "runtime.updated",
    });
    await flush();

    expect(app.lastFrame()).toContain("> hell");
    expect(app.stdout.frames.slice(frameCount).join("")).not.toContain(
      SESSION_VIEW_CLEAR_SEQUENCE,
    );
    app.unmount();
  });

  it("renders assistant markdown through the terminal markdown renderer", async () => {
    const baseSnapshot = snapshot();
    const client = createFakeClient({
      ...baseSnapshot,
      sessions: [
        {
          ...baseSnapshot.sessions[0],
          messages: [
            {
              createdAt: "2026-05-14T00:00:01.000Z",
              id: "message_markdown",
              parts: [{ text: "# Heading\n\n- **item**", type: "text" }],
              role: "assistant",
            },
          ],
        },
      ],
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();

    expect(app.lastFrame()).toContain("Heading");
    expect(app.lastFrame()).not.toContain("-------");
    expect(app.lastFrame()).toContain("- item");
    expect(app.lastFrame()).not.toContain("# Heading");
    expect(app.lastFrame()).not.toContain("**item**");
  });

  it("refreshes and renders active session context window usage", async () => {
    const usage = contextWindowUsage();
    const client = {
      ...createFakeClient(snapshot()),
      getContextWindowUsage: vi.fn(() => Promise.resolve(usage)),
    };
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    await waitForFrame(app, (frame) => frame.includes("4% 38.4k/1m"));

    expect(client.getContextWindowUsage).toHaveBeenCalledWith({
      sessionId: "session_1",
    });
  });

  it("queries context after the selected session view installs and not on text deltas", async () => {
    const base = createFakeClient(snapshot());
    if (!base.getSessionView) throw new Error("Missing session-view fixture");
    const view = await base.getSessionView({ sessionId: "session_1" });
    const initialView = createDeferred<UiSessionView>();
    const usage = contextWindowUsage();
    const client = {
      ...base,
      getSessionView: vi.fn(() => initialView.promise),
      getContextWindowUsage: vi.fn(() => Promise.resolve(usage)),
    };
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await waitForFrame(app, (frame) => frame.includes("Syncing session"));
    expect(client.getContextWindowUsage).not.toHaveBeenCalled();
    initialView.resolve(view);
    await waitForFrame(app, (frame) => frame.includes("4% 38.4k/1m"));
    expect(client.getContextWindowUsage).toHaveBeenCalledTimes(1);
    client.emit({
      type: "message.part.delta",
      sessionId: "session_1",
      messageId: "message_1",
      delta: "lo",
    });
    await waitForFrame(app, (frame) => frame.includes("Hello"));
    expect(client.getContextWindowUsage).toHaveBeenCalledTimes(1);
    app.unmount();
  });

  it("renders compact active goal status near the prompt", async () => {
    const client = createFakeClient({
      ...snapshot(),
      goals: [
        {
          goal: {
            objective: "finish goal UI",
            turnsUsed: 7,
            wallClockMs: 192000,
            status: "active",
            turnBudget: 20,
          },
          sessionId: "session_1",
        },
      ],
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();

    expect(app.lastFrame()).toContain("goal active · 3m 12s · 7/20 turns");
    Object.defineProperty(app.stdout, "columns", { get: () => 40 });
    app.stdout.emit("resize");
    await flush();
    expect(app.lastFrame()).toContain("goal active · 3m 12s · 7/20 turns");

    expect(app.lastFrame()).not.toContain("finish goal UI");
  });

  it("renders compact paused goal status near the prompt", async () => {
    const client = createFakeClient({
      ...snapshot(),
      goals: [
        {
          goal: {
            objective: "finish goal UI",
            turnsUsed: 7,
            wallClockMs: 192000,
            pauseReason: "interrupted",
            status: "paused",
          },
          sessionId: "session_1",
        },
      ],
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();

    expect(app.lastFrame()).toContain("goal paused · 3m 12s · 7 turns");
    expect(app.lastFrame()).not.toContain("interrupted");
  });

  it("renders blocked goal status using the existing warning color", async () => {
    // Ink and the CLI may use different Chalk versions. Enable the renderer's
    // instance too, so the contract checks the actual terminal escape codes.
    const require = createRequire(import.meta.url);
    const inkChalkPath = require.resolve("chalk", {
      paths: [dirname(require.resolve("ink"))],
    });
    // eslint-disable-next-line no-restricted-syntax -- Test imports only Ink's Chalk renderer dependency to verify ANSI output.
    const inkChalkModule = (await import(
      pathToFileURL(inkChalkPath).href
    )) as typeof import("chalk");
    const inkChalk = inkChalkModule.default;
    const previousLevel = chalk.level;
    const previousInkLevel = inkChalk.level;
    chalk.level = 3;
    inkChalk.level = 3;
    vi.stubEnv("FORCE_COLOR", "3");
    vi.stubEnv("OHBABY_TUI_THEME", "dark");
    vi.stubEnv("NO_COLOR", undefined);
    const client = createFakeClient({
      ...snapshot(),
      goals: [
        {
          sessionId: "session_1",
          goal: {
            objective: "finish goal UI",
            turnsUsed: 7,
            wallClockMs: 192000,
            status: "blocked",
            pauseReason: "budget reached",
          },
        },
      ],
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    try {
      await flush();
      expect(app.lastFrame()).toContain(
        chalk.hex(createTheme("dark", 3).status.warning)(
          "goal blocked · 3m 12s · 7 turns",
        ),
      );
      expect(app.lastFrame()).not.toContain("budget reached");
    } finally {
      app.unmount();
      chalk.level = previousLevel;
      inkChalk.level = previousInkLevel;
      vi.unstubAllEnvs();
    }
  });

  it("does not render goal status without a goal for the active session", async () => {
    const client = createFakeClient(snapshot());
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();

    expect(app.lastFrame()).not.toContain("goal active");
    expect(app.lastFrame()).not.toContain("goal paused");
  });

  it("keeps cached context window usage and emits a warning notice when refresh fails", async () => {
    const usage = contextWindowUsage();
    const client = {
      ...createFakeClient({
        ...snapshot(),
        contextWindowUsages: [usage],
      }),
      getContextWindowUsage: vi.fn(() =>
        Promise.reject(new Error("usage offline")),
      ),
    };
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    const frame = await waitForFrame(
      app,
      (nextFrame) =>
        nextFrame.includes("4% 38.4k/1m") &&
        nextFrame.includes("Context unavailable"),
    );

    expect(frame).toContain("offline");
  });

  it("renders snapshot messages and applies assistant deltas", async () => {
    const client = createFakeClient(snapshot());
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    expect(app.lastFrame()).toContain("Hel");
    expect(app.lastFrame()).not.toContain("ohbaby");

    client.emit({
      delta: "lo",
      messageId: "message_1",
      sessionId: "session_1",
      type: "message.part.delta",
    });

    await waitForFrame(app, (frame) => frame.includes("Hello"));
  });

  it("renders historical user messages without a role label", async () => {
    const baseSnapshot = snapshot();
    const client = createFakeClient({
      ...baseSnapshot,
      sessions: [
        {
          ...baseSnapshot.sessions[0],
          messages: [
            {
              createdAt: "2026-05-14T00:00:01.000Z",
              id: "message_user",
              parts: [{ text: "please inspect the repo", type: "text" }],
              role: "user",
            },
          ],
        },
      ],
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();

    expect(app.lastFrame()).toContain("│ please inspect the repo");
    expect(app.lastFrame()).not.toContain("you");
  });

  it("hides reasoning bodies and Thought labels across message lifecycles", async () => {
    const baseSnapshot = snapshot();
    const client = createFakeClient({
      ...baseSnapshot,
      sessions: [
        {
          ...baseSnapshot.sessions[0],
          messages: [
            {
              completedAt: "2026-05-14T00:00:02.000Z",
              createdAt: "2026-05-14T00:00:01.000Z",
              id: "message_completed",
              parts: [
                { text: "completed reasoning details", type: "reasoning" },
              ],
              role: "assistant",
              status: "completed",
            },
            {
              createdAt: "2026-05-14T00:00:03.000Z",
              id: "message_streaming",
              parts: [
                { text: "streaming reasoning details", type: "reasoning" },
              ],
              role: "assistant",
              status: "streaming",
            },
            {
              createdAt: "2026-05-14T00:00:04.000Z",
              id: "message_legacy",
              parts: [{ text: "legacy reasoning details", type: "reasoning" }],
              role: "assistant",
            },
          ],
        },
      ],
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();

    expect(app.lastFrame()).not.toContain("Thought");
    expect(app.lastFrame()).not.toContain("completed reasoning details");
    expect(app.lastFrame()).not.toContain("streaming reasoning details");
    expect(app.lastFrame()).not.toContain("legacy reasoning details");
  });

  it("hides live reasoning events while retaining the visible assistant answer", async () => {
    const baseSnapshot = snapshot();
    const client = createFakeClient({
      ...baseSnapshot,
      sessions: [
        {
          ...baseSnapshot.sessions[0],
          messages: [
            {
              createdAt: "2026-05-14T00:00:01.000Z",
              id: "message_assistant",
              parts: [],
              role: "assistant",
              status: "streaming",
            },
          ],
        },
      ],
      status: { kind: "running", runId: "run_1" },
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    client.emit({
      content: "thinking through it",
      delta: "thinking through it",
      messageId: "message_assistant",
      sessionId: "session_1",
      type: "message.reasoning.delta",
    });
    await flush();

    expect(app.lastFrame()).not.toContain("thinking through it");

    client.emit({
      content: "thinking through it",
      messageId: "message_assistant",
      sessionId: "session_1",
      type: "message.reasoning.end",
    });
    await flush();

    expect(app.lastFrame()).not.toContain("Thought");
    expect(app.lastFrame()).not.toContain("thinking through it");

    client.emit({
      content: "Visible answer",
      delta: "Visible answer",
      messageId: "message_assistant",
      sessionId: "session_1",
      type: "message.part.delta",
    });
    await waitForFrame(app, (frame) => frame.includes("Visible answer"));

    expect(app.lastFrame()).not.toContain("Thought");
    expect(app.lastFrame()).toContain("Visible answer");

    client.emit({
      status: { kind: "idle" },
      timestamp: 2,
      type: "runtime.updated",
    });
    await waitForFrame(
      app,
      (frame) => frame.includes("Visible answer") && !frame.includes("Thought"),
    );
  });

  it("renders UI notices from the backend", async () => {
    const client = createFakeClient(snapshot());
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    client.emit({
      notice: {
        createdAt: "2026-05-19T00:00:00.000Z",
        id: "notice_1",
        key: "provider:missing-key",
        level: "error",
        message: "OPENAI_API_KEY is not configured",
        title: "Provider configuration failed",
      },
      timestamp: 1,
      type: "notice.emitted",
    });
    await flush();

    expect(app.lastFrame()).toContain("Provider configuration failed");
    expect(app.lastFrame()).toContain("OPENAI_API_KEY is not configured");
  });

  it("renders command notices between committed transcript and live tail", async () => {
    const baseSnapshot = snapshot();
    const client = createFakeClient({
      ...baseSnapshot,
      sessions: [
        {
          ...baseSnapshot.sessions[0],
          messages: [
            {
              createdAt: "2026-05-14T00:00:01.000Z",
              id: "message_user",
              parts: [{ text: "committed prompt", type: "text" }],
              role: "user",
            },
            {
              createdAt: "2026-05-14T00:00:02.000Z",
              id: "message_live",
              parts: [{ text: "live answer", type: "text" }],
              role: "assistant",
              status: "streaming",
            },
          ],
        },
      ],
      status: { kind: "running", runId: "run_1" },
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    client.emit({
      clientInvocationId: "invoke_status",
      commandRunId: "command_status",
      output: { kind: "text", text: "command output" },
      timestamp: 1,
      type: "command.result.delivered",
    });
    await flush();

    const frame = app.lastFrame() ?? "";
    expect(frame.indexOf("committed prompt")).toBeLessThan(
      frame.indexOf("command output"),
    );
    expect(frame.indexOf("command output")).toBeLessThan(
      frame.indexOf("live answer"),
    );
  });

  it("shows a readable sync status when the initial session view fails", async () => {
    const client = {
      ...createFakeClient(snapshot()),
      getSessionView: vi.fn(() =>
        Promise.reject(new Error("session unavailable")),
      ),
    };
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();

    expect(app.lastFrame()).toContain("Syncing session");
    expect(app.lastFrame()).not.toContain("status: error");
  });

  it("projects execution recovery updates and lets a blocked draft submit retry", async () => {
    const baseClient = createFakeClient(snapshot());
    if (!baseClient.getSessionView)
      throw new Error("Missing session-view fixture");
    const initial = await baseClient.getSessionView({ sessionId: "session_1" });
    const client = {
      ...baseClient,
      getSessionView: vi.fn(() =>
        Promise.resolve({
          ...initial,
          executionRecovery: {
            status: "recovering" as const,
            message: "internal detail",
          },
        }),
      ),
    };
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await flush();
    expect(app.lastFrame()).toContain("Checking execution records…");
    app.stdin.write("retry draft");
    await flush();
    app.stdin.write("\r");
    await flush();
    expect(client.submitPromptAccepted).not.toHaveBeenCalled();
    client.emit({
      type: "session.changed",
      version: {
        ...initial.version,
        sessionRevision: initial.version.sessionRevision + 1,
      },
      executionRecovery: {
        status: "blocked",
        message: "Execution history repair failed",
      },
    });
    await flush();
    expect(app.lastFrame()).toContain("Execution history repair failed");
    expect(app.lastFrame()).toContain("retry draft");
    app.stdin.write("\r");
    await flush();
    expect(client.submitPromptAccepted).toHaveBeenCalledWith(
      "retry draft",
      expect.any(Object),
    );
    client.emit({
      type: "session.changed",
      version: {
        ...initial.version,
        sessionRevision: initial.version.sessionRevision + 2,
      },
      executionRecovery: { status: "ready" },
    });
    await flush();
    expect(app.lastFrame()).not.toContain("Execution history repair failed");
    expect(app.lastFrame()).not.toContain("Checking execution records…");
  });

  it("shows a readable status error when command catalog loading fails", async () => {
    const client = {
      ...createFakeClient(snapshot()),
      listCommands: vi.fn(() =>
        Promise.reject(new Error("command catalog unavailable")),
      ),
    };
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();

    expect(app.lastFrame()).toContain("error: command catalog unavailable");
    expect(app.lastFrame()).not.toContain("status: error");
  });

  it("renders permission state below the prompt and updates it from backend events", async () => {
    const client = createFakeClient({
      ...snapshot(),
      contextWindowUsages: [contextWindowUsage()],
      permission: {
        level: "default",
        mode: "auto",
        sessionRules: [],
      },
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    expect(app.lastFrame()).toContain("Auto · Ask for approval");
    expect(app.lastFrame()).not.toContain("session_1");
    expect(app.lastFrame()).toContain("4% 38.4k/1m");
    expect(app.lastFrame()).not.toContain("status: idle | session:");

    if (!client.getSessionView) throw new Error("Missing session view");
    const view = await client.getSessionView({ sessionId: "session_1" });
    client.emit({
      type: "session.changed",
      version: {
        ...view.version,
        sessionRevision: view.version.sessionRevision + 1,
      },
      session: {
        ...view.session,
        executionMode: "plan",
        permissionLevel: "full-access",
      },
    });
    client.emit({
      type: "permission.updated",
      sessionId: "session_1",
      permission: { level: "default", mode: "auto", sessionRules: [] },
    });
    await flush();

    expect(app.lastFrame()).toContain("Plan · Full access");
  });

  it("toggles execution mode with Shift+Tab", async () => {
    const client = createFakeClient({
      ...snapshot(),
      permission: {
        level: "default",
        mode: "auto",
        sessionRules: [],
      },
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    app.stdin.write("\u001B[Z");
    await flush();

    expect(client.executeCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        argv: [],
        commandId: "mode.toggle",
        path: ["mode", "toggle"],
        raw: "<shift-tab>",
        sessionId: "session_1",
        surface: "tui",
      }),
    );
  });

  it("handles the backend streaming event sequence without duplicating text", async () => {
    const client = createFakeClient({
      activeSessionId: null,
      permissions: [],
      runs: [],
      sessions: [],
      status: { kind: "idle" },
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    client.emit({
      session: {
        createdAt: "2026-05-14T00:00:00.000Z",
        id: "session_stream",
        executionMode: "auto",
        permissionLevel: "default",
        messages: [],
        title: "Streaming",
        updatedAt: "2026-05-14T00:00:00.000Z",
      },
      type: "session.updated",
    });
    client.emit({
      message: {
        createdAt: "2026-05-14T00:00:01.000Z",
        id: "message_user",
        parts: [{ text: "start", type: "text" }],
        role: "user",
      },
      sessionId: "session_stream",
      type: "message.appended",
    });
    client.emit({
      run: {
        id: "run_stream",
        sessionId: "session_stream",
        startedAt: "2026-05-14T00:00:02.000Z",
        status: { kind: "running", runId: "run_stream" },
        updatedAt: "2026-05-14T00:00:02.000Z",
      },
      type: "run.updated",
    });
    client.emit({
      message: {
        createdAt: "2026-05-14T00:00:03.000Z",
        id: "message_assistant",
        parts: [],
        role: "assistant",
      },
      sessionId: "session_stream",
      type: "message.appended",
    });
    client.emit({
      content: "Hel",
      delta: "Hel",
      messageId: "message_assistant",
      sessionId: "session_stream",
      type: "message.part.delta",
    });
    client.emit({
      content: "Hello",
      delta: "lo",
      messageId: "message_assistant",
      sessionId: "session_stream",
      type: "message.part.delta",
    });
    client.emit({
      run: {
        id: "run_stream",
        sessionId: "session_stream",
        startedAt: "2026-05-14T00:00:02.000Z",
        status: { kind: "idle" },
        updatedAt: "2026-05-14T00:00:04.000Z",
      },
      type: "run.updated",
    });
    await flush();

    expect(app.lastFrame()).toContain("Hello");
    expect(app.lastFrame()).not.toContain("Hellolo");
    expect(app.lastFrame()).not.toContain("ohbaby");
    expect(app.lastFrame()).toContain("Auto · Ask for approval");
    expect(app.lastFrame()).not.toContain("session_stream");
    expect(app.lastFrame()).not.toContain("status: idle | session:");
  });

  it("renders tool calls and tool result status without raw result output", async () => {
    const toolSnapshot = snapshot();
    const baseSession = toolSnapshot.sessions[0];
    const client = createFakeClient({
      ...toolSnapshot,
      sessions: [
        {
          ...baseSession,
          messages: [
            {
              createdAt: "2026-05-14T00:00:01.000Z",
              id: "message_tool",
              parts: [
                {
                  call: {
                    id: "call_1",
                    input: { command: "pwd" },
                    name: "bash",
                    status: "completed",
                  },
                  type: "tool-call",
                },
                {
                  result: {
                    callId: "call_1",
                    output: "D:/Projects",
                  },
                  type: "tool-result",
                },
              ],
              role: "assistant",
            },
          ],
        },
      ],
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();

    expect(app.lastFrame()).toContain("✓ Bash pwd");
    expect(app.lastFrame()).not.toContain("tool bash");
    expect(app.lastFrame()).not.toContain('input: {"command":"pwd"}');
    expect(app.lastFrame()).not.toContain("tool result");
    expect(app.lastFrame()).not.toContain("result hidden");
    expect(app.lastFrame()).not.toContain("output: D:/Projects");
    expect(app.lastFrame()).toContain("D:/Projects");
  });

  it("hides raw web search result bodies in tool rendering", async () => {
    const toolSnapshot = snapshot();
    const baseSession = toolSnapshot.sessions[0];
    const client = createFakeClient({
      ...toolSnapshot,
      sessions: [
        {
          ...baseSession,
          messages: [
            {
              createdAt: "2026-05-14T00:00:01.000Z",
              id: "message_search_tool",
              parts: [
                {
                  call: {
                    id: "call_search",
                    input: { query: "secret query" },
                    name: "web_search",
                    status: "completed",
                  },
                  type: "tool-call",
                },
                {
                  result: {
                    callId: "call_search",
                    output:
                      "Sensitive search body that should stay in model context only.",
                  },
                  type: "tool-result",
                },
              ],
              role: "assistant",
            },
          ],
        },
      ],
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();

    expect(app.lastFrame()).toContain("✓ Web Search secret query");
    expect(app.lastFrame()).not.toContain("tool web_search");
    expect(app.lastFrame()).not.toContain("tool result");
    expect(app.lastFrame()).not.toContain("result hidden");
    expect(app.lastFrame()).not.toContain("Sensitive search body");
  });

  it("merges failed tool results into the tool call line", async () => {
    const toolSnapshot = snapshot();
    const baseSession = toolSnapshot.sessions[0];
    const client = createFakeClient({
      ...toolSnapshot,
      sessions: [
        {
          ...baseSession,
          messages: [
            {
              createdAt: "2026-05-14T00:00:01.000Z",
              id: "message_failed_tool",
              parts: [
                {
                  call: {
                    id: "call_edit",
                    input: { file_path: "src/app.ts" },
                    name: "edit",
                    status: "failed",
                  },
                  type: "tool-call",
                },
                {
                  result: {
                    callId: "call_edit",
                    error: "permission denied",
                    output: "",
                  },
                  type: "tool-result",
                },
              ],
              role: "assistant",
            },
          ],
        },
      ],
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();

    expect(app.lastFrame()).toContain("✗ Edit src/app.ts");
    expect(app.lastFrame()).toContain("failed: permission denied");
    expect(app.lastFrame()).not.toContain("  Error permission denied");
  });

  it("uses readable runtime labels without raw run or permission ids", async () => {
    const client = createFakeClient({
      ...snapshot(),
      runs: [
        {
          id: "run_raw_123",
          sessionId: "session_1",
          startedAt: "2026-05-14T00:00:03.000Z",
          status: { kind: "running", runId: "run_raw_123" },
          updatedAt: "2026-05-14T00:00:03.000Z",
        },
      ],
      status: { kind: "running", runId: "run_raw_123" },
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    expect(app.lastFrame()).toContain("Auto · Ask for approval");
    expect(app.lastFrame()).not.toContain("session_1");
    expect(app.lastFrame()).not.toContain("status: running");
    expect(app.lastFrame()).not.toContain("run_raw_123");

    client.emit({
      request: {
        sessionId: "session_1",
        rootSessionId: "session_1",
        callId: "call_test",
        messageId: "message_test",
        createdAt: 100,
        choices: [
          { id: "allow_once", intent: "allow", label: "Allow once" },
          { id: "reject", intent: "deny", label: "Reject" },
        ],
        description: "tool:write",
        id: "permission_raw_123",
        runId: "run_raw_123",
        title: "Write file",
      },
      type: "permission.requested",
      permissionEpoch: "epoch",
      rootSessionId: "session_1",
      permissionRevision: 1,
    });
    await flush();

    expect(app.lastFrame()).toContain("Permission: Write file");
    expect(app.lastFrame()).not.toContain("status: waiting");
    expect(app.lastFrame()).not.toContain("permission_raw_123");
    expect(app.lastFrame()).toContain("Enter confirm");
    expect(app.lastFrame()).toContain("Esc reject");
    expect(app.lastFrame()).toContain("> Allow once");
    expect(app.lastFrame()).toContain("  Reject");
  });

  it("preserves a stable runtime error code in the user-facing label", async () => {
    const client = createFakeClient({
      ...snapshot(),
      status: {
        code: "MODEL_CONNECT_FAILED",
        kind: "error",
        message: "Model connection failed",
        recoverable: true,
      },
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    expect(app.lastFrame()).toContain(
      "error: [MODEL_CONNECT_FAILED] Model connection failed",
    );
  });

  it("shows the latest persisted prompt failure while the runtime stays idle", async () => {
    const client = createFakeClient({
      ...snapshot(),
      prompts: [completedPrompt("failed")],
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await waitForFrame(app, (frame) => frame.includes("provider failed"));
    expect(app.lastFrame()).toContain("PROVIDER_FAILED");
    expect(app.lastFrame()).toContain("Auto · Ask for approval");
    expect(app.lastFrame()).not.toContain("session_1");
  });

  it("clears an old prompt failure when a newer prompt starts", async () => {
    const client = createFakeClient({
      ...snapshot(),
      prompts: [completedPrompt("failed")],
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await waitForFrame(app, (frame) => frame.includes("provider failed"));
    client.emit({
      prompt: {
        clientRequestId: "request_next",
        createdAt: "2026-08-14T00:00:03.000Z",
        promptId: "prompt_next",
        scopeKey: "/repo",
        sessionId: "session_1",
        status: "starting",
        text: "next prompt",
        updatedAt: "2026-08-14T00:00:03.000Z",
        userMessageId: "message_next",
      },
      type: "prompt.updated",
    });
    await waitForFrame(app, (frame) => !frame.includes("provider failed"));
  });

  it("submits normal prompts with the active session id", async () => {
    const client = createFakeClient(snapshot());
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    app.stdin.write("hello");
    app.stdin.write("\r");
    await flush();

    expect(client.submitPromptAccepted).toHaveBeenCalledWith(
      "hello",
      expect.objectContaining({ sessionId: "session_1" }),
    );
    expect(client.waitForPrompt).not.toHaveBeenCalled();
    expect(client.submitPromptAndWait).not.toHaveBeenCalled();
  });

  it("browses prompt history without losing the current draft", async () => {
    const client = createFakeClient(snapshot());
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    app.stdin.write("first");
    app.stdin.write("\r");
    await flush();

    app.stdin.write("draft");
    app.stdin.write("\u001B[A");
    await flush();
    expect(app.lastFrame()).toContain("> first");

    app.stdin.write("\u001B[B");
    await flush();
    expect(app.lastFrame()).toContain("> draft");
  });

  it("clears accepted drafts and preserves another draft while receipt is unresolved", async () => {
    const client = createFakeClient(snapshot());
    client.submitPromptAccepted
      .mockImplementationOnce(
        () => new Promise<UiPromptReceipt>(() => undefined),
      )
      .mockRejectedValueOnce(new Error("A prompt is already running"));
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    app.stdin.write("first");
    app.stdin.write("\r");
    await flush();

    expect(client.submitPromptAccepted).toHaveBeenCalledWith(
      "first",
      expect.objectContaining({ sessionId: "session_1" }),
    );
    expect(app.lastFrame()).not.toContain("first");

    app.stdin.write("second");
    app.stdin.write("\r");
    await flush();
    await flush();

    expect(client.submitPromptAccepted).toHaveBeenCalledTimes(1);
    expect(app.lastFrame()).toContain("> second");
    expect(app.lastFrame()).toContain("Confirming submission…");
  });

  it("shows queued state for prompts submitted while a run is active", async () => {
    const queuedSubmit = createDeferred<UiPromptReceipt>();
    const client = createFakeClient({
      ...snapshot(),
      runs: [
        {
          id: "run_1",
          sessionId: "session_1",
          startedAt: "2026-05-14T00:00:03.000Z",
          status: { kind: "running", runId: "run_1" },
          updatedAt: "2026-05-14T00:00:03.000Z",
        },
      ],
      status: { kind: "running", runId: "run_1" },
    });
    client.submitPromptAccepted.mockReturnValueOnce(queuedSubmit.promise);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    app.stdin.write("follow up");
    app.stdin.write("\r");
    client.emit({
      prompt: {
        clientRequestId: "request_follow_up",
        createdAt: "2026-05-14T00:00:04.000Z",
        promptId: "prompt_follow_up",
        scopeKey: "/repo",
        sessionId: "session_1",
        status: "queued",
        text: "follow up",
        updatedAt: "2026-05-14T00:00:04.000Z",
        userMessageId: "message_follow_up",
      },
      type: "prompt.submitted",
    });
    await waitForFrame(app, (frame) => frame.includes("Queued"));

    expect(client.submitPromptAccepted).toHaveBeenCalledWith(
      "follow up",
      expect.objectContaining({ sessionId: "session_1" }),
    );
    expect(app.lastFrame()).toContain("follow up");

    queuedSubmit.resolve(promptReceipt("prompt_follow_up"));
    client.emit({
      prompt: {
        clientRequestId: "request_follow_up",
        createdAt: "2026-05-14T00:00:04.000Z",
        promptId: "prompt_follow_up",
        scopeKey: "/repo",
        sessionId: "session_1",
        status: "starting",
        text: "follow up",
        updatedAt: "2026-05-14T00:00:05.000Z",
        userMessageId: "message_follow_up",
      },
      type: "prompt.updated",
    });
    await waitForFrame(app, (frame) => !frame.includes("Queued"));
  });

  it.each(["succeeded", "failed", "cancelled", "interrupted"] as const)(
    "removes queued state when a prompt becomes %s without starting a wait path",
    async (status) => {
      const client = createFakeClient({
        ...snapshot(),
        prompts: [
          {
            clientRequestId: "request_terminal",
            createdAt: "2026-08-14T00:00:00.000Z",
            promptId: "prompt_terminal",
            scopeKey: "/repo",
            sessionId: "session_1",
            status: "queued",
            text: "queued terminal",
            updatedAt: "2026-08-14T00:00:00.000Z",
            userMessageId: "message_terminal",
          },
        ],
      });
      const app = render(
        <OhbabyTerminalApp
          client={client}
          subscribeEvents={client.subscribeEvents}
        />,
      );

      await waitForFrame(app, (frame) => frame.includes("Queued"));
      client.emit({ prompt: completedPrompt(status), type: "prompt.updated" });
      await waitForFrame(app, (frame) => !frame.includes("Queued"));

      expect(client.waitForPrompt).not.toHaveBeenCalled();
      expect(client.submitPromptAndWait).not.toHaveBeenCalled();
      expect(app.lastFrame()).not.toContain("Submit failed");
    },
  );

  it("shows queued state for a rapid second prompt before runtime events arrive", async () => {
    const firstSubmit = createDeferred<UiPromptReceipt>();
    const secondSubmit = createDeferred<UiPromptReceipt>();
    const client = createFakeClient(snapshot());
    client.submitPromptAccepted
      .mockReturnValueOnce(firstSubmit.promise)
      .mockReturnValueOnce(secondSubmit.promise);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    app.stdin.write("first");
    app.stdin.write("\r");
    await flush();

    firstSubmit.resolve(promptReceipt("prompt_first"));
    await firstSubmit.promise;
    await flush();
    await waitForFrame(
      app,
      (frame) => !frame.includes("Confirming submission…"),
    );
    app.stdin.write("second");
    app.stdin.write("\r");
    client.emit({
      prompt: {
        clientRequestId: "request_second",
        createdAt: "2026-05-14T00:00:04.000Z",
        promptId: "prompt_second",
        scopeKey: "/repo",
        sessionId: "session_1",
        status: "queued",
        text: "second",
        updatedAt: "2026-05-14T00:00:04.000Z",
        userMessageId: "message_second",
      },
      type: "prompt.submitted",
    });
    await waitForFrame(app, (frame) => frame.includes("Queued"));

    expect(client.submitPromptAccepted).toHaveBeenCalledWith(
      "second",
      expect.objectContaining({ sessionId: "session_1" }),
    );

    firstSubmit.resolve(promptReceipt("prompt_first"));
    secondSubmit.resolve(promptReceipt("prompt_second"));
    client.emit({
      prompt: {
        clientRequestId: "request_second",
        createdAt: "2026-05-14T00:00:04.000Z",
        promptId: "prompt_second",
        scopeKey: "/repo",
        sessionId: "session_1",
        status: "starting",
        text: "second",
        updatedAt: "2026-05-14T00:00:05.000Z",
        userMessageId: "message_second",
      },
      type: "prompt.updated",
    });
    await waitForFrame(app, (frame) => !frame.includes("Queued"));
  });

  it("selects before editing and deletes only in queue focus", async () => {
    const prompt = {
      clientRequestId: "request_queued",
      createdAt: "2026-05-14T00:00:04.000Z",
      promptId: "prompt_queued",
      scopeKey: "/repo",
      sessionId: "session_1",
      status: "queued" as const,
      text: "queued text",
      updatedAt: "2026-05-14T00:00:04.000Z",
      userMessageId: "message_queued",
    };
    const client = createFakeClient({ ...snapshot(), prompts: [prompt] });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await waitForFrame(app, (frame) => frame.includes("queued text"));
    app.stdin.write("\u001B[1;3A");
    app.stdin.write("\u001B[1;3A");
    await waitForFrame(app, (frame) => frame.includes("Enter edit"));
    expect(client.acquirePromptEditLease).not.toHaveBeenCalled();
    app.stdin.write("\r");
    await waitForFrame(app, (frame) => frame.includes("editing"));
    expect(client.acquirePromptEditLease).toHaveBeenCalledWith({
      promptId: "prompt_queued",
    });
    expect(client.acquirePromptEditLease).toHaveBeenCalledTimes(1);

    const now = Date.now();
    const nowSpy = vi.spyOn(Date, "now").mockReturnValue(now + 21_000);
    app.stdin.write("\u007f");
    await flush();
    expect(client.renewPromptEditLease).toHaveBeenCalledWith({
      editLeaseId: "lease_1",
      promptId: "prompt_queued",
    });
    nowSpy.mockRestore();

    app.stdin.write("\u0004");
    app.stdin.write("\u0004");
    await flush();
    expect(client.cancelQueuedPrompt).not.toHaveBeenCalled();
    app.stdin.write("\u001b");
    await flushEscapeInput();
    app.stdin.write("\u001B[1;3A");
    await flush();
    app.stdin.write("\u0004");
    await flush();
    expect(client.cancelQueuedPrompt).toHaveBeenCalledWith({
      promptId: "prompt_queued",
    });
    expect(client.cancelQueuedPrompt).toHaveBeenCalledTimes(1);
  });

  it("aborts the active run on Ctrl+C when no dialog is open", async () => {
    const client = createFakeClient({
      ...snapshot(),
      runs: [
        {
          id: "run_1",
          sessionId: "session_1",
          startedAt: "2026-05-14T00:00:03.000Z",
          status: { kind: "running", runId: "run_1" },
          updatedAt: "2026-05-14T00:00:03.000Z",
        },
      ],
      status: { kind: "running", runId: "run_1" },
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    app.stdin.write("\u0003");
    await flush();

    expect(client.abortRun).toHaveBeenCalledWith("run_1");
  });

  it.each(["Escape", "Ctrl+C"])(
    "cancels a manual compact command with %s without targeting a run",
    async (key) => {
      const client = createFakeClient(snapshot(), {
        ...catalog,
        commands: [
          ...catalog.commands,
          command({
            id: "compact",
            path: ["compact"],
            description: "Compact context",
          }),
        ],
      });
      let signal: AbortSignal | undefined;
      let rejectRequest!: (reason: unknown) => void;
      client.executeCommand.mockImplementation(
        (_invocation: unknown, options?: { signal?: AbortSignal }) => {
          signal = options?.signal;
          return new Promise<void>((_resolve, reject) => {
            rejectRequest = reject;
          });
        },
      );
      const app = render(
        <OhbabyTerminalApp
          client={client}
          subscribeEvents={client.subscribeEvents}
        />,
      );
      await flush();
      app.stdin.write("/compact");
      await flush();
      app.stdin.write("\r");
      await waitForCommandCount(client, 1);
      expect(signal).toBeDefined();
      app.stdin.write(key === "Escape" ? "\u001B" : "\u0003");
      await flushEscapeInput();
      expect(signal?.aborted).toBe(true);
      expect(client.abortRun).not.toHaveBeenCalled();
      rejectRequest(
        new DOMException("request aborted after commit", "AbortError"),
      );
      await flush();
      client.emit({
        type: "message.updated",
        sessionId: "session_1",
        message: {
          id: "summary",
          role: "system",
          createdAt: "2026-10-13T00:00:00Z",
          parts: [
            {
              type: "text",
              text: "Compacted (estimated): 92 -> 24 tokens",
              metadata: { kind: "context-compaction" },
            },
          ],
        },
      });
      const frame = await waitForFrame(app, (next) =>
        next.includes("Compacted (estimated)"),
      );
      expect(frame).not.toContain("request aborted after commit");
      app.unmount();
    },
  );

  it("aborts the active run on double Esc when no dialog is open", async () => {
    const client = createFakeClient({
      ...snapshot(),
      runs: [
        {
          id: "run_1",
          sessionId: "session_1",
          startedAt: "2026-05-14T00:00:03.000Z",
          status: { kind: "running", runId: "run_1" },
          updatedAt: "2026-05-14T00:00:03.000Z",
        },
      ],
      status: { kind: "running", runId: "run_1" },
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    app.stdin.write("\u001B");
    await waitForFrame(app, (frame) =>
      frame.includes("Press Esc again to interrupt"),
    );

    app.stdin.write("\u001B");
    await flushEscapeInput();

    expect(client.abortRun).toHaveBeenCalledWith("run_1");
  });

  it("requires a fresh double Esc after the active run changes", async () => {
    const client = createFakeClient({
      ...snapshot(),
      runs: [
        {
          id: "run_1",
          sessionId: "session_1",
          startedAt: "2026-05-14T00:00:03.000Z",
          status: { kind: "running", runId: "run_1" },
          updatedAt: "2026-05-14T00:00:03.000Z",
        },
      ],
      status: { kind: "running", runId: "run_1" },
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    app.stdin.write("\u001B");
    await waitForFrame(app, (frame) =>
      frame.includes("Press Esc again to interrupt"),
    );

    client.emit({
      run: {
        id: "run_1",
        sessionId: "session_1",
        startedAt: "2026-05-14T00:00:03.000Z",
        status: { kind: "idle" },
        updatedAt: "2026-05-14T00:00:04.000Z",
      },
      type: "run.updated",
    });
    await flush();
    client.emit({
      run: {
        id: "run_2",
        sessionId: "session_1",
        startedAt: "2026-05-14T00:00:05.000Z",
        status: { kind: "running", runId: "run_2" },
        updatedAt: "2026-05-14T00:00:05.000Z",
      },
      type: "run.updated",
    });
    await waitForFrame(
      app,
      (frame) => !frame.includes("Press Esc again to interrupt"),
    );

    app.stdin.write("\u001B");
    await waitForFrame(app, (frame) =>
      frame.includes("Press Esc again to interrupt"),
    );

    expect(client.abortRun).not.toHaveBeenCalled();

    app.stdin.write("\u001B");
    await flushEscapeInput();

    expect(client.abortRun).toHaveBeenCalledWith("run_2");
  });

  it("disarms Esc interruption while a permission dialog is open", async () => {
    const client = createFakeClient({
      ...snapshot(),
      runs: [
        {
          id: "run_1",
          sessionId: "session_1",
          startedAt: "2026-05-14T00:00:03.000Z",
          status: { kind: "running", runId: "run_1" },
          updatedAt: "2026-05-14T00:00:03.000Z",
        },
      ],
      status: { kind: "running", runId: "run_1" },
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    app.stdin.write("\u001B");
    await waitForFrame(app, (frame) =>
      frame.includes("Press Esc again to interrupt"),
    );

    client.emit({
      request: {
        sessionId: "session_1",
        rootSessionId: "session_1",
        callId: "call_test",
        messageId: "message_test",
        createdAt: 100,
        choices: [
          { id: "allow_once", intent: "allow", label: "Allow once" },
          { id: "reject", intent: "deny", label: "Reject" },
        ],
        description: "tool:write",
        id: "permission_1",
        runId: "run_1",
        title: "Write file",
      },
      type: "permission.requested",
      permissionEpoch: "epoch",
      rootSessionId: "session_1",
      permissionRevision: 1,
    });
    await flush();
    client.emit({
      requestId: "permission_1",
      type: "permission.resolved",
      permissionEpoch: "epoch",
      rootSessionId: "session_1",
      permissionRevision: 2,
      sessionId: "session_1",
      reason: "once",
    });
    await waitForFrame(
      app,
      (frame) => !frame.includes("Press Esc again to interrupt"),
    );

    app.stdin.write("\u001B");
    await waitForFrame(app, (frame) =>
      frame.includes("Press Esc again to interrupt"),
    );

    expect(client.abortRun).not.toHaveBeenCalled();

    app.stdin.write("\u001B");
    await flushEscapeInput();

    expect(client.abortRun).toHaveBeenCalledWith("run_1");
  });

  it("aborts the verified root run on Ctrl+C while a permission dialog is open", async () => {
    const client = createFakeClient({
      ...snapshot(),
      status: { kind: "running", runId: "run_1" },
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    client.emit({
      request: {
        sessionId: "session_1",
        rootSessionId: "session_1",
        callId: "call_test",
        messageId: "message_test",
        createdAt: 100,
        choices: [
          { id: "allow_once", intent: "allow", label: "Allow once" },
          { id: "reject", intent: "deny", label: "Reject" },
        ],
        description: "tool:write",
        id: "permission_1",
        runId: "run_1",
        title: "Write file",
      },
      type: "permission.requested",
      permissionEpoch: "epoch",
      rootSessionId: "session_1",
      permissionRevision: 1,
    });
    await flush();

    app.stdin.write("\u0003");
    await flush();

    expect(client.abortRun).toHaveBeenCalledWith("run_1");
  });

  it("executes exact slash commands but only completes on tab", async () => {
    const client = createFakeClient(snapshot(), catalog);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    app.stdin.write("/ses");
    app.stdin.write("\t");
    await waitForFrame(app, (frame) => frame.includes("/sessions "));
    expect(client.executeCommand).not.toHaveBeenCalled();

    app.stdin.write("\u0015");
    app.stdin.write("/sessions");
    app.stdin.write("\r");
    await flush();

    expect(client.executeCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        argv: [],
        commandId: "sessions",
        path: ["sessions"],
        sessionId: "session_1",
      }),
    );
  });

  it("does not execute the removed /resume slash command", async () => {
    const client = createFakeClient(snapshot(), catalog);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    app.stdin.write("/resume session_2");
    app.stdin.write("\r");
    await flush();

    expect(client.executeCommand).not.toHaveBeenCalled();
    expect(app.lastFrame()).toContain('Unknown command "/resume session_2"');
  });

  it("tab completes the highlighted slash candidate without executing it", async () => {
    const commandCatalog: TuiCommandCatalog = {
      commands: [
        command({
          description: "Start a new session",
          id: "new",
          path: ["new"],
        }),
        command({
          description: "Use this skill whenever the user wants PDFs",
          id: "skill.pdf",
          path: ["pdf"],
        }),
        command({
          description: "Exit the current UI surface",
          id: "exit",
          path: ["exit"],
        }),
        command({
          description: "List available commands",
          id: "help",
          path: ["help"],
        }),
        command({
          description: "List MCP server status",
          id: "mcps",
          path: ["mcps"],
        }),
      ],
      version: "slash-tab",
    };
    const client = createFakeClient(snapshot(), commandCatalog);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    app.stdin.write("/");
    await waitForFrame(
      app,
      (frame) =>
        frame.includes("/new - Start a new session") &&
        frame.includes("/mcps - List MCP server status"),
    );

    for (let index = 0; index < 4; index += 1) {
      app.stdin.write("\u001B[B");
      await flush();
    }
    expect(app.lastFrame()).toContain("> /mcps - List MCP server status");

    app.stdin.write("\t");
    await waitForFrame(app, (frame) => frame.includes("> /mcps "));

    expect(client.executeCommand).not.toHaveBeenCalled();

    app.stdin.write("\r");
    await flush();

    expect(client.executeCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        argv: [],
        commandId: "mcps",
        path: ["mcps"],
        raw: "/mcps",
        sessionId: "session_1",
      }),
    );
  });

  it("executes the top-level /new session command from the backend catalog", async () => {
    const client = createFakeClient(snapshot(), catalog);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    app.stdin.write("/new");
    app.stdin.write("\r");
    await flush();

    expect(client.executeCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        argv: [],
        commandId: "new",
        path: ["new"],
        raw: "/new",
        sessionId: "session_1",
      }),
    );
  });

  it("clears screen and scrollback when /new selects a session", async () => {
    const client = createFakeClient(snapshot(), catalog);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    const frameCount = app.stdout.frames.length;
    client.emit({
      action: {
        data: { choiceId: "session_2", source: "new" },
        kind: "session.selected",
      },
      clientInvocationId: "inv_new",
      commandRunId: "command_new",
      timestamp: Date.now(),
      type: "command.result.delivered",
    });
    await flush();

    expect(app.stdout.frames.slice(frameCount).join("")).toContain(
      NEW_SESSION_CLEAR_SEQUENCE,
    );
    app.unmount();
  });

  it("clears screen once before rendering a fresh startup frame", async () => {
    const client = createFakeClient({
      activeSessionId: null,
      permissions: [],
      runs: [],
      sessions: [],
      status: { kind: "idle" },
    });
    const startupProps = {
      clearOnStart: true,
      client,
      subscribeEvents: client.subscribeEvents,
    };
    const app = render(<OhbabyTerminalApp {...startupProps} />);

    await flush();

    const clearFrames = app.stdout.frames.filter((frame) =>
      frame.includes(NEW_SESSION_CLEAR_SEQUENCE),
    );
    expect(clearFrames).toHaveLength(1);
    expect(app.stdout.frames.join("").indexOf(NEW_SESSION_CLEAR_SEQUENCE)).toBe(
      0,
    );
    expect(app.lastFrame()).toContain(">");
    app.rerender(<OhbabyTerminalApp {...startupProps} />);
    await flush();
    expect(
      app.stdout.frames.filter((frame) =>
        frame.includes(NEW_SESSION_CLEAR_SEQUENCE),
      ),
    ).toHaveLength(1);
    app.unmount();
  });

  it("repaints the current empty frame when /new reuses the active session", async () => {
    const client = createFakeClient({
      activeSessionId: "session_empty",
      permissions: [],
      runs: [],
      sessions: [
        {
          createdAt: "2026-05-14T00:00:00.000Z",
          id: "session_empty",
          messages: [],
          workingDirectory: "D:/Projects/app",
          title: "New session",
          updatedAt: "2026-05-14T00:00:00.000Z",
        },
      ],
      status: { kind: "idle" },
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    expect(app.lastFrame()).toContain(">");
    const frameCount = app.stdout.frames.length;
    client.emit({
      action: {
        data: { choiceId: "session_empty", source: "new" },
        kind: "session.selected",
      },
      clientInvocationId: "inv_new",
      commandRunId: "command_new",
      timestamp: Date.now(),
      type: "command.result.delivered",
    });
    await flush();

    const output = app.stdout.frames.slice(frameCount).join("");
    const clearIndex = output.indexOf(NEW_SESSION_CLEAR_SEQUENCE);
    expect(clearIndex).toBeGreaterThanOrEqual(0);
    expect(
      output.slice(clearIndex + NEW_SESSION_CLEAR_SEQUENCE.length),
    ).toContain(">");
    app.unmount();
  });

  it("clears the transcript surface after an existing session snapshot is confirmed", async () => {
    const currentSession: UiSnapshot["sessions"][number] = {
      createdAt: "2026-05-14T00:00:00.000Z",
      id: "session_1",
      messages: [
        {
          createdAt: "2026-05-14T00:00:01.000Z",
          id: "message_1",
          parts: [{ text: "Source history before switch", type: "text" }],
          role: "assistant",
        },
      ],
      title: "Source",
      updatedAt: "2026-05-14T00:00:02.000Z",
    };
    const targetSession: UiSnapshot["sessions"][number] = {
      createdAt: "2026-05-14T00:00:03.000Z",
      id: "session_2",
      messages: [
        {
          createdAt: "2026-05-14T00:00:04.000Z",
          id: "message_2",
          parts: [{ text: "Target history after switch", type: "text" }],
          role: "assistant",
        },
      ],
      title: "Target",
      updatedAt: "2026-05-14T00:00:05.000Z",
    };
    const initialSnapshot: UiSnapshot = {
      ...snapshot(),
      activeSessionId: "session_1",
      sessions: [currentSession, { ...targetSession, messages: [] }],
    };
    const refreshedSnapshot: UiSnapshot = {
      ...initialSnapshot,
      activeSessionId: "session_2",
      sessions: [{ ...currentSession, messages: [] }, targetSession],
    };
    const refresh = createDeferred<UiSnapshot>();
    const client = createFakeClient(initialSnapshot, catalog);
    client.readSessionSnapshot
      .mockResolvedValueOnce(initialSnapshot)
      .mockReturnValueOnce(refresh.promise);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await waitForFrame(app, (frame) =>
      frame.includes("Source history before switch"),
    );
    const frameCount = app.stdout.frames.length;
    client.emit({
      action: {
        data: { choiceId: "session_2" },
        kind: "session.selected",
      },
      clientInvocationId: "inv_resume",
      commandRunId: "command_resume",
      timestamp: Date.now(),
      type: "command.result.delivered",
    });
    await flush();

    expect(app.stdout.frames.slice(frameCount).join("")).not.toContain(
      SESSION_VIEW_CLEAR_SEQUENCE,
    );
    refresh.resolve(refreshedSnapshot);
    await waitForFrame(app, (frame) =>
      frame.includes("Target history after switch"),
    );

    const output = app.stdout.frames.slice(frameCount).join("");
    expect(countOccurrences(output, SESSION_VIEW_CLEAR_SEQUENCE)).toBe(1);
    const clearIndex = output.lastIndexOf(SESSION_VIEW_CLEAR_SEQUENCE);
    expect(clearIndex).toBeGreaterThanOrEqual(0);
    const afterClear = output.slice(
      clearIndex + SESSION_VIEW_CLEAR_SEQUENCE.length,
    );
    expect(afterClear).toContain("Target history after switch");
    expect(afterClear).not.toContain("Source history before switch");
    expect(afterClear).not.toContain(renderOhbabyLogo());
    app.unmount();
  });

  it("keeps the validated root selection when its history refresh fails", async () => {
    const currentSession: UiSnapshot["sessions"][number] = {
      createdAt: "2026-05-14T00:00:00.000Z",
      id: "session_1",
      messages: [
        {
          createdAt: "2026-05-14T00:00:01.000Z",
          id: "message_1",
          parts: [
            { text: "Source history before failed switch", type: "text" },
          ],
          role: "assistant",
        },
      ],
      title: "Source",
      updatedAt: "2026-05-14T00:00:02.000Z",
    };
    const targetSession: UiSnapshot["sessions"][number] = {
      createdAt: "2026-05-14T00:00:03.000Z",
      id: "session_2",
      messages: [],
      title: "Target",
      updatedAt: "2026-05-14T00:00:04.000Z",
    };
    const initialSnapshot: UiSnapshot = {
      ...snapshot(),
      activeSessionId: "session_1",
      sessions: [currentSession, targetSession],
    };
    const client = createFakeClient(initialSnapshot, catalog);
    client.readSessionSnapshot
      .mockResolvedValueOnce(initialSnapshot)
      .mockRejectedValueOnce(new Error("snapshot refresh failed"));
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await waitForFrame(app, (frame) =>
      frame.includes("Source history before failed switch"),
    );
    const frameCount = app.stdout.frames.length;
    client.emit({
      action: {
        data: { choiceId: "session_2" },
        kind: "session.selected",
      },
      clientInvocationId: "inv_sessions",
      commandRunId: "command_sessions",
      timestamp: Date.now(),
      type: "command.result.delivered",
    });
    await flush();

    expect(app.stdout.frames.slice(frameCount).join("")).not.toContain(
      SESSION_VIEW_CLEAR_SEQUENCE,
    );
    expect(app.lastFrame()).not.toContain(
      "Source history before failed switch",
    );
    expect(app.lastFrame()).not.toContain("Auto · Ask for approval");
    expect(client.getSessionView).toHaveBeenLastCalledWith(
      expect.objectContaining({ sessionId: "session_2" }),
    );
    expect(app.lastFrame()).not.toContain(renderOhbabyLogo());
    app.unmount();
  });

  it("ignores mismatched history without rolling back the validated root selection", async () => {
    const currentSession: UiSnapshot["sessions"][number] = {
      createdAt: "2026-05-14T00:00:00.000Z",
      id: "session_1",
      messages: [
        {
          createdAt: "2026-05-14T00:00:01.000Z",
          id: "message_1",
          parts: [
            {
              text: "Source history before mismatched switch",
              type: "text",
            },
          ],
          role: "assistant",
        },
      ],
      title: "Source",
      updatedAt: "2026-05-14T00:00:02.000Z",
    };
    const targetSession: UiSnapshot["sessions"][number] = {
      createdAt: "2026-05-14T00:00:03.000Z",
      id: "session_2",
      messages: [
        {
          createdAt: "2026-05-14T00:00:04.000Z",
          id: "message_2",
          parts: [{ text: "Mismatched target history", type: "text" }],
          role: "assistant",
        },
      ],
      title: "Target",
      updatedAt: "2026-05-14T00:00:05.000Z",
    };
    const initialSnapshot: UiSnapshot = {
      ...snapshot(),
      activeSessionId: "session_1",
      sessions: [currentSession, { ...targetSession, messages: [] }],
    };
    const mismatchedSnapshot: UiSnapshot = {
      ...initialSnapshot,
      activeSessionId: "session_1",
      sessions: [currentSession, targetSession],
    };
    const client = createFakeClient(initialSnapshot, catalog);
    client.readSessionSnapshot
      .mockResolvedValueOnce(initialSnapshot)
      .mockResolvedValueOnce(mismatchedSnapshot);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await waitForFrame(app, (frame) =>
      frame.includes("Source history before mismatched switch"),
    );
    const frameCount = app.stdout.frames.length;
    client.emit({
      action: {
        data: { choiceId: "session_2" },
        kind: "session.selected",
      },
      clientInvocationId: "inv_sessions_mismatch",
      commandRunId: "command_sessions_mismatch",
      timestamp: Date.now(),
      type: "command.result.delivered",
    });
    await flush();

    const output = app.stdout.frames.slice(frameCount).join("");
    expect(output).not.toContain(SESSION_VIEW_CLEAR_SEQUENCE);
    expect(app.lastFrame()).not.toContain(
      "Source history before mismatched switch",
    );
    expect(app.lastFrame()).not.toContain("Auto · Ask for approval");
    expect(client.getSessionView).toHaveBeenLastCalledWith(
      expect.objectContaining({ sessionId: "session_2" }),
    );
    expect(app.lastFrame()).not.toContain("Mismatched target history");
    expect(app.lastFrame()).not.toContain(renderOhbabyLogo());
    app.unmount();
  });

  it("refreshes the selected existing session snapshot after session selection", async () => {
    const currentSession: UiSnapshot["sessions"][number] = {
      createdAt: "2026-05-14T00:00:00.000Z",
      id: "session_1",
      messages: [
        {
          createdAt: "2026-05-14T00:00:01.000Z",
          id: "message_1",
          parts: [{ text: "Main history", type: "text" }],
          role: "assistant",
        },
      ],
      title: "Main",
      updatedAt: "2026-05-14T00:00:02.000Z",
    };
    const targetSession: UiSnapshot["sessions"][number] = {
      createdAt: "2026-05-14T00:00:03.000Z",
      id: "session_2",
      messages: [],
      title: "Target",
      updatedAt: "2026-05-14T00:00:04.000Z",
    };
    const staleFilteredSnapshot: UiSnapshot = {
      ...snapshot(),
      activeSessionId: "session_1",
      sessions: [currentSession, targetSession],
    };
    const refreshedSnapshot: UiSnapshot = {
      ...staleFilteredSnapshot,
      activeSessionId: "session_2",
      sessions: [
        {
          ...currentSession,
          messages: [],
        },
        {
          ...targetSession,
          messages: [
            {
              createdAt: "2026-05-14T00:00:05.000Z",
              id: "message_2",
              parts: [{ text: "Restored target history", type: "text" }],
              role: "assistant",
            },
          ],
        },
      ],
    };
    const client = createFakeClient(staleFilteredSnapshot, catalog);
    client.readSessionSnapshot
      .mockResolvedValueOnce(staleFilteredSnapshot)
      .mockResolvedValueOnce(refreshedSnapshot);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await waitForFrame(app, (frame) => frame.includes("Main history"));
    const frameCount = app.stdout.frames.length;
    client.emit({
      action: {
        data: { choiceId: "session_2" },
        kind: "session.selected",
      },
      clientInvocationId: "inv_sessions",
      commandRunId: "command_sessions",
      timestamp: Date.now(),
      type: "command.result.delivered",
    });

    const frame = await waitForFrame(app, (candidate) =>
      candidate.includes("Restored target history"),
    );
    expect(frame).not.toContain(renderOhbabyLogo());
    expect(client.readSessionSnapshot).toHaveBeenCalledTimes(2);
    const output = app.stdout.frames.slice(frameCount).join("");
    expect(countOccurrences(output, SESSION_VIEW_CLEAR_SEQUENCE)).toBe(1);
    const clearIndex = output.lastIndexOf(SESSION_VIEW_CLEAR_SEQUENCE);
    expect(clearIndex).toBeGreaterThanOrEqual(0);
    const afterClear = output.slice(
      clearIndex + SESSION_VIEW_CLEAR_SEQUENCE.length,
    );
    expect(afterClear).toContain("Restored target history");
    expect(afterClear).not.toContain("Main history");
    expect(afterClear).not.toContain(renderOhbabyLogo());
    app.unmount();
  });

  it("ignores a stale initial snapshot after an existing session refresh wins", async () => {
    const staleInitialSnapshot: UiSnapshot = {
      ...snapshot(),
      activeSessionId: "session_1",
      sessions: [
        {
          createdAt: "2026-05-14T00:00:00.000Z",
          id: "session_1",
          messages: [
            {
              createdAt: "2026-05-14T00:00:01.000Z",
              id: "message_1",
              parts: [{ text: "Stale initial history", type: "text" }],
              role: "assistant",
            },
          ],
          title: "Main",
          updatedAt: "2026-05-14T00:00:02.000Z",
        },
        {
          createdAt: "2026-05-14T00:00:03.000Z",
          id: "session_2",
          messages: [],
          title: "Target",
          updatedAt: "2026-05-14T00:00:04.000Z",
        },
      ],
    };
    const refreshedSnapshot: UiSnapshot = {
      ...staleInitialSnapshot,
      activeSessionId: "session_2",
      sessions: [
        {
          ...staleInitialSnapshot.sessions[0],
          messages: [],
        },
        {
          ...staleInitialSnapshot.sessions[1],
          messages: [
            {
              createdAt: "2026-05-14T00:00:05.000Z",
              id: "message_2",
              parts: [{ text: "Fresh selected history", type: "text" }],
              role: "assistant",
            },
          ],
        },
      ],
    };
    const initial = createDeferred<UiSnapshot>();
    const refresh = createDeferred<UiSnapshot>();
    const client = createFakeClient(staleInitialSnapshot, catalog);
    client.readSessionSnapshot
      .mockReturnValueOnce(initial.promise)
      .mockReturnValueOnce(refresh.promise);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    client.emit({
      action: {
        data: { choiceId: "session_2" },
        kind: "session.selected",
      },
      clientInvocationId: "inv_sessions",
      commandRunId: "command_sessions",
      timestamp: Date.now(),
      type: "command.result.delivered",
    });
    refresh.resolve(refreshedSnapshot);
    const selectedFrame = await waitForFrame(app, (candidate) =>
      candidate.includes("Fresh selected history"),
    );
    expect(selectedFrame).not.toContain("Stale initial history");

    initial.resolve(staleInitialSnapshot);
    await flush();
    expect(app.lastFrame()).toContain("Fresh selected history");
    expect(app.lastFrame()).not.toContain("Stale initial history");
    app.unmount();
  });

  it("keeps the latest selected session when refreshes resolve out of order", async () => {
    const sessionOne = {
      createdAt: "2026-05-14T00:00:00.000Z",
      id: "session_1",
      messages: [
        {
          createdAt: "2026-05-14T00:00:01.000Z",
          id: "message_1",
          parts: [{ text: "Original history", type: "text" }],
          role: "assistant",
        },
      ],
      title: "One",
      updatedAt: "2026-05-14T00:00:02.000Z",
    } satisfies UiSnapshot["sessions"][number];
    const sessionTwo = {
      createdAt: "2026-05-14T00:00:03.000Z",
      id: "session_2",
      messages: [],
      title: "Two",
      updatedAt: "2026-05-14T00:00:04.000Z",
    } satisfies UiSnapshot["sessions"][number];
    const sessionThree = {
      createdAt: "2026-05-14T00:00:05.000Z",
      id: "session_3",
      messages: [],
      title: "Three",
      updatedAt: "2026-05-14T00:00:06.000Z",
    } satisfies UiSnapshot["sessions"][number];
    const initialSnapshot: UiSnapshot = {
      ...snapshot(),
      activeSessionId: "session_1",
      sessions: [sessionOne, sessionTwo, sessionThree],
    };
    const secondSelection = createDeferred<UiSnapshot>();
    const thirdSelection = createDeferred<UiSnapshot>();
    const client = createFakeClient(initialSnapshot, catalog);
    client.readSessionSnapshot
      .mockResolvedValueOnce(initialSnapshot)
      .mockReturnValueOnce(secondSelection.promise)
      .mockReturnValueOnce(thirdSelection.promise);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await waitForFrame(app, (frame) => frame.includes("Original history"));
    client.emit({
      action: {
        data: { choiceId: "session_2" },
        kind: "session.selected",
      },
      clientInvocationId: "inv_sessions_2",
      commandRunId: "command_sessions_2",
      timestamp: Date.now(),
      type: "command.result.delivered",
    });
    await flush();
    client.emit({
      action: {
        data: { choiceId: "session_3" },
        kind: "session.selected",
      },
      clientInvocationId: "inv_sessions_3",
      commandRunId: "command_sessions_3",
      timestamp: Date.now(),
      type: "command.result.delivered",
    });
    thirdSelection.resolve({
      ...initialSnapshot,
      activeSessionId: "session_3",
      sessions: [
        { ...sessionOne, messages: [] },
        { ...sessionTwo, messages: [] },
        {
          ...sessionThree,
          messages: [
            {
              createdAt: "2026-05-14T00:00:07.000Z",
              id: "message_3",
              parts: [{ text: "Latest selected history", type: "text" }],
              role: "assistant",
            },
          ],
        },
      ],
    });
    await waitForFrame(app, (frame) =>
      frame.includes("Latest selected history"),
    );

    secondSelection.resolve({
      ...initialSnapshot,
      activeSessionId: "session_2",
      sessions: [
        { ...sessionOne, messages: [] },
        {
          ...sessionTwo,
          messages: [
            {
              createdAt: "2026-05-14T00:00:08.000Z",
              id: "message_2",
              parts: [{ text: "Older selected history", type: "text" }],
              role: "assistant",
            },
          ],
        },
        { ...sessionThree, messages: [] },
      ],
    });
    await flush();
    expect(app.lastFrame()).toContain("Latest selected history");
    expect(app.lastFrame()).not.toContain("Older selected history");
    app.unmount();
  });

  it("does not let a pending existing-session refresh override /new", async () => {
    const initialSnapshot: UiSnapshot = {
      ...snapshot(),
      activeSessionId: "session_1",
      sessions: [
        {
          createdAt: "2026-05-14T00:00:00.000Z",
          id: "session_1",
          messages: [
            {
              createdAt: "2026-05-14T00:00:01.000Z",
              id: "message_1",
              parts: [{ text: "Original history", type: "text" }],
              role: "assistant",
            },
          ],
          title: "One",
          updatedAt: "2026-05-14T00:00:02.000Z",
        },
        {
          createdAt: "2026-05-14T00:00:03.000Z",
          id: "session_2",
          messages: [],
          title: "Two",
          updatedAt: "2026-05-14T00:00:04.000Z",
        },
      ],
    };
    const oldRefresh = createDeferred<UiSnapshot>();
    const client = createFakeClient(initialSnapshot, catalog);
    client.readSessionSnapshot
      .mockResolvedValueOnce(initialSnapshot)
      .mockReturnValueOnce(oldRefresh.promise);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await waitForFrame(app, (frame) => frame.includes("Original history"));
    const frameCount = app.stdout.frames.length;
    client.emit({
      action: {
        data: { choiceId: "session_2" },
        kind: "session.selected",
      },
      clientInvocationId: "inv_sessions",
      commandRunId: "command_sessions",
      timestamp: Date.now(),
      type: "command.result.delivered",
    });
    client.emit({
      action: {
        data: { choiceId: "session_new", source: "new" },
        kind: "session.selected",
      },
      clientInvocationId: "inv_new",
      commandRunId: "command_new",
      timestamp: Date.now(),
      type: "command.result.delivered",
    });
    await flush();
    expect(app.stdout.frames.slice(frameCount).join("")).toContain(
      NEW_SESSION_CLEAR_SEQUENCE,
    );

    oldRefresh.resolve({
      ...initialSnapshot,
      activeSessionId: "session_2",
      sessions: [
        {
          ...initialSnapshot.sessions[0],
          messages: [],
        },
        {
          ...initialSnapshot.sessions[1],
          messages: [
            {
              createdAt: "2026-05-14T00:00:05.000Z",
              id: "message_2",
              parts: [{ text: "Old refresh history", type: "text" }],
              role: "assistant",
            },
          ],
        },
      ],
    });
    await flush();
    expect(app.lastFrame()).not.toContain("Old refresh history");
    expect(client.readSessionSnapshot).toHaveBeenCalledTimes(1);
    app.unmount();
  });

  it("routes /status result into an overlay card that closes with Escape", async () => {
    const client = createFakeClient(snapshot(), displayCommandCatalog);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    app.stdin.write("/status");
    app.stdin.write("\r");
    await flush();

    const invocation = firstExecutedCommand(client);
    client.emit({
      clientInvocationId: invocation.clientInvocationId,
      commandRunId: "command_status",
      output: {
        data: {
          contextWindow: contextWindowUsage(),
          diagnosticsFilePath: "/tmp/ohbaby/logs/tui/session.jsonl",
          mcps: {
            connected: 2,
            disabled: 0,
            disconnected: 0,
            failed: 0,
            total: 2,
          },
          model: {
            id: "glm-5.1",
            label: "GLM 5.1",
            provider: "zhipu",
          },
          executionMode: "plan",
          permissionLevel: "full-access",
          promptCacheUsage: {
            accountedInputTokens: 2_000,
            cacheReadShare: 0.4,
            cacheReadTokens: 800,
            latestCacheReadShare: 0,
            sessionId: "session_1",
          },
          projectRoot: "D:/Projects/Code-cli/ohbaby-agent",
          sessionId: "session_1",
          status: "idle",
          tools: { builtin: 16, mcp: 45, module: 0, skill: 2 },
        },
        kind: "data",
        subject: "status",
      },
      timestamp: 1,
      type: "command.result.delivered",
    });

    const frame = await waitForFrame(
      app,
      (nextFrame) =>
        nextFrame.includes("Status") &&
        nextFrame.includes("esc") &&
        nextFrame.includes("Runtime") &&
        nextFrame.includes("idle"),
    );
    expect(frame).toMatch(/Mode\s+Plan/);
    expect(frame).toMatch(/Permission\s+Full access/);
    expect(frame).toContain("38.4K / 1M (4%)");
    expect(frame).toContain("Cache      last request 0% · session 40%");
    expect(frame).toContain("Log");
    expect(frame).toContain("/tmp/ohbaby/logs/tui/session.jsonl");
    expect(frame.indexOf("Context")).toBeLessThan(frame.indexOf("Cache"));
    expect(frame.indexOf("Cache")).toBeLessThan(frame.indexOf("Tools"));

    app.stdin.write("\u001B");
    await waitForFrame(
      app,
      (nextFrame) =>
        !nextFrame.includes("Runtime") && !nextFrame.includes("Project"),
    );
  });

  it("swallows a late display command result after its overlay has been closed", async () => {
    const client = createFakeClient(snapshot(), displayCommandCatalog);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    app.stdin.write("/status");
    app.stdin.write("\r");
    await waitForCommandCount(client, 1);

    const invocation = firstExecutedCommand(client);
    await waitForFrame(app, (nextFrame) => nextFrame.includes("Loading..."));
    app.stdin.write("\u001B");
    await waitForFrame(app, (nextFrame) => !nextFrame.includes("Loading..."));

    client.emit({
      clientInvocationId: invocation.clientInvocationId,
      commandRunId: "command_status_late",
      output: {
        data: {
          projectRoot: "D:/Projects/Code-cli/ohbaby-agent",
          sessionId: "session_1",
          status: "idle",
        },
        kind: "data",
        subject: "status",
      },
      timestamp: 2,
      type: "command.result.delivered",
    });
    await flush();

    const frame = app.lastFrame() ?? "";
    expect(frame).not.toContain("Runtime");
    expect(frame).not.toContain("command_status_late");
    expect(frame).not.toContain("Project");
  });

  it("routes display command failures into an overlay without leaking connection secrets", async () => {
    const client = createFakeClient(snapshot(), displayCommandCatalog);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    app.stdin.write("/models");
    app.stdin.write("\r");
    await waitForCommandCount(client, 1);

    const invocation = firstExecutedCommand(client);
    client.emit({
      clientInvocationId: invocation.clientInvocationId,
      commandRunId: "command_models_failed",
      error: {
        code: "MODEL_CONFIG_FAILED",
        message:
          "Failed https://proxy.example/v1?api_key=do-not-print with Bearer secret-token and OPENAI_API_KEY sk-ai-v1-secret",
        recoverable: true,
      },
      timestamp: 3,
      type: "command.failed",
    });

    const frame = await waitForFrame(
      app,
      (nextFrame) =>
        nextFrame.includes("Models") &&
        nextFrame.includes("[MODEL_CONFIG_FAILED] Failed"),
    );
    expect(frame).toContain("[MODEL_CONFIG_FAILED] Failed");
    expect(frame).not.toContain("proxy.example");
    expect(frame).not.toContain("do-not-print");
    expect(frame).not.toContain("secret-token");
    expect(frame).not.toContain("OPENAI_API_KEY");
    expect(frame).not.toContain("sk-ai-v1-secret");
    expect(frame).not.toContain("command_models_failed");
  });

  it("swallows a late display command failure after its overlay has been closed", async () => {
    const client = createFakeClient(snapshot(), displayCommandCatalog);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    app.stdin.write("/status");
    app.stdin.write("\r");
    await waitForCommandCount(client, 1);

    const invocation = firstExecutedCommand(client);
    await waitForFrame(app, (nextFrame) => nextFrame.includes("Loading..."));
    app.stdin.write("\u001B");
    await waitForFrame(app, (nextFrame) => !nextFrame.includes("Loading..."));

    client.emit({
      clientInvocationId: invocation.clientInvocationId,
      commandRunId: "command_status_late_failed",
      error: {
        code: "STATUS_FAILED",
        message: "late display failure should not render",
        recoverable: true,
      },
      timestamp: 4,
      type: "command.failed",
    });
    await flush();

    const frame = app.lastFrame() ?? "";
    expect(frame).not.toContain("late display failure");
    expect(frame).not.toContain("STATUS_FAILED");
  });

  it("closes a display command overlay when the active session changes", async () => {
    const client = createFakeClient(snapshot(), displayCommandCatalog);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    app.stdin.write("/status");
    app.stdin.write("\r");
    await waitForFrame(app, (nextFrame) => nextFrame.includes("Loading..."));

    client.installSourceSnapshot({
      activeSessionId: "session_2",
      permissions: [],
      runs: [],
      sessions: [
        {
          createdAt: "2026-05-14T00:00:00.000Z",
          id: "session_2",
          workingDirectory: "/workspace/second-project",
          messages: [],
          title: "Second",
          updatedAt: "2026-05-14T00:00:01.000Z",
        },
      ],
      status: { kind: "idle" },
    });

    await waitForFrame(
      app,
      (nextFrame) =>
        nextFrame.includes("/workspace/second-project") &&
        !nextFrame.includes("Loading...") &&
        !nextFrame.includes("Status"),
    );
  });

  it("swallows a same-tick stale display result after active session replacement", async () => {
    const client = createFakeClient(snapshot(), displayCommandCatalog);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    app.stdin.write("/status");
    app.stdin.write("\r");
    await waitForCommandCount(client, 1);
    const invocation = firstExecutedCommand(client);

    client.installSourceSnapshot({
      activeSessionId: "session_2",
      permissions: [],
      runs: [],
      sessions: [
        {
          createdAt: "2026-05-14T00:00:00.000Z",
          id: "session_2",
          workingDirectory: "/workspace/second-project",
          messages: [],
          title: "Second",
          updatedAt: "2026-05-14T00:00:01.000Z",
        },
      ],
      status: { kind: "idle" },
    });
    client.emit({
      clientInvocationId: invocation.clientInvocationId,
      commandRunId: "command_status_stale",
      output: {
        data: {
          projectRoot: "D:/Stale",
          sessionId: "session_1",
          status: "idle",
        },
        kind: "data",
        subject: "status",
      },
      timestamp: 6,
      type: "command.result.delivered",
    });

    const frame = await waitForFrame(
      app,
      (nextFrame) =>
        nextFrame.includes("/workspace/second-project") &&
        !nextFrame.includes("D:/Stale") &&
        !nextFrame.includes("Status"),
    );
    expect(frame).not.toContain("Runtime");
  });

  it("keeps app-level shortcuts inactive while a display overlay is open", async () => {
    const client = createFakeClient(
      {
        ...snapshot(),
        permission: {
          level: "default",
          mode: "auto",
          sessionRules: [],
        },
      },
      displayCommandCatalog,
    );
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    app.stdin.write("/status");
    app.stdin.write("\r");
    await waitForFrame(app, (nextFrame) => nextFrame.includes("Loading..."));
    const callsAfterStatus = client.executeCommand.mock.calls.length;

    app.stdin.write("\u001B[Z");
    await flush();

    expect(client.executeCommand).toHaveBeenCalledTimes(callsAfterStatus);
    expect(app.lastFrame()).toContain("Loading...");
  });

  it("opens /connect as a local form without executing a slash command", async () => {
    const client = createFakeClient(snapshot(), connectCommandCatalog);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    app.stdin.write("/connect");
    app.stdin.write("\r");

    const frame = await waitForFrame(
      app,
      (nextFrame) =>
        nextFrame.includes("Connect") && nextFrame.includes("Provider"),
    );

    expect(frame).toContain("Base URL");
    expect(client.executeCommand).not.toHaveBeenCalled();
    expect(client.connectModel).not.toHaveBeenCalled();
    app.unmount();
  });

  it("opens /connect-search as a local form without executing a slash command", async () => {
    const client = createFakeClient(snapshot(), connectSearchCommandCatalog);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await openConnectSearchForm(app);
    const frame = app.lastFrame() ?? "";

    expect(frame).toContain("Connect Search");
    expect(frame).toContain("API key env");
    expect(frame).toContain("API key value");
    expect(client.executeCommand).not.toHaveBeenCalled();
    expect(client.setSearchApiKey).not.toHaveBeenCalled();
    app.unmount();
  });

  it("uses shared model capabilities to save /effort for the active session", async () => {
    const client = createFakeClient(snapshot(), effortCommandCatalog);
    client.getCurrentModel.mockResolvedValue({
      provider: "zenmux",
      baseUrl: "https://example.test",
      interfaceProvider: "openai-responses",
      model: "reasoning-model",
      reasoning: {
        status: "identified",
        mode: "effort",
        supportsDisabled: true,
        efforts: ["low", "medium", "high"],
        default: { enabled: true, effort: "medium" },
      },
    });
    client.updateSessionReasoning.mockResolvedValue(snapshot().sessions[0]);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await flush();
    app.stdin.write("/effort");
    app.stdin.write("\r");
    await waitForFrame(
      app,
      (frame) => frame.includes("medium") && frame.includes("high"),
    );
    await settleConnectInput();
    app.stdin.write("\u001B[B");
    await settleConnectInput();
    app.stdin.write("\r");
    await flush();
    expect(client.updateSessionReasoning).toHaveBeenCalledWith({
      sessionId: "session_1",
      reasoning: { effort: "high" },
    });
    expect(client.executeCommand).not.toHaveBeenCalled();
    app.unmount();
  });

  it("carries /effort into the first prompt of a new session", async () => {
    const initial = { ...snapshot(), activeSessionId: null, sessions: [] };
    const client = createFakeClient(initial, effortCommandCatalog);
    client.getCurrentModel.mockResolvedValue({
      provider: "zenmux",
      baseUrl: "https://example.test",
      interfaceProvider: "openai-responses",
      model: "reasoning-model",
      reasoning: {
        status: "identified",
        mode: "effort",
        supportsDisabled: false,
        efforts: ["low", "medium", "high"],
        default: { enabled: true, effort: "medium" },
      },
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await flush();
    app.stdin.write("/effort");
    app.stdin.write("\r");
    await waitForFrame(
      app,
      (frame) => frame.includes("medium") && frame.includes("high"),
    );
    await settleConnectInput();
    app.stdin.write("\u001B[B");
    await settleConnectInput();
    await saveEffortAndFlushEffects(app);
    await waitForFrame(
      app,
      (frame) =>
        !frame.includes("↑↓ select · Enter save") &&
        !frame.includes("Syncing session") &&
        frame.includes("high"),
    );
    app.stdin.write("hello");
    app.stdin.write("\r");
    await flush();
    expect(client.updateSessionReasoning).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(
        client.submitPromptAccepted,
        app.lastFrame(),
      ).toHaveBeenCalledTimes(1);
    });
    expect(client.submitPromptAccepted).toHaveBeenCalledWith(
      "hello",
      expect.objectContaining({ reasoning: { effort: "high" } }),
    );
    app.unmount();
  });

  it("highlights the model default for an enabled session without an explicit effort", async () => {
    const base = snapshot();
    const initial = {
      ...base,
      sessions: base.sessions.map((session) => ({
        ...session,
        reasoning: { enabled: true },
      })),
    };
    const client = createFakeClient(initial, effortCommandCatalog);
    client.getCurrentModel.mockResolvedValue({
      provider: "zenmux",
      baseUrl: "https://example.test",
      interfaceProvider: "openai-responses",
      model: "reasoning-model",
      reasoning: {
        status: "identified",
        mode: "effort",
        supportsDisabled: false,
        efforts: ["low", "medium", "high"],
        default: { enabled: true, effort: "medium" },
      },
    });
    client.updateSessionReasoning.mockResolvedValue(initial.sessions[0]);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await flush();
    app.stdin.write("/effort");
    app.stdin.write("\r");
    await waitForFrame(
      app,
      (frame) => frame.includes("medium") && frame.includes("high"),
    );
    await settleConnectInput();
    app.stdin.write("\r");
    await flush();
    expect(client.updateSessionReasoning).toHaveBeenCalledWith({
      sessionId: "session_1",
      reasoning: { effort: "medium" },
    });
    app.unmount();
  });

  it.each([
    {
      name: "the entry's high default",
      entryDefault: { enabled: true, effort: "high" },
      preference: undefined,
      expected: { effort: "high" },
    },
    {
      name: "the entry's disabled default",
      entryDefault: { enabled: false, effort: "high" },
      preference: undefined,
      expected: undefined,
    },
    {
      name: "the disabled entry even with a legacy session enable override",
      entryDefault: { enabled: false, effort: "high" },
      preference: { enabled: true, effort: "low" },
      expected: undefined,
    },
  ])(
    "/effort starts at $name",
    async ({ entryDefault, preference, expected }) => {
      const base = snapshot();
      const initial = {
        ...base,
        sessions: base.sessions.map((session) => ({
          ...session,
          reasoning: preference,
        })),
      };
      const client = createFakeClient(initial, effortCommandCatalog);
      client.getCurrentModel.mockResolvedValue({
        id: "entry-a",
        source: "explicit",
        provider: "p",
        baseUrl: "https://example.test",
        interfaceProvider: "openai-compatible",
        model: "reasoning-model",
        reasoning: {
          status: "identified",
          mode: "effort",
          supportsDisabled: true,
          efforts: ["low", "medium", "high"],
          default: entryDefault,
        },
      });
      client.updateSessionReasoning.mockResolvedValue(initial.sessions[0]);
      const app = render(
        <OhbabyTerminalApp
          client={client}
          subscribeEvents={client.subscribeEvents}
        />,
      );
      await flush();
      app.stdin.write("/effort");
      app.stdin.write("\r");
      await waitForFrame(app, (frame) =>
        frame.includes(
          expected ? "Enter save" : "Thinking is off for this model.",
        ),
      );
      await settleConnectInput();
      app.stdin.write("\r");
      if (expected) {
        await vi.waitFor(() => {
          expect(client.updateSessionReasoning).toHaveBeenCalledWith({
            sessionId: "session_1",
            reasoning: expected,
          });
        });
      } else {
        await flush();
        expect(client.updateSessionReasoning).not.toHaveBeenCalled();
      }
      app.unmount();
    },
  );

  it("does not send a pending effort chosen for a different model", async () => {
    const initial = { ...snapshot(), activeSessionId: null, sessions: [] };
    const client = createFakeClient(initial, effortCommandCatalog);
    client.getCurrentModel.mockResolvedValue({
      provider: "zenmux",
      baseUrl: "https://example.test",
      interfaceProvider: "openai-responses",
      model: "old-model",
      reasoning: {
        status: "identified",
        mode: "effort",
        supportsDisabled: false,
        efforts: ["medium", "high"],
        default: { enabled: true, effort: "medium" },
      },
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await flush();
    app.stdin.write("/effort");
    app.stdin.write("\r");
    await waitForFrame(
      app,
      (frame) => frame.includes("medium") && frame.includes("high"),
    );
    await settleConnectInput();
    app.stdin.write("\u001B[B");
    await settleConnectInput();
    await saveEffortAndFlushEffects(app);
    await waitForFrame(
      app,
      (frame) =>
        !frame.includes("↑↓ select · Enter save") &&
        !frame.includes("Syncing session") &&
        frame.includes("high"),
    );
    client.getCurrentModel.mockResolvedValue({
      provider: "zenmux",
      baseUrl: "https://example.test",
      interfaceProvider: "openai-responses",
      model: "new-model",
      reasoning: {
        status: "identified",
        mode: "effort",
        supportsDisabled: false,
        efforts: ["low", "medium"],
        default: { enabled: true, effort: "medium" },
      },
    });
    app.stdin.write("hello");
    app.stdin.write("\r");
    await flush();
    await vi.waitFor(() => {
      expect(
        client.submitPromptAccepted,
        app.lastFrame(),
      ).toHaveBeenCalledTimes(1);
    });
    expect(client.submitPromptAccepted).toHaveBeenCalledWith(
      "hello",
      expect.objectContaining({ reasoning: undefined }),
    );
    app.unmount();
  });

  it("keeps rapid first-session prompts in input order while checking pending effort", async () => {
    const initial = { ...snapshot(), activeSessionId: null, sessions: [] };
    const client = createFakeClient(initial, effortCommandCatalog);
    const model = {
      provider: "zenmux",
      baseUrl: "https://example.test",
      interfaceProvider: "openai-responses" as const,
      model: "reasoning-model",
      reasoning: {
        status: "identified" as const,
        mode: "effort" as const,
        supportsDisabled: false,
        efforts: ["medium", "high"],
        default: { enabled: true, effort: "medium" },
      },
    };
    client.getCurrentModel.mockResolvedValue(model);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await flush();
    app.stdin.write("/effort");
    app.stdin.write("\r");
    await waitForFrame(
      app,
      (frame) => frame.includes("medium") && frame.includes("high"),
    );
    await settleConnectInput();
    app.stdin.write("\u001B[B");
    await settleConnectInput();
    await saveEffortAndFlushEffects(app);
    await waitForFrame(
      app,
      (frame) =>
        !frame.includes("↑↓ select · Enter save") &&
        !frame.includes("Syncing session") &&
        frame.includes("high"),
    );
    let releaseFirst!: (value: typeof model) => void;
    const firstLookup = new Promise<typeof model>((resolve) => {
      releaseFirst = resolve;
    });
    let firstLookupStarted = false;
    client.getCurrentModel
      .mockImplementationOnce(() => {
        firstLookupStarted = true;
        return firstLookup;
      })
      .mockResolvedValue(model);
    app.stdin.write("first");
    app.stdin.write("\r");
    app.stdin.write("second");
    app.stdin.write("\r");
    await vi.waitFor(() => {
      expect(firstLookupStarted).toBe(true);
    });
    expect(client.submitPromptAccepted).not.toHaveBeenCalled();
    releaseFirst(model);
    await flush();
    await vi.waitFor(() => {
      expect(
        client.submitPromptAccepted,
        app.lastFrame(),
      ).toHaveBeenCalledTimes(2);
    });
    expect(
      client.submitPromptAccepted.mock.calls.map((call) => String(call[0])),
    ).toEqual(["first", "second"]);
    expect(client.submitPromptAccepted.mock.calls[1]?.[1]).toEqual(
      expect.objectContaining({ sessionId: "session_1" }),
    );
    app.unmount();
  });

  it("labels an unknown capability without offering invented effort levels", async () => {
    const client = createFakeClient(snapshot(), effortCommandCatalog);
    client.getCurrentModel.mockResolvedValue({
      provider: "example",
      baseUrl: "https://example.test",
      interfaceProvider: "openai-compatible",
      model: "unknown-model",
      reasoning: { status: "unknown", efforts: [] },
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await flush();
    app.stdin.write("/effort");
    app.stdin.write("\r");
    await waitForFrame(app, (frame) =>
      frame.includes("Reasoning levels not detected."),
    );
    expect(app.lastFrame()).not.toContain("unknown-model · unknown");
    app.stdin.write("\r");
    await flush();
    expect(client.updateSessionReasoning).not.toHaveBeenCalled();
    app.unmount();
  });

  it("shows loading without selectable levels while /effort capability is detecting", async () => {
    const client = createFakeClient(snapshot(), effortCommandCatalog);
    client.getCurrentModel.mockResolvedValue({
      provider: "example",
      baseUrl: "https://example.test",
      interfaceProvider: "openai-compatible",
      model: "detecting-model",
      reasoning: { status: "detecting", efforts: [] },
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await flush();
    app.stdin.write("/effort");
    app.stdin.write("\r");
    await waitForFrame(app, (frame) =>
      frame.includes("Loading reasoning options"),
    );
    await flush();
    expect(app.lastFrame()).toContain("Loading reasoning options");
    expect(app.lastFrame()).not.toContain("No verified reasoning levels");
    app.stdin.write("\r");
    await flush();
    expect(client.updateSessionReasoning).not.toHaveBeenCalled();
    app.unmount();
  });

  it("updates an open /effort panel when capability detection finishes", async () => {
    const client = createFakeClient(snapshot(), effortCommandCatalog);
    const current = {
      provider: "example",
      baseUrl: "https://example.test",
      interfaceProvider: "openai-compatible" as const,
      model: "reasoning-model",
    };
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await flush();
    client.getCurrentModel
      .mockClear()
      .mockResolvedValueOnce({
        ...current,
        reasoning: { status: "detecting", efforts: [] },
      })
      .mockResolvedValue({
        ...current,
        reasoning: {
          status: "identified",
          mode: "effort",
          supportsDisabled: false,
          efforts: ["medium", "high"],
          default: { enabled: true, effort: "medium" },
        },
      });
    app.stdin.write("/effort");
    app.stdin.write("\r");
    await waitForFrame(app, (frame) =>
      frame.includes("Loading reasoning options"),
    );
    await waitForFrame(
      app,
      (frame) => frame.includes("medium") && frame.includes("high"),
    );
    expect(client.getCurrentModel).toHaveBeenCalledTimes(2);
    expect(client.getSnapshot).not.toHaveBeenCalled();
    app.unmount();
  });

  it("auto-saves /connect-search after key commit and keeps the API key masked", async () => {
    const client = createFakeClient(snapshot(), connectSearchCommandCatalog);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await openConnectSearchForm(app);
    await submitConnectField(app, "tvly-search-secret");
    const secretFrame = app.lastFrame() ?? "";
    expect(secretFrame).not.toContain("tvly-search-secret");
    expect(secretFrame).toContain("******************");

    const frame = await waitForFrame(app, (nextFrame) =>
      nextFrame.includes("saved"),
    );

    expect(client.setSearchApiKey).toHaveBeenCalledTimes(1);
    expect(client.setSearchApiKey).toHaveBeenCalledWith({
      apiKey: "tvly-search-secret",
      apiKeyEnv: "TAVILY_API_KEY",
      provider: "tavily",
    });
    expect(frame).not.toContain("tvly-search-secret");
    app.unmount();
  });

  it("prefills /connect from the current saved model on a single page", async () => {
    const client = createFakeClient(snapshot(), connectCommandCatalog);
    client.getCurrentModel.mockResolvedValue({
      apiKeyEnv: "ZENMUX_API_KEY",
      baseUrl: "https://zenmux.ai/api/anthropic",
      detectedContextWindowTokens: 128_000,
      contextDiscovery: { status: "identified" },
      effectiveContextWindowTokens: 128_000,
      effectiveMaxOutputTokens: 32_000,
      interfaceProvider: "anthropic",
      model: "glm-5.1",
      provider: "zenmux",
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await openConnectForm(app);
    const frame = await waitForFrame(
      app,
      (nextFrame) =>
        nextFrame.includes("zenmux") &&
        nextFrame.includes("glm-5.1") &&
        nextFrame.includes("Context window"),
    );

    expect(frame).not.toContain("Connection 1/2");
    expect(frame).not.toContain("pgup/pgdn");
    expect(frame).not.toContain("Interface");
    expect(frame).toContain("Base URL");
    expect(frame).toContain("https://zenmux.ai/api/anthropic");
    expect(frame).toContain("API key env");
    expect(frame).toContain("ZENMUX_API_KEY");
    expect(frame).toContain("API key value");
    expect(frame).toMatch(/Model name\s+glm-5\.1/u);
    expect(frame).toContain("Context window");
    expect(frame).toMatch(/Context window\s+128,000 \(detected\)/u);
    expect(frame).toMatch(/Max output tokens\s+32,000 \(default\)/u);
    expect(client.connectModel).not.toHaveBeenCalled();
    app.unmount();
  });

  it("auto-saves /connect after field commits and keeps the API key masked", async () => {
    const client = createFakeClient(snapshot(), connectCommandCatalog);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await openConnectForm(app);
    await submitConnectField(app, "zenmux");
    await sendConnectKey(app, "\u001B[B");
    await submitConnectField(app, "https://zenmux.ai/api/anthropic");
    await sendConnectKey(app, "\u001B[B");
    await submitConnectField(app, "ZENMUX_API_KEY");
    await sendConnectKey(app, "\u001B[B");
    await submitConnectField(app, "sk-connect-secret");
    const secretFrame = app.lastFrame() ?? "";
    expect(secretFrame).not.toContain("sk-connect-secret");
    expect(secretFrame).toContain("********");
    await sendConnectKey(app, "\u001B[B");
    await submitConnectField(app, "anthropic/claude-sonnet-4.6");

    const frame = await waitForFrame(app, (nextFrame) =>
      nextFrame.includes("saved"),
    );

    expect(client.connectModel).toHaveBeenCalledTimes(1);
    expect(client.connectModel).toHaveBeenCalledWith({
      apiKey: "sk-connect-secret",
      apiKeyEnv: "ZENMUX_API_KEY",
      baseUrl: "https://zenmux.ai/api/anthropic",
      interfaceProvider: "anthropic",
      model: "anthropic/claude-sonnet-4.6",
      provider: "zenmux",
    });
    expect(frame).not.toContain("sk-connect-secret");
    app.unmount();
  });

  it("auto-saves /connect without API key env or value", async () => {
    const client = createFakeClient(snapshot(), connectCommandCatalog);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await openConnectForm(app);
    await submitConnectField(app, "lmstudio");
    await sendConnectKey(app, "\u001B[B");
    await submitConnectField(app, "http://127.0.0.1:1234/v1");
    await sendConnectKey(app, "\u001B[B");
    await sendConnectKey(app, "\u001B[B");
    await sendConnectKey(app, "\u001B[B");
    await submitConnectField(app, "local-model");

    await waitForFrame(app, (nextFrame) => nextFrame.includes("saved"));

    expect(client.connectModel).toHaveBeenCalledTimes(1);
    expect(client.connectModel).toHaveBeenCalledWith({
      baseUrl: "http://127.0.0.1:1234/v1",
      interfaceProvider: "openai-compatible",
      model: "local-model",
      provider: "lmstudio",
    });
    app.unmount();
  });

  it("shows a lightweight /connect probe warning after save", async () => {
    const client = createFakeClient(snapshot(), connectCommandCatalog);
    client.connectModel.mockResolvedValue(
      connectResult({
        warning:
          "Unable to detect model context window from metadata; using the configured fallback.",
      }),
    );
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await openConnectForm(app);
    await submitConnectField(app, "zenmux");
    await sendConnectKey(app, "\u001B[B");
    await submitConnectField(app, "https://zenmux.ai/api/anthropic");
    await sendConnectKey(app, "\u001B[B");
    await submitConnectField(app, "ZENMUX_API_KEY");
    await sendConnectKey(app, "\u001B[B");
    await submitConnectField(app, "sk-connect-secret");
    await sendConnectKey(app, "\u001B[B");
    await submitConnectField(app, "anthropic/claude-sonnet-4.6");

    const frame = await waitForFrame(app, (nextFrame) =>
      nextFrame.includes("saved - Unable to detect model context window"),
    );

    expect(frame).not.toContain("contextWindowSource");
    expect(frame).not.toContain("sk-connect-secret");
    app.unmount();
  });

  it("updates the /connect API key mask while typing and deleting", async () => {
    const client = createFakeClient(snapshot(), connectCommandCatalog);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await openConnectForm(app);
    await sendConnectKey(app, "\u001B[B");
    await sendConnectKey(app, "\u001B[B");
    await sendConnectKey(app, "\u001B[B");
    await sendConnectKey(app, "\r");
    await sendConnectKey(app, "s");
    expect(app.lastFrame() ?? "").toMatch(/API key value\s+optional \*/u);
    await sendConnectKey(app, "q");
    expect(app.lastFrame() ?? "").toMatch(/API key value\s+optional \*{2}/u);
    await sendConnectKey(app, "1");

    const typedFrame = app.lastFrame() ?? "";
    expect(typedFrame).toMatch(/API key value\s+optional \*{3}/u);
    expect(typedFrame).not.toContain("sq1");

    await sendConnectKey(app, "\b");
    const deletedFrame = app.lastFrame() ?? "";
    expect(deletedFrame).toMatch(/API key value\s+optional \*{2}/u);
    expect(deletedFrame).not.toMatch(/API key value\s+optional \*{3}/u);
    expect(deletedFrame).not.toContain("sq");
    app.unmount();
  });

  it("saves /connect while runtime status is running", async () => {
    const client = createFakeClient(
      {
        ...snapshot(),
        status: { kind: "running", runId: "run_1", title: "Working" },
      },
      connectCommandCatalog,
    );
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await openConnectForm(app);
    await submitConnectField(app, "zenmux");
    await sendConnectKey(app, "\u001B[B");
    await submitConnectField(app, "https://zenmux.example/v1");
    await sendConnectKey(app, "\u001B[B");
    await submitConnectField(app, "ZENMUX_API_KEY");
    await sendConnectKey(app, "\u001B[B");
    await sendConnectKey(app, "\u001B[B");
    await submitConnectField(app, "anthropic/claude-sonnet-4.6");
    await flush();

    expect(client.connectModel).toHaveBeenCalled();
    expect(app.lastFrame()).toContain("saved");
    app.unmount();
  });

  it("queues /connect auto-saves so the latest committed payload wins", async () => {
    const firstSave = createDeferred<UiConnectModelResult>();
    const secondSave = createDeferred<UiConnectModelResult>();
    let saveCount = 0;
    const client = createFakeClient(snapshot(), connectCommandCatalog);
    client.connectModel.mockImplementation(() => {
      saveCount += 1;
      return saveCount === 1 ? firstSave.promise : secondSave.promise;
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await openConnectForm(app);
    await submitConnectField(app, "zenmux");
    await sendConnectKey(app, "\u001B[B");
    await submitConnectField(app, "https://zenmux.example/v1");
    await sendConnectKey(app, "\u001B[B");
    await submitConnectField(app, "ZENMUX_API_KEY");
    await sendConnectKey(app, "\u001B[B");
    await submitConnectField(app, "sk-connect-secret");
    await sendConnectKey(app, "\u001B[B");
    await submitConnectField(app, "anthropic/claude-sonnet-4.6");
    await waitForConnectModelCount(client, 1);

    await sendConnectKey(app, "\u001B[B");
    await sendConnectKey(app, "\u001B[B");
    await submitConnectField(app, "4096");
    await settleConnectInput();
    expect(client.connectModel).toHaveBeenCalledTimes(1);

    firstSave.resolve(connectResult());
    await waitForConnectModelCount(client, 2);
    expect(client.connectModel.mock.calls[1]?.[0]).toMatchObject({
      maxOutputTokens: 4096,
      model: "anthropic/claude-sonnet-4.6",
    });

    secondSave.resolve(connectResult({ maxOutputTokens: 4096 }));
    await waitForFrame(app, (nextFrame) => nextFrame.includes("saved"));
    expect(client.connectModel).toHaveBeenCalledTimes(2);
    app.unmount();
  });

  it("routes /help into an overlay card instead of a persistent command notice", async () => {
    const client = createFakeClient(snapshot(), displayCommandCatalog);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    app.stdin.write("/help");
    app.stdin.write("\r");
    await flush();

    const helpInvocation = firstExecutedCommand(client);
    client.emit({
      clientInvocationId: helpInvocation.clientInvocationId,
      commandRunId: "command_help",
      output: {
        data: {
          commands: displayCommandCatalog.commands,
        },
        kind: "data",
        subject: "help",
      },
      timestamp: 1,
      type: "command.result.delivered",
    });

    const helpFrame = await waitForFrame(
      app,
      (nextFrame) =>
        nextFrame.includes("Help") &&
        nextFrame.includes("esc") &&
        nextFrame.includes("/models"),
    );
    expect(helpFrame).toContain("/mcps");
    expect(helpFrame).not.toContain("System");

    app.stdin.write("\u001B");
    await waitForFrame(app, (nextFrame) => !nextFrame.includes("/models"));
  });

  it("routes /mcps into an overlay card instead of a persistent command notice", async () => {
    const client = createFakeClient(snapshot(), displayCommandCatalog);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    app.stdin.write("/mcps");
    app.stdin.write("\r");
    await waitForCommandCount(client, 1);

    const mcpsInvocation = firstExecutedCommand(client);
    client.emit({
      clientInvocationId: mcpsInvocation.clientInvocationId,
      commandRunId: "command_mcps",
      output: {
        data: {
          servers: [
            { name: "firecrawl", status: "connected" },
            { name: "playwright", status: "connected" },
          ],
        },
        kind: "data",
        subject: "mcps",
      },
      timestamp: 2,
      type: "command.result.delivered",
    });

    const mcpsFrame = await waitForFrame(
      app,
      (nextFrame) =>
        nextFrame.includes("MCP") &&
        nextFrame.includes("firecrawl") &&
        nextFrame.includes("connected"),
    );
    expect(mcpsFrame).toContain("esc");

    app.stdin.write("\u001B");
    await waitForFrame(app, (nextFrame) => !nextFrame.includes("firecrawl"));
  });

  it("routes /skills into a selectable overlay card instead of a persistent command notice", async () => {
    const client = createFakeClient(snapshot(), displayCommandCatalog);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    app.stdin.write("/skills");
    app.stdin.write("\r");
    await waitForCommandCount(client, 1);

    const skills = Array.from({ length: 12 }, (_, index) => {
      const ordinal = String(index + 1).padStart(2, "0");
      return {
        description: `Description ${ordinal}`,
        name: `skill-${ordinal}`,
        scope: index % 2 === 0 ? "user" : "project",
        source: "project-native",
      };
    });
    const skillsInvocation = firstExecutedCommand(client);
    client.emit({
      clientInvocationId: skillsInvocation.clientInvocationId,
      commandRunId: "command_skills",
      output: {
        data: {
          skills,
        },
        kind: "data",
        subject: "skills",
      },
      timestamp: 3,
      type: "command.result.delivered",
    });

    const firstFrame = await waitForFrame(
      app,
      (nextFrame) =>
        nextFrame.includes("Skills") &&
        nextFrame.includes("> skill-01") &&
        nextFrame.includes("showing 1-10 of 12"),
    );
    expect(firstFrame).toContain("Description 01");
    expect(firstFrame).toContain("skill-10");
    expect(firstFrame).not.toContain("skill-11");
    expect(firstFrame).not.toContain("skills:");

    app.stdin.write("\u001B[6~");
    const nextPageFrame = await waitForFrame(
      app,
      (nextFrame) =>
        nextFrame.includes("> skill-11") &&
        nextFrame.includes("showing 11-12 of 12"),
    );
    expect(nextPageFrame).not.toContain("skill-01");
    expect(nextPageFrame).toContain("skill-12");

    app.stdin.write("\u001B[5~");
    await waitForFrame(
      app,
      (nextFrame) =>
        nextFrame.includes("> skill-01") &&
        nextFrame.includes("showing 1-10 of 12"),
    );

    app.stdin.write("\u001B");
    await waitForFrame(
      app,
      (nextFrame) => !nextFrame.includes("showing 1-10 of 12"),
    );
  });

  it("routes /models into a selectable panel without leaking connection secrets", async () => {
    const usage = contextWindowUsage("session_1", 51_600);
    const client = createFakeClient(
      {
        ...snapshot(),
        contextWindowUsages: [usage],
      },
      displayCommandCatalog,
    );
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    app.stdin.write("/models");
    app.stdin.write("\r");
    await flush();

    const invocation = firstExecutedCommand(client);
    expect(invocation.sessionId).toBe("session_1");
    client.emit({
      clientInvocationId: invocation.clientInvocationId,
      commandRunId: "command_models",
      output: {
        data: {
          current: {
            active: true,
            apiKeyEnv: "ZENMUX_API_KEY",
            baseUrl: "https://proxy.example/v1?api_key=do-not-print",
            id: "glm-5.1",
            interfaceProvider: "openai-compatible",
            label: "GLM 5.1",
            model: "glm-5.1",
            provider: "zenmux",
          },
          models: [
            {
              active: true,
              default: true,
              baseUrl: "https://proxy.example/v1?api_key=do-not-print",
              id: "glm-5.1",
              interfaceProvider: "openai-compatible",
              label: "GLM 5.1",
              model: "glm-5.1",
              provider: "zenmux",
            },
          ],
        },
        kind: "data",
        subject: "models.current",
      },
      timestamp: 1,
      type: "command.result.delivered",
    });

    const frame = await waitForFrame(
      app,
      (nextFrame) =>
        nextFrame.includes("GLM 5.1 ✓") &&
        nextFrame.includes("zenmux") &&
        nextFrame.includes("openai-compatible"),
    );
    expect(frame).toContain("This chat");
    expect(frame).toContain("· default");
    expect(frame).toContain("51.6K / 1M (5%)");
    expect(frame).toContain("enter use in this chat · d set default");
    expect(frame).not.toContain("do-not-print");
    expect(frame).not.toContain("ZENMUX_API_KEY");

    app.stdin.write("\u001B");
    await waitForFrame(app, (nextFrame) => !nextFrame.includes("GLM 5.1"));
  });

  it("refreshes an open model list and ignores an older refresh after its provider was deleted", async () => {
    const client = createFakeClient(snapshot(), displayCommandCatalog);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await flush();
    await openModels(app, client, 3);
    client.emit({ type: "model.invalidated" });
    client.emit({ type: "model.invalidated" });
    await waitForCommandCount(client, 3);
    const refreshes = client.executeCommand.mock.calls
      .slice(1)
      .map(([invocation]) => invocation as UiCommandInvocation);
    const deliver = (invocation: UiCommandInvocation, model: string): void => {
      client.emit({
        type: "command.result.delivered",
        timestamp: 2,
        clientInvocationId: invocation.clientInvocationId,
        commandRunId: invocation.clientInvocationId,
        output: {
          kind: "data",
          subject: "models.current",
          data: {
            models: [
              {
                id: model,
                label: model,
                provider: "survivor",
                active: true,
                default: true,
              },
            ],
          },
        },
      });
    };
    deliver(refreshes[1], "New default");
    await waitForFrame(app, (frame) =>
      frame.includes("New default ✓ survivor · default"),
    );
    deliver(refreshes[0], "Deleted model");
    await flush();
    expect(app.lastFrame()).toContain("New default ✓");
    expect(app.lastFrame()).not.toMatch(/Deleted model|Model 1/u);
    app.unmount();
  });

  it("T25/T25b picks a model for this chat and moves the default with d", async () => {
    const client = createFakeClient(snapshot(), displayCommandCatalog);
    client.updateSessionModel.mockResolvedValue(snapshot().sessions[0]);
    client.selectDefaultModel.mockResolvedValue({
      ok: true,
      active: { id: "m2", provider: "p", model: "model-2" },
      models: [],
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await flush();
    await openModels(app, client, 3);
    app.stdin.write("\u001B[B");
    await waitForFrame(app, (frame) => frame.includes("> Model 2"));
    app.stdin.write("d");
    await waitForFrame(app, (frame) =>
      /Model 2 ✓? ?\s*p · default/u.test(frame),
    );
    expect(client.selectDefaultModel).toHaveBeenCalledWith("m2");
    // The panel stays open after d.
    expect(app.lastFrame()).toContain("d set default");
    app.stdin.write("\u001B[B");
    await waitForFrame(app, (frame) => frame.includes("> Model 3"));
    app.stdin.write("\r");
    await vi.waitFor(() => {
      expect(client.updateSessionModel).toHaveBeenCalledWith({
        sessionId: "session_1",
        modelEntryId: "m3",
      });
    });
    await waitForFrame(app, (frame) => !frame.includes("d set default"));
    app.unmount();
  });

  it.each(["\r", "d"])(
    "T25 uses the moved row when navigation and %j arrive together",
    async (action) => {
      const client = createFakeClient(snapshot(), displayCommandCatalog);
      client.updateSessionModel.mockResolvedValue(snapshot().sessions[0]);
      client.selectDefaultModel.mockResolvedValue({
        ok: true,
        active: { id: "m2", provider: "p", model: "model-2" },
        models: [],
      });
      const app = render(
        <OhbabyTerminalApp
          client={client}
          subscribeEvents={client.subscribeEvents}
        />,
      );
      await flush();
      await openModels(app, client, 3);
      app.stdin.write(`\u001B[B${action}`);
      await vi.waitFor(() => {
        if (action === "d")
          expect(client.selectDefaultModel).toHaveBeenCalledWith("m2");
        else
          expect(client.updateSessionModel).toHaveBeenCalledWith({
            sessionId: "session_1",
            modelEntryId: "m2",
          });
      });
      app.unmount();
    },
  );

  it("T25 keeps the panel open with the reason when a save fails, and ignores a repeated d", async () => {
    const client = createFakeClient(snapshot(), displayCommandCatalog);
    let release!: () => void;
    client.selectDefaultModel.mockReturnValue(
      new Promise((_resolve, reject) => {
        release = (): void => {
          reject(new Error("Model entry not found"));
        };
      }),
    );
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await flush();
    await openModels(app, client, 3);
    // Both keys reach the panel before it re-renders as busy.
    app.stdin.write("d");
    app.stdin.write("d");
    await flush();
    expect(client.selectDefaultModel).toHaveBeenCalledOnce();
    release();
    const frame = await waitForFrame(app, (next) =>
      next.includes("Model entry not found"),
    );
    expect(frame).toContain("d set default");
    app.unmount();
  });

  it("T25 keeps a draft's model choice and sends it with the first prompt", async () => {
    const initial = { ...snapshot(), activeSessionId: null, sessions: [] };
    const client = createFakeClient(initial, displayCommandCatalog);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await flush();
    await openModels(app, client, 3);
    expect(firstExecutedCommand(client).sessionId).toBeUndefined();
    app.stdin.write("\u001B[B");
    await flush();
    app.stdin.write("\u001B[B");
    await waitForFrame(app, (frame) => frame.includes("> Model 3"));
    app.stdin.write("\r");
    await waitForFrame(app, (frame) => !frame.includes("d set default"));
    expect(client.updateSessionModel).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(client.getCurrentModel).toHaveBeenCalledWith({
        modelEntryId: "m3",
      });
    });
    app.stdin.write("hello");
    app.stdin.write("\r");
    await vi.waitFor(() => {
      expect(client.submitPromptAccepted).toHaveBeenCalledWith(
        "hello",
        expect.objectContaining({ modelEntryId: "m3" }),
      );
    });
    app.unmount();
  });

  it("T25 scrolls past eight models to the last one", async () => {
    const client = createFakeClient(snapshot(), displayCommandCatalog);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await flush();
    await openModels(app, client, 12);
    for (let index = 0; index < 11; index++) {
      app.stdin.write("\u001B[B");
      await flush();
    }
    const frame = await waitForFrame(app, (next) =>
      next.includes("> Model 12"),
    );
    expect(frame).toContain("of 12");
    app.unmount();
  });

  it("shows slash candidates and executes a selected catalog command", async () => {
    const client = createFakeClient(snapshot(), catalog);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    app.stdin.write("/");
    const frame = await waitForFrame(
      app,
      (nextFrame) =>
        nextFrame.includes("/models - Show current model") &&
        nextFrame.includes("/sessions - Choose a session"),
    );

    expect(frame).toContain("/models - Show current model");
    expect(frame).toContain("/sessions - Choose a session");
    expect(frame).not.toContain("/resume - Resume a session");

    app.stdin.write("\u001B[B");
    await flush();
    app.stdin.write("\r");
    await flush();

    expect(client.executeCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        commandId: "models",
        sessionId: "session_1",
      }),
    );
  });

  it("windows slash candidates and pages through the full command list", async () => {
    const longDescription =
      "A very long command description that should not stretch the input area past a readable terminal width during dogfood sessions";
    const longCatalog: TuiCommandCatalog = {
      commands: Array.from({ length: 12 }, (_, index) => ({
        argumentMode: "argv" as const,
        category: "system",
        description: longDescription,
        id: `cmd.${String(index)}`,
        path: [`cmd${String(index)}`],
        source: "builtin" as const,
        surfaces: ["tui"],
      })),
      version: "long",
    };
    const client = createFakeClient(snapshot(), longCatalog);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    app.stdin.write("/");
    const frame = await waitForFrame(app, (nextFrame) =>
      nextFrame.includes("/cmd0"),
    );
    const hintLines = frame
      .split(/\r?\n/u)
      .filter((line) => line.includes("/cmd"));

    expect(hintLines).toHaveLength(6);
    expect(hintLines[0]?.trimStart()).toMatch(/^> \/cmd0/u);
    expect(hintLines[0]).toContain("...");
    expect(frame).not.toContain("/cmd6");

    app.stdin.write("\u001B[6~");
    const pageFrame = await waitForFrame(
      app,
      (nextFrame) =>
        nextFrame.includes("/cmd6") && nextFrame.includes("/cmd11"),
    );
    expect(pageFrame).not.toContain("/cmd0");
    expect(pageFrame).toContain("> /cmd6");
    expect(pageFrame).toContain("/cmd11");

    app.stdin.write("\r");
    await flush();

    expect(client.executeCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        commandId: "cmd.6",
        path: ["cmd6"],
      }),
    );
  });

  it("does not execute permission levels as slash subcommands", async () => {
    const client = createFakeClient(snapshot(), catalog);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    app.stdin.write("/permission full-access");
    app.stdin.write("\r");
    await flush();

    expect(client.executeCommand).not.toHaveBeenCalled();
    expect(app.lastFrame()).toContain(
      'Unknown command "/permission full-access"',
    );
  });

  it("reloads the command catalog after invalidation events", async () => {
    const client = createFakeClient(snapshot(), catalog);
    render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    expect(client.listCommands).toHaveBeenCalledTimes(1);

    client.emit({
      reason: "commands changed",
      timestamp: 1,
      type: "command.catalog.updated",
      version: "v2",
    });
    await flush();

    expect(client.listCommands).toHaveBeenCalledTimes(2);
  });

  it("opens model and session interactions and sends responses", async () => {
    const client = createFakeClient(snapshot());
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    client.emit({
      request: {
        commandRunId: "command_1",
        interactionId: "model_1",
        kind: "select-one",
        options: [{ id: "gpt-5.5", label: "GPT-5.5" }],
        subject: "model",
      },
      timestamp: 1,
      type: "interaction.requested",
    });
    await flush();
    expect(app.lastFrame()).toContain("Model");

    app.stdin.write("\r");
    await flush();
    expect(client.respondInteraction).toHaveBeenCalledWith("model_1", {
      choiceId: "gpt-5.5",
      kind: "accepted",
    });

    client.emit({
      commandRunId: "command_1",
      interactionId: "model_1",
      status: "accepted",
      timestamp: 2,
      type: "interaction.resolved",
    });
    client.emit({
      request: {
        commandRunId: "command_2",
        interactionId: "session_chooser",
        kind: "select-one",
        options: [{ id: "session_1", label: "Main" }],
        subject: "session",
      },
      timestamp: 3,
      type: "interaction.requested",
    });
    await flush();
    expect(app.lastFrame()).toContain("Session");
  });

  it("supports selection movement for generic select-one interactions", async () => {
    const client = createFakeClient(snapshot());
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    client.emit({
      request: {
        commandRunId: "command_1",
        interactionId: "generic_1",
        kind: "select-one",
        options: [
          { id: "first", label: "First" },
          { id: "second", label: "Second" },
        ],
        prompt: "Provider",
        subject: "provider",
      },
      timestamp: 1,
      type: "interaction.requested",
    });
    await flush();

    expect(app.lastFrame()).toContain("Provider");
    app.stdin.write("2");
    await flush();
    app.stdin.write("\r");
    await flush();

    expect(client.respondInteraction).toHaveBeenCalledWith("generic_1", {
      choiceId: "second",
      kind: "accepted",
    });
  });

  it("renders session selections as paged cards with updated time metadata", async () => {
    const client = createFakeClient(snapshot());
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    client.emit({
      request: {
        commandRunId: "command_1",
        interactionId: "session_chooser",
        kind: "select-one",
        options: Array.from({ length: 12 }, (_, index) => ({
          id: `session_${String(index + 1)}`,
          label:
            index === 0
              ? "This is a very long generated session title that should truncate before the hidden tail becomes visible"
              : `Session ${String(index + 1)}`,
          metadata: {
            updatedAt: new Date(2026, 0, index + 1, 9, 30).getTime(),
          },
        })),
        prompt: "Select session",
        subject: "session",
      },
      timestamp: 1,
      type: "interaction.requested",
    });
    await flush();

    const firstFrame = app.lastFrame() ?? "";
    expect(firstFrame).toContain("Session");
    expect(firstFrame).toContain("showing 1-10 of 12");
    expect(firstFrame).toContain("pgup/pgdn");
    expect(firstFrame).toContain("01-01 09:30");
    expect(firstFrame).toContain("This is a very long generated session title");
    expect(firstFrame).toContain("...");
    expect(firstFrame).not.toContain("hidden tail");
    expect(firstFrame).toContain("Session 10");
    expect(firstFrame).not.toContain("Session 11");

    app.stdin.write("\u001B[6~");
    const pageFrame = await waitForFrame(
      app,
      (nextFrame) =>
        nextFrame.includes("> Session 11") &&
        nextFrame.includes("showing 11-12 of 12"),
    );
    expect(pageFrame).not.toContain("Session 10");

    app.stdin.write("\r");
    await flush();

    expect(client.respondInteraction).toHaveBeenCalledWith("session_chooser", {
      choiceId: "session_11",
      kind: "accepted",
    });
  });

  it("opens confirm interactions and sends confirmation responses", async () => {
    const client = createFakeClient(snapshot());
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    client.emit({
      request: {
        commandRunId: "command_1",
        interactionId: "confirm_1",
        kind: "confirm",
        prompt: "Continue?",
        subject: "command",
      },
      timestamp: 1,
      type: "interaction.requested",
    });
    await flush();

    expect(app.lastFrame()).toContain("Confirm");
    app.stdin.write("\r");
    await flush();
    expect(client.respondInteraction).toHaveBeenCalledWith("confirm_1", {
      kind: "accepted",
      value: true,
    });
  });

  it("gives permission dialogs priority over interactions", async () => {
    const client = createFakeClient(snapshot());
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    client.emit({
      request: {
        commandRunId: "command_1",
        interactionId: "model_1",
        kind: "select-one",
        options: [{ id: "gpt-5.5", label: "GPT-5.5" }],
        subject: "model",
      },
      timestamp: 1,
      type: "interaction.requested",
    });
    client.emit({
      request: {
        sessionId: "session_1",
        rootSessionId: "session_1",
        callId: "call_test",
        messageId: "message_test",
        createdAt: 100,
        choices: [{ id: "allow", intent: "allow", label: "Allow" }],
        description: "Run bash",
        id: "permission_1",
        runId: "run_1",
        title: "Permission",
      },
      type: "permission.requested",
      permissionEpoch: "epoch",
      rootSessionId: "session_1",
      permissionRevision: 1,
    });
    await flush();

    expect(app.lastFrame()).toContain("Permission");
    expect(app.lastFrame()).not.toContain("Model");

    app.stdin.write("\r");
    await flush();
    expect(client.respondPermission).toHaveBeenCalledWith(
      "permission_1",
      {
        choiceId: "allow",
      },
      { permissionEpoch: "epoch", rootSessionId: "session_1" },
    );
  });

  it("defaults permission selection to first allow when available", async () => {
    const client = createFakeClient(snapshot());
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    client.emit({
      request: {
        sessionId: "session_1",
        rootSessionId: "session_1",
        callId: "call_test",
        messageId: "message_test",
        createdAt: 100,
        choices: [
          { id: "allow", intent: "allow", label: "Allow" },
          { id: "deny", intent: "deny", label: "Deny" },
        ],
        description: "Run bash",
        id: "permission_2",
        runId: "run_1",
        title: "Permission",
      },
      type: "permission.requested",
      permissionEpoch: "epoch",
      rootSessionId: "session_1",
      permissionRevision: 1,
    });
    await flush();

    app.stdin.write("\r");
    await flush();
    expect(client.respondPermission).toHaveBeenCalledWith(
      "permission_2",
      {
        choiceId: "allow",
      },
      { permissionEpoch: "epoch", rootSessionId: "session_1" },
    );
  });

  it("keeps escape on the deny permission safe default", async () => {
    const client = createFakeClient(snapshot());
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );

    await flush();
    client.emit({
      request: {
        sessionId: "session_1",
        rootSessionId: "session_1",
        callId: "call_test",
        messageId: "message_test",
        createdAt: 100,
        choices: [
          { id: "allow", intent: "allow", label: "Allow" },
          { id: "deny", intent: "deny", label: "Deny" },
        ],
        description: "Run bash",
        id: "permission_3",
        runId: "run_1",
        title: "Permission",
      },
      type: "permission.requested",
      permissionEpoch: "epoch",
      rootSessionId: "session_1",
      permissionRevision: 1,
    });
    await flush();

    app.stdin.write("\u001B");
    await flushEscapeInput();
    expect(client.respondPermission).toHaveBeenCalledWith(
      "permission_3",
      {
        choiceId: "deny",
      },
      { permissionEpoch: "epoch", rootSessionId: "session_1" },
    );
  });
});

describe("/rewind", () => {
  const target = { sessionId: "session_1", promptId: "prompt_terminal" };
  async function openRewind(
    preview: NonNullable<TerminalClient["previewRewind"]>,
  ): Promise<{
    app: ReturnType<typeof render>;
    client: ReturnType<typeof createFakeClient>;
  }> {
    const client = createFakeClient(
      { ...snapshot(), prompts: [completedPrompt("succeeded")] },
      filterCommandCatalogBySurface(buildCommandCatalog(), "tui"),
    );
    client.previewRewind = preview;
    client.rewindSession.mockResolvedValue({
      sessionId: target.sessionId,
      restoredText: "original draft",
      restoredImages: [
        { name: "restored.png", mimeType: "image/png", data: "QUJD" },
      ],
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await flush();
    app.stdin.write("/rewind");
    await flush();
    app.stdin.write("\r");
    await waitForFrame(app, (frame) => frame.includes("Rewind to…"));
    app.stdin.write("\r");
    return { app, client };
  }

  it.each(["zero", "unsupported"])(
    "rewinds only the conversation when preview is %s",
    async (kind) => {
      const preview = vi.fn<NonNullable<TerminalClient["previewRewind"]>>();
      if (kind === "unsupported")
        preview.mockRejectedValue(
          new Error("Unsupported daemon rpc method: previewRewind"),
        );
      else
        preview.mockResolvedValue({
          changedFileCount: 0,
          conflicts: [],
          unavailable: [],
          planHash: "hash",
        });
      const { app, client } = await openRewind(preview);
      await waitForFrame(app, (frame) =>
        frame.includes("Rewind 1 turn. Enter to confirm"),
      );
      expect(preview).toHaveBeenCalledWith(target);
      app.stdin.write("\r");
      await waitForFrame(app, (frame) => frame.includes("original draft"));
      expect(client.rewindSession.mock.calls).toStrictEqual([[target]]);
      expect(client.submitPromptAccepted).not.toHaveBeenCalled();
    },
  );

  it.each(["idle", "running"])(
    "checks Undo only when idle and handles a missing method while %s",
    async (state) => {
      const initial = snapshot();
      const client = createFakeClient(
        {
          ...initial,
          sessions: initial.sessions.map((session) => ({
            ...session,
            undoRewindRevision: 2,
          })),
          status:
            state === "idle"
              ? { kind: "idle" }
              : { kind: "running", runId: "active" },
        },
        filterCommandCatalogBySurface(buildCommandCatalog(), "tui"),
      );
      const check = vi
        .fn<NonNullable<TerminalClient["checkUndoRewind"]>>()
        .mockRejectedValue(
          new Error("Unsupported daemon rpc method: checkUndoRewind"),
        );
      client.checkUndoRewind = check;
      client.undoRewind = vi.fn();
      const app = render(
        <OhbabyTerminalApp
          client={client}
          subscribeEvents={client.subscribeEvents}
        />,
      );
      await flush();
      app.stdin.write("/rewind");
      await flush();
      app.stdin.write("\r");
      await waitForFrame(app, (frame) =>
        frame.includes("Nothing to rewind yet."),
      );
      if (state === "idle")
        expect(check).toHaveBeenCalledWith({
          sessionId: target.sessionId,
          revision: 2,
        });
      else expect(check).not.toHaveBeenCalled();
      expect(app.lastFrame()).not.toContain("Undo revert");
      expect(app.lastFrame()).not.toContain("Unsupported daemon");
    },
  );

  it("surfaces a rejected preview without offering a rewind", async () => {
    const { app, client } = await openRewind(() =>
      Promise.reject(
        Object.assign(new Error("busy"), { code: "SESSION_RUNNING" }),
      ),
    );
    await waitForFrame(app, (frame) => frame.includes("session is busy"));
    expect(app.lastFrame()).not.toContain("Enter to confirm");
    expect(client.rewindSession).not.toHaveBeenCalled();
  });

  it("sends the approved force plan and returns text with images to the editor", async () => {
    const { app, client } = await openRewind(() =>
      Promise.resolve({
        changedFileCount: 1,
        planHash: "updated",
        conflicts: [],
        unavailable: [{ path: "gone.txt", reason: "no-backup" }],
      }),
    );
    await waitForFrame(app, (frame) => frame.includes("1 file was changed"));
    app.stdin.write("\r");
    await waitForFrame(app, (frame) =>
      frame.includes("Also rewind file changes?"),
    );
    app.stdin.write("y");
    await waitForFrame(app, (frame) => frame.includes("Overwrite anyway?"));
    expect(app.lastFrame()).toContain("gone.txt");
    app.stdin.write("y");
    await waitForFrame(
      app,
      (frame) =>
        frame.includes("original draft") &&
        frame.includes("1 image: restored.png"),
    );
    expect(client.rewindSession.mock.calls).toStrictEqual([
      [{ ...target, files: "force", planHash: "updated" }],
    ]);
    expect(client.submitPromptAccepted).not.toHaveBeenCalled();
  });
});

describe("/bg Background tasks", () => {
  const tuiCatalog = filterCommandCatalogBySurface(
    buildCommandCatalog(),
    "tui",
  );
  const rows = (): ReturnType<typeof typicalRows> =>
    typicalRows().map((row) => ({
      ...row,
      rootSessionId: "session_1",
      sessionId: "session_1",
    }));

  it("only notes, without opening a panel, when the chat ran only foreground commands", async () => {
    const client = createFakeClient(snapshot(), tuiCatalog);
    Object.assign(
      client,
      fakeTaskClient(rows().filter((row) => row.mode === "foreground")),
    );
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await flush();
    expect(app.lastFrame()).not.toContain("/bg background");
    app.stdin.write("/bg");
    await flush();
    app.stdin.write("\r");
    await waitForFrame(app, (value) =>
      value.includes("No background tasks in this chat."),
    );
    expect(app.lastFrame()).not.toContain("Running ");
  });

  it("shows the running count, opens the panel in place of the chat and closes with Esc", async () => {
    const client = createFakeClient(snapshot(), tuiCatalog);
    Object.assign(client, fakeTaskClient(rows()));
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await waitForFrame(app, (value) =>
      value.includes("/bg background · 2 running"),
    );
    app.stdin.write("/bg");
    await flush();
    app.stdin.write("\r");
    const open = await waitForFrame(app, (value) => value.includes("Done 3"));
    expect(open).toContain("Background tasks");
    expect(open).toContain("Running 2");
    expect(open).not.toContain("git status");
    // The panel owns the keyboard: Ctrl+G does not open the subagent browser.
    app.stdin.write("\u0007");
    await flush();
    expect(app.lastFrame()).not.toContain("Subagents · Read only");
    app.stdin.write("\u001B");
    await flushEscapeInput();
    await waitForFrame(app, (value) => !value.includes("Done 3"));
  });

  it("keeps task results out of the chat and marks the bash call that started one", async () => {
    const base = snapshot();
    const session = base.sessions[0];
    const client = createFakeClient(
      {
        ...base,
        sessions: [
          {
            ...session,
            messages: [
              {
                createdAt: "2026-05-14T00:00:01.000Z",
                id: "start",
                role: "assistant",
                runId: "run_1",
                parts: [
                  {
                    type: "tool-call",
                    call: {
                      id: "call_bg",
                      name: "bash",
                      input: { command: "pnpm dev" },
                      status: "completed",
                    },
                  },
                  {
                    type: "tool-result",
                    result: {
                      callId: "call_bg",
                      output: "Started",
                      details: {
                        kind: "bash",
                        mode: "background",
                        jobId: "job_dev",
                        status: "running",
                      },
                    },
                  },
                ],
              },
              {
                createdAt: "2026-05-14T00:00:02.000Z",
                id: "result",
                role: "user",
                runId: "run_2",
                runtimeInputKind: "background-task-result",
                parts: [{ type: "text", text: "TASK-RESULT-FOR-AGENT" }],
              },
            ],
          },
        ],
      },
      tuiCatalog,
    );
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    const frame = await waitForFrame(app, (value) =>
      value.includes("pnpm dev"),
    );
    expect(frame).toContain("pnpm dev · background");
    expect(frame).not.toContain("TASK-RESULT-FOR-AGENT");
    expect(frame).not.toContain("Started in background");
  });
});

function approval(
  id: string,
  sourceLabel = "Child agent",
): UiPermissionRequest {
  return {
    id,
    sessionId: "child",
    rootSessionId: "session_1",
    runId: "child-run",
    callId: "child-call",
    messageId: "child-message",
    sourceLabel,
    createdAt: 100,
    title: `Approve ${id}`,
    description: "Edit src/a.ts",
    choices: [
      { id: "allow_once", label: "Allow once", intent: "allow" },
      { id: "reject", label: "Reject", intent: "deny" },
    ],
  };
}

describe("independent TUI approvals", () => {
  it("keeps an abnormal selected child unready and requests a main session while history waits", async () => {
    const initial = snapshot();
    const child = {
      ...initial.sessions[0],
      id: "child",
      parentId: "session_1",
      isSubagent: true,
    };
    const client = createFakeClient({
      ...initial,
      activeSessionId: "child",
      sessions: [...initial.sessions, child],
      permissions: [],
    });
    client.readSessionSnapshot.mockImplementation(
      () => new Promise(() => undefined),
    );
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await waitForFrame(app, (frame) =>
      frame.includes("Return to a main session to approve requests."),
    );
    app.stdin.write("\r");
    await flush();
    expect(client.respondPermission).not.toHaveBeenCalled();
    expect(app.lastFrame()).not.toContain("Permission:");
    expect(client.getPermissionSnapshot).toHaveBeenCalledWith(
      expect.objectContaining({ rootSessionId: "child" }),
    );
  });

  it("restores approvals and permits non-first selection while chat history is unavailable", async () => {
    const initial = {
      ...snapshot(),
      permissions: [approval("p1"), approval("p2")],
    };
    const client = createFakeClient(initial);
    client.readSessionSnapshot.mockImplementation(
      () => new Promise(() => undefined),
    );
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await flush();
    await flush();
    expect(app.lastFrame()).toContain("Child agent");
    expect(app.lastFrame()).toContain("Approve p1");
    expect(app.lastFrame()).not.toContain("Cancel run");
    app.stdin.write("]");
    await flush();
    expect(app.lastFrame()).toContain("Approve p2");
    app.stdin.write("\r");
    await flush();
    expect(client.respondPermission).toHaveBeenCalledWith(
      "p2",
      { choiceId: "allow_once" },
      { permissionEpoch: "epoch", rootSessionId: "session_1" },
    );
  });

  it("locks approval on transport failure until its new baseline arrives, independently of old full snapshots", async () => {
    const initial = { ...snapshot(), permissions: [approval("p1")] };
    const client = createFakeClient(initial);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await flush();
    await flush();
    let release!: (value: UiPermissionSnapshot) => void;
    client.getPermissionSnapshot.mockImplementation(
      (input: { rootSessionId: string | null }) =>
        input.rootSessionId === null
          ? Promise.resolve({
              permissionEpoch: "epoch",
              rootSessionId: null,
              permissionRevision: 0,
              requests: [],
            })
          : new Promise<UiPermissionSnapshot>((resolve) => {
              release = resolve;
            }),
    );
    client.failPermissionTransport();
    await flush();
    app.stdin.write("\r");
    await flush();
    expect(client.respondPermission).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(typeof release).toBe("function");
    });
    release({
      permissionEpoch: "epoch",
      rootSessionId: "session_1",
      permissionRevision: 2,
      requests: [],
    });
    await flush();
    client.emit({ type: "snapshot.replaced", snapshot: initial });
    await flush();
    expect(app.lastFrame()).not.toContain("Approve p1");
  });
  it("keeps a severely unavailable root frozen through retry keys and delivery failures", async () => {
    const client = createFakeClient({
      ...snapshot(),
      permissions: [approval("frozen")],
    });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await waitForFrame(app, (frame) => frame.includes("Approve frozen"));
    const queries = client.getPermissionSnapshot.mock.calls.length;
    client.emit({
      type: "permission.unavailable",
      permissionEpoch: "epoch",
      rootSessionId: "session_1",
      reason: "Approval projection is unavailable.",
    });
    await flush();
    app.stdin.write("r");
    await flush();
    client.failPermissionTransport();
    await flush();
    await flush();
    app.stdin.write("\r");
    await flush();
    expect(client.getPermissionSnapshot).toHaveBeenCalledTimes(queries);
    expect(client.respondPermission).not.toHaveBeenCalled();
    expect(app.lastFrame()).not.toContain("R retry approval sync");
  });

  it("retries a transient approval query without waiting for failed chat history", async () => {
    const client = createFakeClient({
      ...snapshot(),
      permissions: [approval("retry")],
    });
    client.readSessionSnapshot.mockRejectedValue(new Error("history failed"));
    client.getPermissionSnapshot.mockRejectedValueOnce(
      new Error("temporary approval failure"),
    );
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await waitForFrame(app, (frame) => frame.includes("Approve retry"));
    expect(client.getPermissionSnapshot).toHaveBeenCalledTimes(2);
    app.stdin.write("\r");
    await flush();
    expect(client.respondPermission).toHaveBeenCalledWith(
      "retry",
      { choiceId: "allow_once" },
      { permissionEpoch: "epoch", rootSessionId: "session_1" },
    );
  });

  it("shows a new independent id for the same call and ignores stale history and ordinary copies", async () => {
    const first = approval("p1");
    const client = createFakeClient({ ...snapshot(), permissions: [first] });
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await waitForFrame(app, (frame) => frame.includes("Approve p1"));
    client.emit({
      type: "permission.resolved",
      permissionEpoch: "epoch",
      rootSessionId: "session_1",
      permissionRevision: 2,
      requestId: "p1",
      sessionId: "child",
      reason: "once",
    });
    client.emit({
      type: "permission.requested",
      permissionEpoch: "epoch",
      rootSessionId: "session_1",
      permissionRevision: 3,
      request: approval("p2"),
    });
    client.emit({
      type: "snapshot.replaced",
      snapshot: { ...snapshot(), permissions: [first] },
    });
    await waitForFrame(app, (frame) => frame.includes("Approve p2"));
    expect(app.lastFrame()).not.toContain("Approve p1");
    app.stdin.write("\r");
    await flush();
    expect(client.respondPermission).toHaveBeenCalledWith(
      "p2",
      { choiceId: "allow_once" },
      { permissionEpoch: "epoch", rootSessionId: "session_1" },
    );
  });
  it.each(["Escape", "Ctrl+C"])(
    "does not redirect %s Stop from the displayed run A to a newly discovered B",
    async (key) => {
      const client = createFakeClient({
        ...snapshot(),
        status: { kind: "running", runId: "run-A" },
      });
      const app = render(
        <OhbabyTerminalApp
          client={client}
          subscribeEvents={client.subscribeEvents}
        />,
      );
      await flush();
      if (key === "Escape") {
        app.stdin.write("\u001B");
        await waitForFrame(app, (frame) =>
          frame.includes("Press Esc again to interrupt"),
        );
      }
      client.getSessionControl.mockResolvedValue({
        runtimeEpoch: "epoch",
        sessionId: "session_1",
        rootSessionId: "session_1",
        runId: "run-B",
        driver: "user",
      });
      app.stdin.write(key === "Escape" ? "\u001B" : "\u0003");
      await flush();
      expect(client.abortRun).not.toHaveBeenCalled();
      app.unmount();
    },
  );
  it("does not discover and stop a run on Ctrl+C while control is unknown", async () => {
    const client = createFakeClient(snapshot());
    const control = client.getSessionControl.mockImplementation(
      () => new Promise(() => undefined),
    );
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await flush();
    const calls = control.mock.calls.length;
    app.stdin.write("\u0003");
    await flush();
    expect(control).toHaveBeenCalledTimes(calls);
    expect(client.abortRun).not.toHaveBeenCalled();
    app.unmount();
  });
  it("offers explicit forget for an unknown submission without replaying it", async () => {
    const client = createFakeClient(snapshot());
    client.submitPromptAccepted.mockRejectedValue(
      new TypeError("fetch failed"),
    );
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await flush();
    app.stdin.write("uncertain prompt");
    app.stdin.write("\r");
    await waitForFrame(app, (frame) => frame.includes("Ctrl+X forget"));
    app.stdin.write("\u0018");
    await flush();
    expect(client.submitPromptAccepted).toHaveBeenCalledTimes(1);
    expect(app.lastFrame()).not.toContain("Ctrl+X forget");
    app.unmount();
  });
  it("refreshes Ink Static for a completed source part append and ignores its duplicate", async () => {
    vi.stubEnv("OHBABY_TUI_STATIC_TRANSCRIPT", "1");
    try {
      const initial = snapshot();
      const client = createFakeClient({
        ...initial,
        sessions: initial.sessions.map((session) => ({
          ...session,
          messages: [
            {
              id: "done",
              role: "assistant",
              status: "completed",
              createdAt: "2026-01-01",
              parts: [{ id: "part", type: "text", text: "😀hello" }],
            },
          ],
        })),
      });
      const app = render(
        <OhbabyTerminalApp
          client={client}
          subscribeEvents={client.subscribeEvents}
        />,
      );
      await flush();
      const append = {
        type: "session.changed" as const,
        version: {
          runtimeEpoch: "epoch",
          sessionId: "session_1",
          viewGeneration: "test-view",
          sessionRevision: 2,
        },
        textAppends: [
          { messageId: "done", partId: "part", offset: 7, text: " world" },
        ],
      };
      client.emit(append);
      await waitForFrame(app, (frame) => frame.includes("😀hello world"));
      client.emit(append);
      await flush();
      expect(app.lastFrame()).toContain("😀hello world");
      expect(app.lastFrame()).not.toContain("world world");
      app.unmount();
    } finally {
      vi.unstubAllEnvs();
    }
  });
  it.each(["root", "unknown", "changed"])(
    "uses only verified root Stop for a child approval (%s control)",
    async (state) => {
      const request = {
        ...approval("child-stop"),
        sessionId: "child",
        rootSessionId: "session_1",
        runId: "child-run",
      };
      const client = createFakeClient({
        ...snapshot(),
        permissions: [request],
        status: { kind: "running", runId: "root-run" },
      });
      if (state === "unknown")
        client.getSessionControl.mockImplementation(
          () => new Promise(() => undefined),
        );
      const app = render(
        <OhbabyTerminalApp
          client={client}
          subscribeEvents={client.subscribeEvents}
        />,
      );
      await waitForFrame(app, (frame) => frame.includes("Approve child-stop"));
      if (state === "changed")
        client.getSessionControl.mockResolvedValue({
          runtimeEpoch: "epoch",
          sessionId: "session_1",
          rootSessionId: "session_1",
          runId: "new-root-run",
          driver: "user",
        });
      app.stdin.write("\u0003");
      await flush();
      if (state === "root")
        expect(client.abortRun).toHaveBeenCalledWith("root-run");
      else expect(client.abortRun).not.toHaveBeenCalled();
      expect(client.abortRun).not.toHaveBeenCalledWith("child-run");
      app.unmount();
    },
  );
  it("keeps drafts editable and confirmed Stop available while the core view hangs", async () => {
    const client = createFakeClient({
      ...snapshot(),
      status: { kind: "running", runId: "run_1" },
    });
    client.readSessionSnapshot.mockImplementation(
      () => new Promise(() => undefined),
    );
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await flush();
    app.stdin.write("draft while syncing");
    app.stdin.write("\r");
    await flush();
    expect(app.lastFrame()).toContain("draft while syncing");
    expect(client.submitPromptAccepted).not.toHaveBeenCalled();
    app.stdin.write("\u001B");
    await waitForFrame(app, (frame) =>
      frame.includes("Press Esc again to interrupt"),
    );
    app.stdin.write("\u001B");
    await flushEscapeInput();
    expect(client.abortRun).toHaveBeenCalledWith("run_1");
    expect(client.getSnapshot).not.toHaveBeenCalled();
  });
});

it("keeps a real runtime error visible when restored reasoning is unavailable", async () => {
  const client = createFakeClient({
    ...snapshot(),
    status: {
      kind: "error",
      message: "actual runtime failure",
      recoverable: true,
    },
  });
  const getSessionView = client.getSessionView;
  if (!getSessionView) throw new Error("Missing session-view fixture");
  client.getSessionView = async (query) => ({
    ...(await getSessionView(query)),
    reasoningMissing: true,
  });
  const app = render(
    <OhbabyTerminalApp
      client={client}
      subscribeEvents={client.subscribeEvents}
    />,
  );
  try {
    const frame = await waitForFrame(app, (value) =>
      value.includes("actual runtime failure"),
    );
    expect(frame).not.toContain("Some reasoning is unavailable");
  } finally {
    app.unmount();
  }
});

function createFakeClient(
  initialSnapshot: UiSnapshot,
  commandCatalog: TuiCommandCatalog = catalog,
): TerminalClient & {
  readonly emit: (event: UiEvent) => void;
  readonly abortRun: ReturnType<typeof vi.fn>;
  readonly acquirePromptEditLease: ReturnType<typeof vi.fn>;
  readonly updateSessionModel: ReturnType<typeof vi.fn>;
  readonly selectDefaultModel: ReturnType<typeof vi.fn>;
  readonly selectSubagentModel: ReturnType<typeof vi.fn>;
  readonly updateSessionReasoning: ReturnType<typeof vi.fn>;
  readonly renameSession: ReturnType<typeof vi.fn>;
  readonly forkSession: ReturnType<typeof vi.fn>;
  readonly rewindSession: ReturnType<typeof vi.fn>;
  readonly openSideChat: ReturnType<typeof vi.fn>;
  readonly listSideChats: ReturnType<typeof vi.fn>;
  readonly closeSideChat: ReturnType<typeof vi.fn>;
  readonly archiveSession: ReturnType<typeof vi.fn>;
  readonly compactSession: ReturnType<typeof vi.fn>;
  readonly steerQueuedPrompt: ReturnType<typeof vi.fn>;
  readonly resendSteerInput: ReturnType<
    typeof vi.fn<TerminalClient["resendSteerInput"]>
  >;
  readonly cancelQueuedPrompt: ReturnType<typeof vi.fn>;
  readonly connectModel: ReturnType<typeof vi.fn>;
  readonly executeCommand: ReturnType<typeof vi.fn>;
  readonly editQueuedPrompt: ReturnType<typeof vi.fn>;
  readonly resubmitRetainedPrompt: ReturnType<typeof vi.fn>;
  readonly getContextWindowUsage: ReturnType<typeof vi.fn>;
  readonly getCurrentModel: ReturnType<typeof vi.fn>;
  readonly getSessionControl: ReturnType<typeof vi.fn>;
  readonly getSnapshot: ReturnType<typeof vi.fn>;
  readonly readSessionSnapshot: ReturnType<typeof vi.fn>;
  readonly installSourceSnapshot: (snapshot: UiSnapshot) => void;
  readonly getPermissionSnapshot: ReturnType<typeof vi.fn>;
  readonly failPermissionTransport: () => void;
  readonly listCommands: ReturnType<typeof vi.fn>;
  readonly probeModelContextWindow: ReturnType<typeof vi.fn>;
  readonly respondInteraction: ReturnType<typeof vi.fn>;
  readonly respondPermission: ReturnType<typeof vi.fn>;
  readonly releasePromptEditLease: ReturnType<typeof vi.fn>;
  readonly renewPromptEditLease: ReturnType<typeof vi.fn>;
  readonly setPermission: ReturnType<typeof vi.fn>;
  readonly setSearchApiKey: ReturnType<typeof vi.fn>;
  readonly submitPromptAccepted: ReturnType<typeof vi.fn>;
  readonly submitPromptAndWait: ReturnType<typeof vi.fn>;
  readonly waitForPrompt: ReturnType<typeof vi.fn>;
} {
  const handlers = new Set<UiEventHandler>();
  const permissionHandlers = new Map<
    (event: UiPermissionEvent) => void,
    ((error: unknown) => void) | undefined
  >();
  let pendingPermissions = [...initialSnapshot.permissions];
  let permissionRevision = initialSnapshot.permissions.length;
  let sourceState = createStateFromSnapshot(initialSnapshot);
  let sessionRevision = 1;
  const readSessionSnapshot = vi.fn(() =>
    Promise.resolve(sourceState.snapshot),
  );
  const sourceView = (value: UiSnapshot, sessionId: string): UiSessionView => ({
    version: {
      runtimeEpoch: "epoch",
      sessionId: value.activeSessionId ?? sessionId,
      viewGeneration: "test-view",
      sessionRevision,
    },
    session: value.sessions.find((session) => session.id === sessionId) ?? {
      id: sessionId,
      title: sessionId,
      createdAt: "2026-01-01",
      updatedAt: "2026-01-01",
      messages: [],
    },
    runs: value.runs.length
      ? value.runs.filter((run) => run.sessionId === sessionId)
      : value.status.kind === "running" || value.status.kind === "error"
        ? [
            {
              id:
                value.status.kind === "running"
                  ? value.status.runId
                  : "run-error",
              sessionId,
              status: value.status,
              startedAt: "2026-01-01",
              updatedAt: "2026-01-01",
            },
          ]
        : [],
    prompts: (value.prompts ?? []).filter(
      (prompt) => prompt.sessionId === sessionId,
    ),
    history: { hasMore: false },
    reasoningMissing: false,
    goal: {
      status: "ready",
      value:
        value.goals?.find((item) => item.sessionId === sessionId)?.goal ?? null,
    },
    todo: {
      status: "ready",
      value: value.todos?.find((item) => item.sessionId === sessionId) ?? null,
    },
    context: {
      status: "ready",
      value:
        value.contextWindowUsages?.find(
          (item) => item.sessionId === sessionId,
        ) ?? null,
    },
  });

  return {
    installSourceSnapshot(value): void {
      sourceState = createStateFromSnapshot(value);
      for (const handler of handlers)
        handler({
          type: "session.index.invalidated",
          selectedSessionId: value.activeSessionId,
        });
    },
    readSessionSnapshot,
    getSessionView: vi.fn(async ({ sessionId }: { sessionId: string }) =>
      sourceView(await readSessionSnapshot(), sessionId),
    ),
    getSessionHistory: vi.fn(({ sessionId }: { sessionId: string }) =>
      Promise.resolve({
        version: sourceView(sourceState.snapshot, sessionId).version,
        runs: [],
        messages: [],
        prompts: [],
        reasoningMissing: false,
        hasMore: false,
      }),
    ),
    getSessionControl: vi.fn(({ sessionId }: { sessionId: string }) =>
      Promise.resolve({
        runtimeEpoch: "epoch",
        sessionId,
        rootSessionId: sessionId,
        runId:
          sourceState.runs.find(
            (run) =>
              run.sessionId === sessionId && run.status.kind === "running",
          )?.id ??
          (sourceState.runtime.kind === "running"
            ? sourceState.runtime.runId
            : null),
        driver: "user" as const,
      }),
    ),
    getPromptReceipt: vi.fn(
      ({ clientRequestId }: { clientRequestId: string }) =>
        Promise.resolve({
          runtimeEpoch: "epoch",
          clientRequestId,
          receipt: null,
        }),
    ),
    getSelectedSessionId: () => Promise.resolve(sourceState.activeSessionId),
    getSessionIndex: () =>
      Promise.resolve(
        sourceState.snapshot.sessions.map(
          ({ messages: _messages, ...entry }) => entry,
        ),
      ),
    createSession: () => Promise.reject(new Error("Unused test method")),
    selectSession: () => Promise.resolve(),
    getPermissionSnapshot: vi.fn(
      (input: {
        rootSessionId: string | null;
      }): Promise<UiPermissionSnapshot> =>
        Promise.resolve({
          permissionEpoch: "epoch",
          rootSessionId: input.rootSessionId,
          permissionRevision,
          requests: pendingPermissions.filter(
            (request) => request.rootSessionId === input.rootSessionId,
          ),
        }),
    ),
    subscribePermissionEvents(handler, onError): () => void {
      permissionHandlers.set(handler, onError);
      return () => {
        permissionHandlers.delete(handler);
      };
    },
    failPermissionTransport(): void {
      const errors = [...permissionHandlers.values()];
      permissionHandlers.clear();
      for (const onError of errors)
        onError?.(new Error("local delivery failed"));
    },
    abortRun: vi.fn(() => Promise.resolve()),
    acquirePromptEditLease: vi.fn((input: { readonly promptId: string }) => {
      const prompt = initialSnapshot.prompts?.find(
        (candidate) => candidate.promptId === input.promptId,
      );
      return prompt
        ? Promise.resolve({
            editLeaseId: "lease_1",
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            ownerClientId: "client_tui",
            prompt,
          })
        : Promise.reject(new Error("prompt not found"));
    }),
    updateSessionModel: vi.fn(() => Promise.reject(new Error("unused"))),
    selectDefaultModel: vi.fn(() =>
      Promise.resolve({
        ok: true as const,
        active: null,
        subagent: null,
        models: [],
      }),
    ),
    selectSubagentModel: vi.fn(() =>
      Promise.resolve({
        ok: true as const,
        active: null,
        subagent: null,
        models: [],
      }),
    ),
    updateSessionReasoning: vi.fn(() =>
      Promise.reject(new Error("Unused reasoning test stub")),
    ),
    renameSession: vi.fn(() =>
      Promise.reject(new Error("Unused rename test stub")),
    ),
    exportSession: vi.fn(() => Promise.reject(new Error("Not implemented"))),
    forkSession: vi.fn(() => Promise.reject(new Error("unused"))),
    rewindSession: vi.fn(() => Promise.reject(new Error("unused"))),
    openSideChat: vi.fn(() => Promise.reject(new Error("unused"))),
    listSideChats: vi.fn(() => Promise.resolve({ sideChats: [] })),
    closeSideChat: vi.fn(() => Promise.resolve()),
    archiveSession: vi.fn(() => Promise.resolve()),
    compactSession: vi.fn(() =>
      Promise.resolve({
        sessionId: initialSnapshot.activeSessionId ?? "session_1",
        status: "not-needed" as const,
        usageAfter: {
          contextLimit: 100,
          currentTokens: 1,
          modelId: "fake-model",
          remainingTokens: 99,
          usageRatio: 0.01,
        },
        usageBefore: {
          contextLimit: 100,
          currentTokens: 1,
          modelId: "fake-model",
          remainingTokens: 99,
          usageRatio: 0.01,
        },
      }),
    ),
    steerQueuedPrompt: vi.fn(() => Promise.reject(new Error("unused"))),
    resendSteerInput: vi.fn<TerminalClient["resendSteerInput"]>(() =>
      Promise.reject(new Error("unused")),
    ),
    cancelQueuedPrompt: vi.fn((input: { readonly promptId: string }) => {
      const prompt = initialSnapshot.prompts?.find(
        (candidate) => candidate.promptId === input.promptId,
      );
      return prompt
        ? Promise.resolve({ ...prompt, status: "cancelled" as const })
        : Promise.reject(new Error("prompt not found"));
    }),
    connectModel: vi.fn(() =>
      Promise.resolve({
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
      } as const),
    ),
    setSearchApiKey: vi.fn(() => Promise.resolve(searchConnectResult())),
    emit(event): void {
      if (
        event.type === "permission.requested" ||
        event.type === "permission.resolved" ||
        event.type === "permission.unavailable" ||
        event.type === "permission.resync-required"
      ) {
        if (event.type === "permission.requested") {
          pendingPermissions.push(event.request);
          permissionRevision = event.permissionRevision;
        }
        if (event.type === "permission.resolved") {
          pendingPermissions = pendingPermissions.filter(
            (request) => request.id !== event.requestId,
          );
          permissionRevision = event.permissionRevision;
        }
        for (const handler of permissionHandlers.keys()) handler(event);
      }
      if (
        [
          "session.updated",
          "message.appended",
          "message.updated",
          "message.part.delta",
          "message.reasoning.delta",
          "message.reasoning.end",
          "run.updated",
          "prompt.submitted",
          "prompt.updated",
          "todo.updated",
          "goal.updated",
        ].includes(event.type)
      ) {
        const previousSessionId = sourceState.activeSessionId;
        sourceState = applyTuiEvent(sourceState, event);
        if (
          event.type === "message.reasoning.delta" ||
          event.type === "message.reasoning.end"
        ) {
          sourceState = {
            ...sourceState,
            snapshot: {
              ...sourceState.snapshot,
              sessions: sourceState.sessions.map((session) => ({
                ...session,
                messages: session.messages.map((message) =>
                  message.id === event.messageId
                    ? {
                        ...message,
                        parts: [
                          ...message.parts.filter(
                            (part) => part.type !== "reasoning",
                          ),
                          {
                            id: `${message.id}-thought`,
                            type: "reasoning" as const,
                            text: event.content,
                            ...(event.type === "message.reasoning.end"
                              ? {
                                  endReason: "normal" as const,
                                  saveState: "saved" as const,
                                }
                              : {}),
                          },
                        ],
                      }
                    : message,
                ),
              })),
            },
          };
        }
        sourceState = {
          ...sourceState,
          sessions: sourceState.snapshot.sessions,
        };
        if (previousSessionId !== sourceState.activeSessionId)
          for (const handler of handlers)
            handler({
              type: "session.index.invalidated",
              selectedSessionId: sourceState.activeSessionId,
            });
        sessionRevision++;
        const sessionId =
          "sessionId" in event && typeof event.sessionId === "string"
            ? event.sessionId
            : sourceState.activeSessionId;
        if (sessionId) {
          const next = sourceView(sourceState.snapshot, sessionId);
          for (const handler of handlers)
            handler({
              type: "session.changed",
              version: next.version,
              session: next.session,
              messages: next.session.messages,
              runs: next.runs,
              prompts: next.prompts,
              todo: next.todo,
              goal: next.goal,
              context: next.context,
            });
        }
        return;
      }
      sourceState = applyTuiEvent(sourceState, event);
      for (const handler of handlers) {
        handler(event);
      }
    },
    resubmitRetainedPrompt: vi.fn(() =>
      Promise.reject(new Error("Unused retained resubmission stub")),
    ),
    editQueuedPrompt: vi.fn(
      (input: { readonly promptId: string; readonly text: string }) => {
        const prompt = initialSnapshot.prompts?.find(
          (candidate) => candidate.promptId === input.promptId,
        );
        return prompt
          ? Promise.resolve({ ...prompt, text: input.text })
          : Promise.reject(new Error("prompt not found"));
      },
    ),
    executeCommand: vi.fn(() =>
      Promise.resolve({
        status: "completed" as const,
        commandRunId: "command_1",
        clientInvocationId: "invoke_1",
        outputCount: 0,
        eventCount: 0,
      }),
    ),
    getContextWindowUsage: vi.fn(() => Promise.resolve(null)),
    getCurrentModel: vi.fn(() => Promise.resolve(null)),
    getSnapshot: vi.fn(() => Promise.resolve(initialSnapshot)),
    listCommands: vi.fn(() => Promise.resolve(commandCatalog)),
    probeModelContextWindow: vi.fn(() =>
      Promise.resolve({
        contextWindowSource: "default",
        contextWindowTokens: 128_000,
      } as const),
    ),
    respondInteraction: vi.fn(() => Promise.resolve()),
    respondPermission: vi.fn(() => Promise.resolve()),
    releasePromptEditLease: vi.fn((input: { readonly promptId: string }) => {
      const prompt = initialSnapshot.prompts?.find(
        (candidate) => candidate.promptId === input.promptId,
      );
      return prompt
        ? Promise.resolve(prompt)
        : Promise.reject(new Error("prompt not found"));
    }),
    renewPromptEditLease: vi.fn(
      (input: { readonly promptId: string; readonly editLeaseId: string }) => {
        const prompt = initialSnapshot.prompts?.find(
          (candidate) => candidate.promptId === input.promptId,
        );
        return prompt
          ? Promise.resolve({
              editLeaseId: input.editLeaseId,
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
              ownerClientId: "client_tui",
              prompt,
            })
          : Promise.reject(new Error("prompt not found"));
      },
    ),
    setPermission: vi.fn(() =>
      Promise.resolve({
        level: "default",
        mode: "auto",
        sessionRules: [],
      } as const),
    ),
    submitPromptAccepted: vi.fn(() =>
      Promise.resolve({
        clientRequestId: "request_tui",
        createdAt: "2026-08-14T00:00:00.000Z",
        promptId: "prompt_tui",
        sessionId: initialSnapshot.activeSessionId ?? "session_1",
        status: "queued" as const,
        userMessageId: "message_tui",
      }),
    ),
    submitPromptAndWait: vi.fn(() =>
      Promise.resolve(promptCompletionForFakeClient(initialSnapshot)),
    ),
    waitForPrompt: vi.fn(() =>
      Promise.resolve(promptCompletionForFakeClient(initialSnapshot)),
    ),
    subscribeEvents(handler: UiEventHandler): () => void {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
  };
}

function promptCompletionForFakeClient(
  initialSnapshot: UiSnapshot,
): UiPromptCompletion {
  return {
    prompt: {
      clientRequestId: "request_tui",
      createdAt: "2026-08-14T00:00:00.000Z",
      endedAt: "2026-08-14T00:00:01.000Z",
      promptId: "prompt_tui",
      scopeKey: "/workspace",
      sessionId: initialSnapshot.activeSessionId ?? "session_1",
      status: "succeeded" as const,
      text: "hello",
      updatedAt: "2026-08-14T00:00:01.000Z",
      userMessageId: "message_tui",
    },
  };
}

function command(
  input: Pick<TuiCommandSpec, "description" | "id" | "path"> &
    Partial<TuiCommandSpec>,
): TuiCommandSpec {
  return {
    argumentMode: "argv",
    category: "system",
    source: "builtin",
    surfaces: ["tui"],
    ...input,
  };
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(error: unknown): void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((innerResolve, innerReject) => {
    resolve = innerResolve;
    reject = innerReject;
  });
  return { promise, resolve, reject };
}

function searchConnectResult(
  overrides: Partial<UiSetSearchApiKeyResult> = {},
): UiSetSearchApiKeyResult {
  return {
    apiKeyEnv: "TAVILY_API_KEY",
    envPath: ".env",
    provider: "tavily",
    searchJsonPath: "search.json",
    ...overrides,
  };
}

function connectResult(
  overrides: Partial<UiConnectModelResult> = {},
): UiConnectModelResult {
  return {
    apiKeyEnv: "ZENMUX_API_KEY",
    baseUrl: "https://zenmux.example/v1",
    contextWindowSource: "default",
    contextWindowTokens: 128_000,
    envPath: ".env",
    interfaceProvider: "openai-compatible",
    model: "anthropic/claude-sonnet-4.6",
    modelJsonPath: "model.json",
    provider: "zenmux",
    saved: true,
    ...overrides,
  };
}

async function openConnectForm(app: {
  readonly lastFrame: () => string | undefined;
  readonly stdin: { readonly write: (chunk: string) => void };
}): Promise<void> {
  await flush();
  app.stdin.write("/connect");
  app.stdin.write("\r");
  await waitForFrame(
    app,
    (nextFrame) =>
      nextFrame.includes("Connect") && nextFrame.includes("Provider"),
  );
  await settleConnectInput();
}

async function openConnectSearchForm(app: {
  readonly lastFrame: () => string | undefined;
  readonly stdin: { readonly write: (chunk: string) => void };
}): Promise<void> {
  await flush();
  app.stdin.write("/connect-search");
  app.stdin.write("\r");
  await waitForFrame(
    app,
    (nextFrame) =>
      nextFrame.includes("Connect Search") && nextFrame.includes("API key env"),
  );
  await settleConnectInput();
}

async function submitConnectField(
  app: {
    readonly lastFrame: () => string | undefined;
    readonly stdin: { readonly write: (chunk: string) => void };
  },
  value: string,
): Promise<void> {
  app.stdin.write("\r");
  await settleConnectInput();
  // Paste fixture values together to avoid a render/timer cycle per character
  // on slow CI runners. Per-keystroke masking has its own contract test.
  app.stdin.write(value);
  await waitForFrame(
    app,
    (nextFrame) => connectInputEchoed(nextFrame, value),
    2_000,
  );
  app.stdin.write("\r");
  await settleConnectInput();
}

async function sendConnectKey(
  app: { readonly stdin: { readonly write: (chunk: string) => void } },
  value: string,
): Promise<void> {
  app.stdin.write(value);
  await settleConnectInput();
}

// Closing the panel commits a frame before Prompt's passive input effect runs.
// Flush React work before issuing synchronous fake-stdin events to the new owner.
async function saveEffortAndFlushEffects(app: {
  readonly stdin: { readonly write: (chunk: string) => void };
}): Promise<void> {
  const environment = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previous = environment.IS_REACT_ACT_ENVIRONMENT;
  environment.IS_REACT_ACT_ENVIRONMENT = true;
  try {
    await act(async () => {
      app.stdin.write("\r");
      await flush();
    });
  } finally {
    environment.IS_REACT_ACT_ENVIRONMENT = previous;
  }
}

/** Opens `/models` and answers it with `count` complete entries; m1 is the chat's and the default. */
async function openModels(
  app: ReturnType<typeof render>,
  client: ReturnType<typeof createFakeClient>,
  count: number,
): Promise<void> {
  app.stdin.write("/models");
  app.stdin.write("\r");
  await flush();
  const invocation = firstExecutedCommand(client);
  client.emit({
    clientInvocationId: invocation.clientInvocationId,
    commandRunId: "command_models",
    output: {
      data: {
        models: Array.from({ length: count }, (_, index) => ({
          id: `m${String(index + 1)}`,
          label: `Model ${String(index + 1)}`,
          model: `model-${String(index + 1)}`,
          provider: "p",
          active: index === 0,
          default: index === 0,
        })),
      },
      kind: "data",
      subject: "models.current",
    },
    timestamp: 1,
    type: "command.result.delivered",
  });
  await waitForFrame(app, (frame) => frame.includes("> Model 1 ✓"));
  await settleConnectInput();
}

async function settleConnectInput(): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, 50);
  });
}

function connectInputEchoed(frame: string, value: string): boolean {
  return frame.includes(value) || frame.includes("*".repeat(value.length));
}

function firstExecutedCommand(
  client: Pick<ReturnType<typeof createFakeClient>, "executeCommand">,
): UiCommandInvocation {
  const invocation = client.executeCommand.mock.calls[0]?.[0] as unknown;
  if (!isUiCommandInvocation(invocation)) {
    throw new Error("Expected executeCommand to be called");
  }
  return invocation;
}

async function waitForCommandCount(
  client: Pick<ReturnType<typeof createFakeClient>, "executeCommand">,
  count: number,
): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < 1_000) {
    await flush();
    if (client.executeCommand.mock.calls.length >= count) {
      return;
    }
  }
  throw new Error(
    `Timed out waiting for ${String(count)} executeCommand calls`,
  );
}

async function waitForConnectModelCount(
  client: Pick<ReturnType<typeof createFakeClient>, "connectModel">,
  count: number,
): Promise<void> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < 5_000) {
    await flush();
    if (client.connectModel.mock.calls.length >= count) {
      return;
    }
  }
  throw new Error(`Timed out waiting for ${String(count)} connectModel calls`);
}

function isUiCommandInvocation(value: unknown): value is UiCommandInvocation {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  return (
    typeof record.clientInvocationId === "string" &&
    typeof record.commandId === "string" &&
    Array.isArray(record.path)
  );
}

// Ink buffers a bare Escape for 20 ms to distinguish it from chunked CSI/Alt
// input. A zero-delay render flush does not mean the key has been delivered.
async function flushEscapeInput(): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, 35);
  });
}

async function flush(): Promise<void> {
  await new Promise((resolve) => {
    setTimeout(resolve, 0);
  });
}

function countOccurrences(value: string, search: string): number {
  return value.split(search).length - 1;
}

async function waitForFrame(
  app: { readonly lastFrame: () => string | undefined },
  predicate: (frame: string) => boolean,
  timeoutMs = 1_000,
): Promise<string> {
  const startedAt = Date.now();
  let frame = "";
  while (Date.now() - startedAt < timeoutMs) {
    await flush();
    frame = app.lastFrame() ?? "";
    if (predicate(frame)) {
      return frame;
    }
  }
  throw new Error(`Timed out waiting for frame. Last frame:\n${frame}`);
}

it.each(["steered", "not-steered"])(
  "retries a selected queued row with a stable request after an uncertain response (%s)",
  async (outcome) => {
    const prompt = {
      clientRequestId: "queued-request",
      createdAt: "2026-05-14T00:00:04Z",
      promptId: "queued-steer",
      scopeKey: "/repo",
      sessionId: "session_1",
      status: "queued" as const,
      text: "steer this row",
      updatedAt: "2026-05-14T00:00:04Z",
      userMessageId: "queued-message",
    };
    const client = createFakeClient({
      ...snapshot(),
      prompts: [prompt],
      runs: [
        {
          id: "run_1",
          sessionId: "session_1",
          startedAt: "2026-05-14T00:00:03Z",
          status: { kind: "running", runId: "run_1" },
          updatedAt: "2026-05-14T00:00:03Z",
        },
      ],
      status: { kind: "running", runId: "run_1" },
    });
    client.listSubagentExecutions = () =>
      Promise.resolve({
        executions: [],
        hasMore: false,
        waiting: false,
        approvalBlocked: false,
        activeCount: 0,
        completedCount: 0,
      });
    client.getSubagentExecutionView = () =>
      Promise.reject(new Error("No selection"));
    client.steerQueuedPrompt
      .mockRejectedValueOnce(new Error("response lost"))
      .mockResolvedValueOnce(
        outcome === "steered"
          ? {
              status: "steered",
              receipt: { acceptedTargetRunId: "run_1" },
            }
          : { status: "not-steered", reason: "target-sealed" },
      );
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await waitForFrame(app, (frame) => frame.includes("Steer"));
    await flush();
    app.stdin.write("\u0013");
    await waitForFrame(app, (frame) => frame.includes("response lost"));
    app.stdin.write("\u0007");
    await waitForFrame(app, (frame) => frame.includes("Read only"));
    await flush();
    app.stdin.write("\u001b");
    await waitForFrame(app, (frame) => frame.includes("Ctrl+G subagents"));
    app.stdin.write("\u0013");
    await vi.waitFor(() => {
      expect(client.steerQueuedPrompt).toHaveBeenCalledTimes(2);
    });
    await waitForFrame(app, (frame) => !frame.includes("response lost"));
    expect(app.lastFrame()).not.toContain("Steer accepted");
    if (outcome === "not-steered") {
      await waitForFrame(app, (frame) => frame.includes("Kept in queue"));
      expect(app.lastFrame()).toContain("Queued 1");
      expect(app.lastFrame()).toContain("steer this row");
      const nextAttempt = createDeferred<{
        status: "not-steered";
        reason: "target-sealed";
      }>();
      client.steerQueuedPrompt.mockReturnValueOnce(nextAttempt.promise);
      app.stdin.write("\u0013");
      await vi.waitFor(() => {
        expect(client.steerQueuedPrompt).toHaveBeenCalledTimes(3);
      });
      await waitForFrame(app, (frame) => !frame.includes("Kept in queue"));
      expect(app.lastFrame()).toContain("Queued 1");
      nextAttempt.resolve({ status: "not-steered", reason: "target-sealed" });
      await waitForFrame(app, (frame) => frame.includes("Kept in queue"));
      expect(client.steerQueuedPrompt.mock.calls[2][0]).toEqual(
        client.steerQueuedPrompt.mock.calls[0][0],
      );
    }
    expect(client.steerQueuedPrompt.mock.calls[0][0]).toMatchObject({
      promptId: "queued-steer",
      expectedRunId: "run_1",
    });
    expect(client.steerQueuedPrompt.mock.calls[1][0]).toEqual(
      client.steerQueuedPrompt.mock.calls[0][0],
    );
    expect(client.submitPromptAccepted).not.toHaveBeenCalled();
    expect(client.abortRun).not.toHaveBeenCalled();
  },
);

it.each(["before", "after"])(
  "preserves recovery when the Steer target ends %s acknowledgement",
  async (timing) => {
    const prompt = {
      clientRequestId: "queued-request",
      createdAt: "2026-05-14T00:00:04Z",
      promptId: "queued-steer",
      scopeKey: "/repo",
      sessionId: "session_1",
      status: "queued" as const,
      text: "steer this row",
      updatedAt: "2026-05-14T00:00:04Z",
      userMessageId: "queued-message",
    };
    const client = createFakeClient({
      ...snapshot(),
      prompts: [prompt],
      runs: [
        {
          id: "run_1",
          sessionId: "session_1",
          startedAt: "2026-05-14T00:00:03Z",
          status: { kind: "running", runId: "run_1" },
          updatedAt: "2026-05-14T00:00:03Z",
        },
      ],
      status: { kind: "running", runId: "run_1" },
    });
    client.listSubagentExecutions = (): Promise<
      import("ohbaby-sdk").UiSubagentExecutionList
    > =>
      Promise.resolve({
        executions: [],
        hasMore: false,
        waiting: false,
        approvalBlocked: false,
        activeCount: 0,
        completedCount: 0,
      });
    client.getSubagentExecutionView = (): Promise<
      import("ohbaby-sdk").UiSubagentExecutionView
    > => Promise.reject(new Error("No selection"));
    let accept!: (result: {
      status: "steered";
      receipt: { acceptedTargetRunId: string };
    }) => void;
    client.steerQueuedPrompt.mockImplementation(
      () =>
        new Promise((resolve) => {
          accept = resolve;
        }),
    );
    client.resendSteerInput.mockResolvedValue(promptReceipt("resent"));
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await waitForFrame(app, (frame) => frame.includes("Steer"));
    await flush();
    app.stdin.write("\u0013");
    await vi.waitFor(() => {
      expect(client.steerQueuedPrompt).toHaveBeenCalledTimes(1);
    });
    if (timing === "after") {
      accept({ status: "steered", receipt: { acceptedTargetRunId: "run_1" } });
      await flush();
    }
    client.emit({
      type: "run.updated",
      run: {
        id: "run_1",
        sessionId: "session_1",
        startedAt: "2026-05-14T00:00:03Z",
        updatedAt: "2026-05-14T00:00:05Z",
        endedAt: "2026-05-14T00:00:05Z",
        status: { kind: "idle" },
        terminalReason: "user-stop",
        inputsCloseReason: "user-stop",
      },
    });
    client.emit({
      type: "session.updated",
      session: {
        ...snapshot().sessions[0],
        unconsumedSteers: [
          {
            inputId: "input",
            promptId: "queued-steer",
            messageId: "queued-message",
            text: "steer this row",
            state: "unconsumed",
          },
        ],
      },
    });
    await waitForFrame(app, (frame) => frame.includes("Ctrl+R Resend"));
    if (timing === "before")
      accept({ status: "steered", receipt: { acceptedTargetRunId: "run_1" } });
    await flush();
    expect(app.lastFrame()).not.toContain("Steer accepted");
    expect(app.lastFrame()).toContain("steer this row");
    expect(client.steerQueuedPrompt).toHaveBeenCalledWith(
      expect.objectContaining({
        promptId: "queued-steer",
        expectedRunId: "run_1",
      }),
    );
    client.emit({
      type: "run.updated",
      run: {
        id: "run_2",
        sessionId: "session_1",
        startedAt: "2026-05-14T00:00:06Z",
        updatedAt: "2026-05-14T00:00:06Z",
        status: { kind: "running", runId: "run_2" },
      },
    });
    await flush();
    app.stdin.write("next prompt");
    await flush();
    expect(app.lastFrame()).not.toContain("Steer accepted");
    expect(app.lastFrame()).toContain("next prompt");
    app.stdin.write("\u0012");
    await vi.waitFor(() => {
      expect(client.resendSteerInput).toHaveBeenCalledWith(
        expect.objectContaining({ inputId: "input" }),
      );
    });
    expect(app.lastFrame()).toContain("next prompt");
    expect(client.submitPromptAccepted).not.toHaveBeenCalled();
  },
);

it("reports replies as seen only while the conversation is on screen", async () => {
  const reply = (id: string, endedAt: string): UiRun => ({
    id,
    sessionId: "session_1",
    outcome: "succeeded",
    status: { kind: "idle" },
    startedAt: "2026-05-14T00:00:00.000Z",
    endedAt,
    updatedAt: endedAt,
  });
  const first = "2026-05-14T00:00:01.000Z";
  const second = "2026-05-14T00:00:09.000Z";
  const client = createFakeClient({
    ...snapshot(),
    runs: [reply("run_1", first)],
  });
  const markSessionSeen = vi.fn(() => Promise.resolve());
  Object.assign(client, {
    markSessionSeen,
    listSubagentExecutions: () =>
      Promise.resolve({
        executions: [],
        hasMore: false,
        waiting: false,
        approvalBlocked: false,
        activeCount: 0,
        completedCount: 0,
      }),
  });
  const app = render(
    <OhbabyTerminalApp
      client={client}
      subscribeEvents={client.subscribeEvents}
    />,
  );
  await waitForFrame(app, (frame) => frame.includes("Ctrl+G subagents"));
  expect(markSessionSeen.mock.calls).toEqual([
    [{ sessionId: "session_1", endedAt: first }],
  ]);

  app.stdin.write("\u0007");
  await waitForFrame(app, (frame) => !frame.includes("Ctrl+G subagents"));
  client.emit({ type: "run.updated", run: reply("run_2", second) });
  await flush();
  expect(markSessionSeen).toHaveBeenCalledTimes(1);

  app.stdin.write("\u0007");
  await waitForFrame(app, (frame) => frame.includes("Ctrl+G subagents"));
  await flush();
  expect(markSessionSeen).toHaveBeenCalledTimes(2);
  expect(markSessionSeen).toHaveBeenLastCalledWith({
    sessionId: "session_1",
    endedAt: second,
  });
});

it("opens execution reads without rebinding root or exposing child stop and approval controls", async () => {
  const client = createFakeClient({
    ...snapshot(),
    status: { kind: "running", runId: "run_1" },
  });
  client.listSubagentExecutions = () =>
    Promise.resolve({
      executions: [
        {
          executionId: "execution",
          subagentId: "worker",
          rootSessionId: "session_1",
          rootRunId: "run_1",
          status: "running",
          createdAt: 1,
          updatedAt: 2,
          resultStored: false,
          delivery: "none",
        },
      ],
      hasMore: false,
      waiting: true,
      approvalBlocked: false,
      activeCount: 1,
      completedCount: 0,
    });
  client.getSubagentExecutionView = () =>
    Promise.resolve({
      execution: {
        executionId: "execution",
        subagentId: "worker",
        rootSessionId: "session_1",
        rootRunId: "run_1",
        status: "running",
        createdAt: 1,
        updatedAt: 2,
        resultStored: false,
        delivery: "none",
      },
      messages: [],
      history: { hasMore: false },
      reasoningMissing: false,
      readOnly: true,
    });
  const app = render(
    <OhbabyTerminalApp
      client={client}
      subscribeEvents={client.subscribeEvents}
    />,
  );
  await waitForFrame(app, (frame) => frame.includes("Ctrl+G subagents"));
  app.stdin.write("\u0007");
  await waitForFrame(app, (frame) => frame.includes("Read only"));
  await flush();
  app.stdin.write("\r");
  await flush();
  app.stdin.write("\u0003");
  await flush();
  expect(client.abortRun).not.toHaveBeenCalled();
  expect(client.respondPermission).not.toHaveBeenCalled();
  expect(client.submitPromptAccepted).not.toHaveBeenCalled();
});

it.each([
  {
    name: "newer successful run",
    control: "current",
    failureAt: "2026-01-01",
    showOldError: false,
  },
  {
    name: "unknown control",
    control: "unknown",
    failureAt: "2026-01-01",
    showOldError: true,
  },
  {
    name: "other session control",
    control: "other",
    failureAt: "2026-01-01",
    showOldError: true,
  },
  {
    name: "newer admission failure",
    control: "current",
    failureAt: "2026-01-03",
    showOldError: true,
  },
])(
  "keeps terminal prompt error scoped to $name",
  async ({ control, failureAt, showOldError }) => {
    const baseClient = createFakeClient({
      ...snapshot(),
      prompts: [
        {
          promptId: "old-prompt",
          clientRequestId: "old-request",
          userMessageId: "old-message",
          sessionId: "session_1",
          scopeKey: "/repo",
          text: "old input",
          status: "interrupted",
          runId: "old-run",
          error: {
            code: "INTERRUPTED",
            message: "old interrupted prompt",
            source: "runtime",
            retryable: false,
          },
          createdAt: failureAt,
          updatedAt: failureAt,
        },
      ],
      runs: [
        {
          id: "new-success",
          sessionId: "session_1",
          status: { kind: "idle" },
          startedAt: "2026-01-02",
          updatedAt: "2026-01-02",
        },
      ],
    });
    const client = {
      ...baseClient,
      getSessionControl:
        control === "unknown"
          ? vi.fn(
              () =>
                new Promise<import("ohbaby-sdk").UiSessionControl>(
                  () => undefined,
                ),
            )
          : control === "other"
            ? vi.fn(() =>
                Promise.resolve({
                  runtimeEpoch: "epoch",
                  sessionId: "session_other",
                  rootSessionId: "session_other",
                  runId: null,
                  driver: "user" as const,
                }),
              )
            : baseClient.getSessionControl,
    };
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await flush();
    expect(app.lastFrame()?.includes("old interrupted prompt")).toBe(
      showOldError,
    );
    if (showOldError) return;
    if (!client.getSessionView) throw new Error("Missing session-view fixture");
    const view = await client.getSessionView({ sessionId: "session_1" });
    client.emit({
      type: "session.changed",
      version: {
        ...view.version,
        sessionRevision: view.version.sessionRevision + 1,
      },
      executionRecovery: {
        status: "blocked",
        message: "independent recovery error",
      },
    });
    await waitForFrame(app, (frame) =>
      frame.includes("independent recovery error"),
    );
  },
);

it("does not revive a recovered run error when a remote session view has a newer success", async () => {
  const client = createFakeClient({
    ...snapshot(),
    status: { kind: "idle" },
    runs: [
      {
        id: "new-success",
        sessionId: "session_1",
        status: { kind: "idle" },
        startedAt: "2026-09-28T12:08:00.961Z",
        updatedAt: "2026-09-28T12:08:00.982Z",
      },
      {
        id: "old-recovered",
        sessionId: "session_1",
        status: {
          kind: "error",
          message: "process interrupted before owner exited",
          recoverable: true,
        },
        startedAt: "2026-09-28T12:03:52.271Z",
        updatedAt: "2026-09-28T12:04:10.417Z",
      },
    ],
  });
  const app = render(
    <OhbabyTerminalApp
      client={client}
      subscribeEvents={client.subscribeEvents}
    />,
  );
  await waitForFrame(app, (frame) => !frame.includes("Syncing session"));
  await flush();
  expect(app.lastFrame()).not.toContain(
    "error: process interrupted before owner exited",
  );
  if (!client.getSessionView) throw new Error("Missing session-view fixture");
  const view = await client.getSessionView({ sessionId: "session_1" });
  client.emit({
    type: "session.changed",
    version: {
      ...view.version,
      sessionRevision: view.version.sessionRevision + 1,
    },
    executionRecovery: {
      status: "blocked",
      message: "independent recovery error",
    },
  });
  await waitForFrame(app, (frame) =>
    frame.includes("independent recovery error"),
  );
});

it("keeps queue order stable when a middle lease update arrives last", async () => {
  const prompts = ["B", "C", "E"].map((text, index) => ({
    clientRequestId: text,
    promptId: text,
    userMessageId: `m-${text}`,
    scopeKey: "/repo",
    sessionId: "session_1",
    status: "queued" as const,
    text: `queue-${text}`,
    createdAt: "2026-01-01T00:00:00Z",
    acceptedAt: "2026-01-01T00:00:00Z",
    admissionOrder: index + 1,
    updatedAt: "2026-01-01T00:00:00Z",
  }));
  const client = createFakeClient({ ...snapshot(), prompts });
  if (!client.getSessionView) throw new Error("Missing session-view fixture");
  const sourceView = await client.getSessionView({ sessionId: "session_1" });
  const app = render(
    <OhbabyTerminalApp
      client={client}
      subscribeEvents={client.subscribeEvents}
    />,
  );
  await flush();
  client.emit({
    type: "session.changed",
    version: {
      ...sourceView.version,
      sessionRevision: sourceView.version.sessionRevision + 1,
    },
    prompts: [
      prompts[0],
      prompts[2],
      {
        ...prompts[1],
        editLeaseOwnerId: "other-client",
        updatedAt: "2026-01-01T00:01:00Z",
      },
    ],
  });
  await flush();
  const frame = app.lastFrame() ?? "";
  expect(frame.indexOf("queue-B")).toBeLessThan(frame.indexOf("queue-C"));
  expect(frame.indexOf("queue-C")).toBeLessThan(frame.indexOf("queue-E"));
  app.stdin.write("\u001b[1;3A");
  await flush();
  app.stdin.write("\u001b[A");
  await flush();
  expect(app.lastFrame()).toContain("› queue-C");
  expect(client.submitPromptAccepted).not.toHaveBeenCalled();
});

it("keeps an open child browser when approval arrives, then Ctrl+G reveals approval", async () => {
  const client = createFakeClient(snapshot());
  client.listSubagentExecutions = () =>
    Promise.resolve({
      executions: [],
      hasMore: false,
      waiting: false,
      approvalBlocked: false,
      activeCount: 0,
      completedCount: 0,
    });
  client.getSubagentExecutionView = () =>
    Promise.reject(new Error("No selection"));
  const app = render(
    <OhbabyTerminalApp
      client={client}
      subscribeEvents={client.subscribeEvents}
    />,
  );
  await flush();
  app.stdin.write("kept browser draft");
  app.stdin.write("\u0007");
  await waitForFrame(app, (frame) => frame.includes("Read only"));
  client.emit({
    type: "permission.requested",
    permissionEpoch: "epoch",
    rootSessionId: "session_1",
    permissionRevision: 1,
    request: {
      id: "browser-approval",
      sessionId: "session_1",
      rootSessionId: "session_1",
      runId: "r",
      callId: "c",
      messageId: "m",
      createdAt: 1,
      title: "Approval after browser",
      description: "Review operation",
      choices: [{ id: "deny", intent: "deny", label: "Reject" }],
    },
  });
  await flush();
  expect(app.lastFrame()).toContain("Read only");
  expect(app.lastFrame()).toContain(
    "Approval pending · Ctrl+G close browser to review",
  );
  expect(app.lastFrame()).not.toContain("Review operation");
  app.stdin.write("\u0007");
  await waitForFrame(app, (frame) => frame.includes("Review operation"));
  expect(app.lastFrame()).not.toContain("Read only");
  app.stdin.write("\u0007");
  await flush();
  expect(app.lastFrame()).toContain("Review operation");
  expect(app.lastFrame()).not.toContain("Read only");
  app.unmount();
});

it("preserves the root draft and leased queue edit while visiting a read-only child browser", async () => {
  const prompt = {
    clientRequestId: "q",
    createdAt: "2026-05-14T00:00:04Z",
    promptId: "p",
    scopeKey: "/repo",
    sessionId: "session_1",
    status: "queued" as const,
    text: "queued original",
    updatedAt: "2026-05-14T00:00:04Z",
    userMessageId: "m",
  };
  const client = createFakeClient({ ...snapshot(), prompts: [prompt] });
  client.listSubagentExecutions = () =>
    Promise.resolve({
      executions: [],
      hasMore: false,
      waiting: false,
      approvalBlocked: false,
      activeCount: 0,
      completedCount: 0,
    });
  client.getSubagentExecutionView = () =>
    Promise.reject(new Error("No selection"));
  const app = render(
    <OhbabyTerminalApp
      client={client}
      subscribeEvents={client.subscribeEvents}
    />,
  );
  await waitForFrame(app, (frame) => frame.includes("queued original"));
  app.stdin.write("kept draft");
  await flush();
  app.stdin.write("\u0007");
  await waitForFrame(app, (frame) => frame.includes("Read only"));
  await flush();
  app.stdin.write("forbidden child typing");
  await flush();
  app.stdin.write("\u001b");
  await waitForFrame(app, (frame) => frame.includes("Ctrl+G subagents"));
  expect(app.lastFrame()).toContain("kept draft");
  expect(app.lastFrame()).not.toContain("forbidden child typing");
  app.stdin.write("\u001B[1;3A");
  await waitForFrame(app, (frame) => frame.includes("Enter edit"));
  app.stdin.write("\r");
  await waitForFrame(app, (frame) => frame.includes("editing"));
  app.stdin.write(" edited");
  await flush();
  app.stdin.write("\u0007");
  await waitForFrame(app, (frame) => frame.includes("Read only"));
  await flush();
  app.stdin.write("\u001b");
  await waitForFrame(app, (frame) => frame.includes("Ctrl+G subagents"));
  expect(app.lastFrame()).toContain("queued original edited");
  expect(app.lastFrame()).toContain("Enter save");
  expect(client.acquirePromptEditLease).toHaveBeenCalledTimes(1);
  expect(client.submitPromptAccepted).not.toHaveBeenCalled();
});

it.each(["queued", "succeeded", "lost twice", "another operation"] as const)(
  "replays only the attempted retained send after %s acknowledgement loss",
  async (scenario) => {
    const store = new InMemoryPromptSubmissionStore({
      ownerId: "owner",
      ownerPid: process.pid,
    });
    await store.accept({
      promptId: "p",
      clientRequestId: "r",
      userMessageId: "m",
      scopeKey: "/repo",
      sessionId: "session_1",
      text: "retained body",
      maxQueuedPrompts: 10,
    });
    await store.retainOwnedQueued();
    const lease = await store.acquireEditLease("p", "tui", 60000);
    const prompt = {
      promptId: "p",
      clientRequestId: "r",
      userMessageId: "m",
      scopeKey: "/repo",
      sessionId: "session_1",
      text: "retained body",
      status: "retained" as const,
      createdAt: "2026-01-01",
      updatedAt: "2026-01-01",
    };
    const client = createFakeClient({ ...snapshot(), prompts: [prompt] });
    client.acquirePromptEditLease.mockResolvedValue({
      ...lease,
      prompt,
      expiresAt: new Date(lease.expiresAt).toISOString(),
    });
    let insertions = 0;
    let executions = 0;
    client.resubmitRetainedPrompt.mockImplementation(
      async (input: import("ohbaby-sdk").UiResubmitRetainedPromptInput) => {
        const request = {
          ...input,
          scopeKey: "/repo",
          ownerClientId: "tui",
          maxQueuedPrompts: 10,
        };
        const result = await store.resubmitRetained(
          scenario === "another operation" &&
            client.resubmitRetainedPrompt.mock.calls.length === 1
            ? { ...request, operationId: "other-operation" }
            : request,
        );
        if (result.inserted) insertions++;
        if (scenario === "succeeded" && result.inserted) {
          await store.claim("p");
          await store.markRunning("p", "run-p");
          await store.finish("p", {
            status: "succeeded",
            expectedRunId: "run-p",
          });
          executions++;
        }
        const current = await store.get("p");
        if (!current) throw new Error("Missing accepted prompt");
        client.emit({
          type: "prompt.updated",
          prompt: { ...prompt, text: current.text, status: current.status },
        });
        if (
          client.resubmitRetainedPrompt.mock.calls.length <=
          (scenario === "lost twice" ? 2 : 1)
        )
          throw new Error("response lost after commit");
        return result.receipt;
      },
    );
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await waitForFrame(app, (frame) => frame.includes("retained body"));
    app.stdin.write("original draft");
    await flush();
    app.stdin.write("\u001b[1;3A");
    await flush();
    app.stdin.write("\r");
    await waitForFrame(app, (frame) => frame.includes("Enter send"));
    app.stdin.write(" edited");
    await flush();
    app.stdin.write("\r");
    await waitForFrame(app, (frame) => frame.includes("Send outcome unknown"));
    expect(client.resubmitRetainedPrompt).toHaveBeenCalledTimes(1);
    app.stdin.write(" changed after send");
    await flush();
    expect(app.lastFrame()).not.toContain("changed after send");
    app.stdin.write("\r");
    await flush();
    expect(client.resubmitRetainedPrompt.mock.calls[1]).toEqual(
      client.resubmitRetainedPrompt.mock.calls[0],
    );
    if (scenario === "lost twice") {
      expect(client.resubmitRetainedPrompt).toHaveBeenCalledTimes(2);
      expect(app.lastFrame()).toContain("retained body edited");
      app.stdin.write("\r");
      await flush();
      expect(client.resubmitRetainedPrompt.mock.calls[2]).toEqual(
        client.resubmitRetainedPrompt.mock.calls[0],
      );
    }
    expect(insertions).toBe(1);
    expect(executions).toBe(scenario === "succeeded" ? 1 : 0);
    expect((await store.get("p"))?.userMessageId).toBe("m");
    if (scenario === "another operation") {
      expect(app.lastFrame()).toContain("retained body edited");
      app.stdin.write("\u001b");
      await flushEscapeInput();
    }
    expect(app.lastFrame()).toContain("> original draft");
    expect(client.submitPromptAccepted).not.toHaveBeenCalled();
    expect(client.abortRun).not.toHaveBeenCalled();
  },
);

it("selects the middle retained item, retries the same Send, and preserves the input draft", async () => {
  const prompts = ["one", "two", "three"].map((id, index) => ({
    admissionOrder: index + 1,
    promptId: id,
    clientRequestId: `r-${id}`,
    userMessageId: `m-${id}`,
    sessionId: "session_1",
    scopeKey: "/repo",
    text: `retained ${id}`,
    status: "retained" as const,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  }));
  const client = createFakeClient({ ...snapshot(), prompts });
  client.resubmitRetainedPrompt
    .mockRejectedValueOnce(new Error("response lost"))
    .mockResolvedValue({ promptId: "two" });
  const app = render(
    <OhbabyTerminalApp
      client={client}
      subscribeEvents={client.subscribeEvents}
    />,
  );
  await waitForFrame(app, (frame) => frame.includes("retained three"));
  app.stdin.write("original draft");
  await flush();
  app.stdin.write("\u001B[1;3A");
  await waitForFrame(app, (frame) => frame.includes("Enter edit"));
  expect(client.acquirePromptEditLease).not.toHaveBeenCalled();
  app.stdin.write("\u001B[A");
  await flush();
  app.stdin.write("\r");
  await waitForFrame(app, (frame) => frame.includes("Enter send"));
  expect(client.acquirePromptEditLease).toHaveBeenCalledWith({
    promptId: "two",
  });
  app.stdin.write(" edited");
  await flush();
  app.stdin.write("\r");
  await waitForFrame(app, (frame) => frame.includes("response lost"));
  expect(app.lastFrame()).toContain("retained two edited");
  app.stdin.write("\r");
  await waitForFrame(app, (frame) => frame.includes("> original draft"));
  expect(client.resubmitRetainedPrompt.mock.calls[0]).toEqual(
    client.resubmitRetainedPrompt.mock.calls[1],
  );
  expect(client.resubmitRetainedPrompt).toHaveBeenCalledWith({
    promptId: "two",
    editLeaseId: "lease_1",
    operationId: expect.any(String) as string,
    text: "retained two edited",
  });
  expect(client.editQueuedPrompt).not.toHaveBeenCalled();
  expect(client.submitPromptAccepted).not.toHaveBeenCalled();
  expect(client.abortRun).not.toHaveBeenCalled();
  if (!client.getSessionView) throw new Error("Missing session-view fixture");
  const view = await client.getSessionView({ sessionId: "session_1" });
  client.emit({
    type: "session.changed",
    version: {
      ...view.version,
      sessionRevision: view.version.sessionRevision + 1,
    },
    messages: [
      {
        ...view.session.messages[0],
        parts: [{ type: "text", text: "Finalized retained reply" }],
      },
    ],
  });
  await waitForFrame(app, (frame) =>
    frame.includes("Finalized retained reply"),
  );
  expect(app.lastFrame()).toContain("> original draft");
});

it("does not delete a neighboring row when the selected prompt was claimed elsewhere", async () => {
  const prompts = ["one", "two", "three"].map((id, index) => ({
    admissionOrder: index + 1,
    promptId: id,
    clientRequestId: `r-${id}`,
    userMessageId: `m-${id}`,
    sessionId: "session_1",
    scopeKey: "/repo",
    text: `queued ${id}`,
    status: "queued" as const,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  }));
  const client = createFakeClient({ ...snapshot(), prompts });
  const app = render(
    <OhbabyTerminalApp
      client={client}
      subscribeEvents={client.subscribeEvents}
    />,
  );
  await waitForFrame(app, (frame) => frame.includes("queued three"));
  app.stdin.write("original draft");
  await flush();
  app.stdin.write("\u001B[1;3A");
  await flush();
  app.stdin.write("\u001B[A");
  await flush();
  client.emit({
    type: "prompt.updated",
    prompt: { ...prompts[1], status: "starting" },
  });
  await waitForFrame(app, (frame) => frame.includes("Queued 2"));
  app.stdin.write("\u0004");
  await flush();
  expect(client.cancelQueuedPrompt).not.toHaveBeenCalled();
  expect(client.acquirePromptEditLease).not.toHaveBeenCalled();
  expect(client.submitPromptAccepted).not.toHaveBeenCalled();
  expect(app.lastFrame()).toContain("original draft");
});

it("keeps expired retained edit text associated and lets Esc restore the draft without Stop", async () => {
  const prompt = {
    promptId: "p",
    clientRequestId: "r",
    userMessageId: "m",
    sessionId: "session_1",
    scopeKey: "/repo",
    text: "retained body",
    status: "retained" as const,
    createdAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
  };
  const run = {
    id: "run_1",
    sessionId: "session_1",
    startedAt: "2026-01-01T00:00:00Z",
    updatedAt: "2026-01-01T00:00:00Z",
    status: { kind: "running" as const, runId: "run_1" },
  };
  const client = createFakeClient({
    ...snapshot(),
    prompts: [prompt],
    runs: [run],
    status: run.status,
  });
  client.acquirePromptEditLease.mockResolvedValue({
    editLeaseId: "expired",
    expiresAt: "2020-01-01T00:00:00Z",
    ownerClientId: "tui",
    prompt,
  });
  const app = render(
    <OhbabyTerminalApp
      client={client}
      subscribeEvents={client.subscribeEvents}
    />,
  );
  await waitForFrame(app, (frame) => frame.includes("retained body"));
  app.stdin.write("original draft");
  await flush();
  app.stdin.write("\u001B[1;3A");
  await flush();
  app.stdin.write("\r");
  await waitForFrame(app, (frame) => frame.includes("Edit unavailable"));
  app.stdin.write("\r");
  await flush();
  expect(client.resubmitRetainedPrompt).not.toHaveBeenCalled();
  expect(client.submitPromptAccepted).not.toHaveBeenCalled();
  app.stdin.write("\u001b");
  await flushEscapeInput();
  expect(app.lastFrame()).toContain("original draft");
  expect(client.abortRun).not.toHaveBeenCalled();
});

it("keeps the default in-process TUI header quiet during a healthy entry check", async () => {
  // eslint-disable-next-line no-restricted-syntax -- Contract verifies the real default backend entry gate through the TUI.
  const { createInProcessUiBackendClient } = await import("ohbaby-agent");
  const recoveryEntered = createDeferred<undefined>();
  const resumeRecovery = createDeferred<undefined>();
  let checking = false;
  const client = createInProcessUiBackendClient({
    initialSnapshot: snapshot(),
    recoverExecutionSession: async () => {
      if (!checking) return false;
      recoveryEntered.resolve(undefined);
      await resumeRecovery.promise;
      return false;
    },
  });
  try {
    await client.initializeSession("session_1");
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await flush();
    app.stdin.write("local draft");
    await flush();
    checking = true;
    const entry = client.initializeSession("session_1");
    // Project discovery can exceed waitFor's default timeout on Windows CI.
    await recoveryEntered.promise;
    await flush();
    expect(app.lastFrame()).toContain("local draft");
    expect(app.lastFrame()).not.toContain("Checking execution records");
    resumeRecovery.resolve(undefined);
    await entry;
    await flush();
    expect(app.lastFrame()).not.toContain("Checking execution records");
  } finally {
    resumeRecovery.resolve(undefined);
    await client.dispose();
  }
});

it("Ctrl+O toggles loaded tool output without history requests, preserves draft cursor and resets for a different session", async () => {
  const initial = snapshot();
  const toolMessage = {
    createdAt: "2026-10-04T00:00:00Z",
    id: "saved-tool",
    role: "assistant" as const,
    status: "completed" as const,
    parts: [
      {
        type: "tool-call" as const,
        call: {
          id: "read-1",
          name: "read",
          input: { file_path: "saved.txt" },
          status: "completed" as const,
        },
      },
      {
        type: "tool-result" as const,
        result: {
          callId: "read-1",
          output: "SAVED-READ-BODY",
          details: { kind: "read" as const, startLine: 1, shownLineCount: 1 },
        },
      },
    ],
  };
  const withTool = {
    ...initial,
    sessions: [{ ...initial.sessions[0], messages: [toolMessage] }],
  };
  const client = createFakeClient(withTool);
  const app = render(
    <OhbabyTerminalApp
      client={client}
      subscribeEvents={client.subscribeEvents}
    />,
  );
  await waitForFrame(app, (frame) => frame.includes("Read saved.txt"));
  expect(app.lastFrame()).not.toContain("SAVED-READ-BODY");
  app.stdin.write("draft");
  await flush();
  app.stdin.write("\u001b[D");
  await flush();
  const getSessionHistory = client.getSessionHistory;
  if (getSessionHistory === undefined) throw new Error("Missing history spy");
  const historyCalls = vi.mocked(getSessionHistory).mock.calls.length;
  app.stdin.write("\u000f");
  await waitForFrame(app, (frame) => frame.includes("SAVED-READ-BODY"));
  expect(vi.mocked(getSessionHistory).mock.calls).toHaveLength(historyCalls);
  expect(client.submitPromptAccepted).not.toHaveBeenCalled();
  app.stdin.write("X");
  await flush();
  expect(app.lastFrame()).toContain("drafXt");
  app.stdin.write("\u000f");
  await flush();
  expect(app.lastFrame()).not.toContain("SAVED-READ-BODY");
  app.stdin.write("\u000f");
  await flush();
  expect(app.lastFrame()).toContain("SAVED-READ-BODY");
  client.installSourceSnapshot({
    ...initial,
    activeSessionId: "session_2",
    sessions: [
      { ...initial.sessions[0], id: "session_2", messages: [toolMessage] },
    ],
  });
  await waitForFrame(
    app,
    (frame) =>
      frame.includes("Read saved.txt") && !frame.includes("SAVED-READ-BODY"),
  );
  app.unmount();
});

it("Ctrl+O is ignored in an exclusive command panel and is never deferred", async () => {
  const base = snapshot();
  const message = {
    ...base.sessions[0].messages[0],
    parts: [
      {
        type: "tool-call" as const,
        call: {
          id: "read-panel",
          name: "read",
          input: { file_path: "saved.txt" },
          status: "completed" as const,
        },
      },
      {
        type: "tool-result" as const,
        result: { callId: "read-panel", output: "EXCLUSIVE-SAVED-READ" },
      },
    ],
  };
  const initial = {
    ...base,
    sessions: [{ ...base.sessions[0], messages: [message] }],
  };
  const client = createFakeClient(initial, displayCommandCatalog);
  const app = render(
    <OhbabyTerminalApp
      client={client}
      subscribeEvents={client.subscribeEvents}
    />,
  );
  await waitForFrame(app, (frame) => frame.includes("Read saved.txt"));
  app.stdin.write("/status");
  app.stdin.write("\r");
  await waitForFrame(app, (frame) => frame.includes("Loading..."));
  app.stdin.write("\u000f");
  await flush();
  app.stdin.write("\u001b");
  await waitForFrame(app, (frame) => !frame.includes("Loading..."));
  expect(app.lastFrame()).not.toContain("EXCLUSIVE-SAVED-READ");
  app.stdin.write("\u000f");
  await waitForFrame(app, (frame) => frame.includes("EXCLUSIVE-SAVED-READ"));
  app.unmount();
});

it("Ctrl+O before any session keeps the mode when the first session binds automatically", async () => {
  const base = snapshot();
  const client = createFakeClient({
    ...base,
    activeSessionId: null,
    sessions: [],
  });
  const app = render(
    <OhbabyTerminalApp
      client={client}
      subscribeEvents={client.subscribeEvents}
    />,
  );
  await flush();
  app.stdin.write("\u000f");
  await flush();
  const toolMessage = {
    createdAt: "2026-10-04T00:00:00Z",
    id: "late-tool",
    role: "assistant" as const,
    parts: [
      {
        type: "tool-call" as const,
        call: {
          id: "late-read",
          name: "read",
          input: { path: "late.txt" },
          status: "completed" as const,
        },
      },
      {
        type: "tool-result" as const,
        result: { callId: "late-read", output: "AUTOMATIC-BIND-BODY" },
      },
    ],
  };
  client.installSourceSnapshot({
    ...base,
    sessions: [{ ...base.sessions[0], messages: [toolMessage] }],
  });
  await waitForFrame(app, (frame) => frame.includes("AUTOMATIC-BIND-BODY"));
  app.stdin.write("\u000f");
  await flush();
  expect(app.lastFrame()).not.toContain("AUTOMATIC-BIND-BODY");
  app.unmount();
});

it("recovers an older steer from the session list with stable retry and a fresh explicit resend", async () => {
  const initial = snapshot();
  const client = createFakeClient({
    ...initial,
    sessions: initial.sessions.map((session) => ({
      ...session,
      unconsumedSteers: [
        {
          inputId: "input-old",
          promptId: "prompt-old",
          messageId: "outside-page",
          text: "Original recovery requirement",
          state: "unconfirmed" as const,
        },
      ],
    })),
  });
  client.resendSteerInput
    .mockRejectedValueOnce(new Error("response lost"))
    .mockResolvedValue(promptReceipt("resent"));
  const app = render(
    <OhbabyTerminalApp
      client={client}
      subscribeEvents={client.subscribeEvents}
    />,
  );
  await waitForFrame(app, (frame) =>
    frame.includes("Original recovery requirement"),
  );
  expect(app.lastFrame()).toMatch(/unconfirmed/i);
  expect(app.lastFrame()).toContain("Ctrl+R Resend");
  expect(app.lastFrame()).not.toContain("Ctrl+N/P");
  await flush();
  app.stdin.write("\u0012");
  await waitForFrame(app, (frame) => frame.includes("response lost"));
  app.stdin.write("\u0012");
  await vi.waitFor(() => {
    expect(client.resendSteerInput).toHaveBeenCalledTimes(2);
  });
  await waitForFrame(app, (frame) => !frame.includes("response lost"));
  expect(app.lastFrame()).not.toContain("Resend accepted");
  expect(client.resendSteerInput.mock.calls[1]?.[0]).toEqual(
    client.resendSteerInput.mock.calls[0]?.[0],
  );
  app.stdin.write("\u0012");
  await vi.waitFor(() => {
    expect(client.resendSteerInput).toHaveBeenCalledTimes(3);
  });
  expect(client.resendSteerInput.mock.calls[2]?.[0].operationId).not.toBe(
    client.resendSteerInput.mock.calls[0]?.[0].operationId,
  );
  expect(client.submitPromptAccepted).not.toHaveBeenCalled();
});

it.each(["before", "after"])(
  "keeps a resend admission error visible when recovery clears %s the receipt",
  async (timing) => {
    const initial = snapshot();
    const client = createFakeClient({
      ...initial,
      sessions: initial.sessions.map((session) => ({
        ...session,
        unconsumedSteers: [
          {
            inputId: "input-old",
            promptId: "prompt-old",
            messageId: "outside-page",
            text: "Original recovery requirement",
            state: "unconfirmed" as const,
          },
        ],
      })),
    });
    const acknowledgement = createDeferred<UiPromptReceipt>();
    client.resendSteerInput.mockReturnValue(acknowledgement.promise);
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await waitForFrame(app, (frame) =>
      frame.includes("Original recovery requirement"),
    );
    await flush();
    app.stdin.write("Unrelated draft");
    app.stdin.write("\u0012");
    await flush();
    const clearRecovery = (): void => {
      client.emit({
        type: "session.updated",
        session: { ...initial.sessions[0], unconsumedSteers: [] },
      });
    };
    if (timing === "before") {
      clearRecovery();
      await flush();
    }
    acknowledgement.resolve({
      ...promptReceipt("resent"),
      steer: {
        status: "error",
        error: {
          code: "STEER_FAILED",
          source: "scheduler",
          message: "Input store unavailable",
          retryable: true,
        },
      },
    });
    await waitForFrame(app, (frame) =>
      frame.includes("Input store unavailable"),
    );
    if (timing === "after") {
      clearRecovery();
      await flush();
    }
    expect(app.lastFrame()).toContain("Accepted in queue");
    expect(app.lastFrame()).toContain("Input store unavailable");
    expect(app.lastFrame()).not.toContain("Original recovery requirement");
    expect(app.lastFrame()).toContain("Unrelated draft");
    expect(client.resendSteerInput).toHaveBeenCalledTimes(1);
    expect(client.submitPromptAccepted).not.toHaveBeenCalled();
  },
);

it("shows an automatic steer failure after durable admission without restoring the submitted draft", async () => {
  const client = createFakeClient(snapshot());
  client.submitPromptAccepted.mockResolvedValue({
    ...promptReceipt(),
    steer: {
      status: "error",
      error: {
        code: "STEER_FAILED",
        source: "scheduler",
        message: "Input store unavailable",
        retryable: true,
      },
    },
  });
  const app = render(
    <OhbabyTerminalApp
      client={client}
      subscribeEvents={client.subscribeEvents}
    />,
  );
  await flush();
  app.stdin.write("accepted requirement");
  app.stdin.write("\r");
  await waitForFrame(app, (frame) => frame.includes("Input store unavailable"));
  expect(app.lastFrame()).toContain("Accepted in queue");
  expect(app.lastFrame()).not.toContain("> accepted requirement");
  expect(client.submitPromptAccepted).toHaveBeenCalledTimes(1);
});

it.each([
  ["Ctrl+arrows", "\u001b[1;5C", "\u001b[1;5D"],
  ["Ctrl+N/P", "\u000e", "\u0010"],
])(
  "keeps long recovery inputs navigable with %s without changing the draft",
  async (_label, next, previous) => {
    const initial = snapshot();
    const client = createFakeClient({
      ...initial,
      sessions: initial.sessions.map((session) => ({
        ...session,
        unconsumedSteers: [
          {
            inputId: "long",
            promptId: "long-prompt",
            messageId: "long-message",
            text: "Large original\n".repeat(1000),
            state: "unconsumed" as const,
          },
          {
            inputId: "second",
            promptId: "second-prompt",
            messageId: "second-message",
            text: "Second recovery item",
            state: "unconfirmed" as const,
          },
        ],
      })),
    });
    client.resendSteerInput.mockResolvedValue(promptReceipt("resent"));
    const app = render(
      <OhbabyTerminalApp
        client={client}
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await waitForFrame(app, (frame) => frame.includes("Large original"));
    expect((app.lastFrame() ?? "").split("\n").length).toBeLessThan(30);
    expect(app.lastFrame()).toContain("1/2");
    await flush();
    app.stdin.write("Unrelated draft");
    app.stdin.write(next);
    await waitForFrame(app, (frame) => frame.includes("Second recovery item"));
    expect(app.lastFrame()).toContain("2/2");
    expect(app.lastFrame()).toContain("Unrelated draft");
    app.stdin.write(previous);
    await waitForFrame(app, (frame) => frame.includes("1/2"));
    app.stdin.write(next);
    await waitForFrame(app, (frame) => frame.includes("2/2"));
    app.stdin.write("\u0012");
    await vi.waitFor(() => {
      expect(client.resendSteerInput).toHaveBeenCalledTimes(1);
    });
    await flush();
    expect(app.lastFrame()).not.toContain("Resend accepted");
    expect(app.lastFrame()).toContain("Unrelated draft");
    expect(client.resendSteerInput).toHaveBeenCalledWith(
      expect.objectContaining({ inputId: "second" }),
    );
  },
);

it("says Reconnecting… as soon as the remote connection drops", async () => {
  const client = createFakeClient(snapshot());
  const app = render(
    <OhbabyTerminalApp
      client={client}
      subscribeEvents={client.subscribeEvents}
    />,
  );
  try {
    await flush();
    await flush();
    client.emit({
      type: "session.resync-required",
      runtimeEpoch: "epoch",
      sessionId: "session_1",
      connectionGeneration: 9,
      disconnected: true,
    });
    await waitForFrame(app, (frame) => frame.includes("Reconnecting…"));
  } finally {
    app.unmount();
  }
});

describe("a session that runs in another window", () => {
  const notice = "This session is running in another window.";
  const occupancy = (occupied: boolean): UiEvent => ({
    type: "session.occupancy.updated",
    sessionId: "session_1",
    occupied,
  });
  const refusal = (): Error =>
    Object.assign(new Error(notice), { code: "SESSION_OCCUPIED" });
  async function open(): Promise<{
    app: ReturnType<typeof render>;
    client: ReturnType<typeof createFakeClient>;
  }> {
    const client = createFakeClient(snapshot());
    const app = render(
      <OhbabyTerminalApp
        client={client}
        remote
        subscribeEvents={client.subscribeEvents}
      />,
    );
    await flush();
    await flush();
    return { app, client };
  }

  it("shows the notice, keeps the draft unsent and sends it once free", async () => {
    const { app, client } = await open();
    client.emit(occupancy(true));
    await waitForFrame(app, (frame) => frame.includes(notice));
    app.stdin.write("my draft");
    await waitForFrame(app, (frame) => frame.includes("my draft"));
    app.stdin.write("\r");
    await flush();
    expect(client.submitPromptAccepted).not.toHaveBeenCalled();
    expect(app.lastFrame()).toContain("my draft");

    client.emit(occupancy(false));
    await waitForFrame(app, (frame) => !frame.includes(notice));
    expect(app.lastFrame()).toContain("my draft");
    // Nothing is sent by itself.
    expect(client.submitPromptAccepted).not.toHaveBeenCalled();
    app.stdin.write("\r");
    await vi.waitFor(() => {
      expect(client.submitPromptAccepted).toHaveBeenCalledTimes(1);
    });
  });

  it("returns a message that lost the race to the input", async () => {
    const { app, client } = await open();
    client.submitPromptAccepted.mockRejectedValueOnce(refusal());
    app.stdin.write("raced message");
    await flush();
    app.stdin.write("\r");
    const frame = await waitForFrame(app, (value) => value.includes(notice));
    expect(frame).toContain("raced message");
    expect(frame).not.toContain("SESSION_OCCUPIED");
    expect(frame).not.toContain("Not sent");
    expect(client.submitPromptAccepted).toHaveBeenCalledTimes(1);
  });

  it("offers a pending approval only after the session is released", async () => {
    const { app, client } = await open();
    client.emit(occupancy(true));
    client.emit({
      type: "permission.requested",
      permissionEpoch: "epoch",
      rootSessionId: "session_1",
      permissionRevision: 1,
      request: {
        id: "permission_1",
        sessionId: "session_1",
        rootSessionId: "session_1",
        callId: "call",
        messageId: "message",
        createdAt: 1,
        choices: [
          { id: "allow", intent: "allow", label: "Allow" },
          { id: "deny", intent: "deny", label: "Deny" },
        ],
        description: "Run bash",
        runId: "run_1",
        title: "Approve bash",
      },
    });
    await flush();
    expect(app.lastFrame()).not.toContain("Approve bash");
    app.stdin.write("still typing");
    await waitForFrame(app, (frame) => frame.includes("still typing"));
    app.stdin.write("\r");
    await flush();
    expect(client.respondPermission).not.toHaveBeenCalled();

    client.emit(occupancy(false));
    await waitForFrame(app, (frame) => frame.includes("Approve bash"));
    expect(client.respondPermission).not.toHaveBeenCalled();
  });

  it("does not stop another window's run with Esc or Ctrl+C", async () => {
    const { app, client } = await open();
    client.getSessionControl.mockResolvedValue({
      runtimeEpoch: "epoch",
      sessionId: "session_1",
      rootSessionId: "session_1",
      runId: "run_1",
      driver: "user",
    });
    client.emit(occupancy(true));
    await waitForFrame(app, (frame) => frame.includes(notice));
    app.stdin.write("\u001B");
    await flush();
    app.stdin.write("\u001B");
    await flush();
    expect(app.lastFrame()).not.toContain("Press Esc again");
    app.stdin.write("\u0003");
    await flush();
    expect(client.abortRun).not.toHaveBeenCalled();
  });
});
