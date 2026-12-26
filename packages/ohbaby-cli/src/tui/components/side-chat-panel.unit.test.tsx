import { render } from "ink-testing-library";
import type {
  CoreAPI,
  UiEventHandler,
  UiMessage,
  UiPromptSubmission,
  UiRun,
  UiSessionView,
  UiSteerQueuedPromptResult,
  UiUnconsumedSteer,
} from "ohbaby-sdk";
import { stripVTControlCharacters } from "node:util";
import { expect, it, vi } from "vitest";
import { LayoutProvider } from "../layout/context.js";
import { computeLayoutMetrics } from "../layout/metrics.js";
import { SideChatPanel } from "./side-chat-panel.js";

// Steer delivery improve-2: the /btw panel gets the main chat's queue,
// Ctrl+S Steer, immediate bubble and Ctrl+R Resend, on its own session only.
const tick = (): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, 30));
const at = "2026-12-04T00:00:00.000Z";

function queued(promptId: string, sessionId = "side"): UiPromptSubmission {
  return {
    promptId,
    clientRequestId: `request_${promptId}`,
    scopeKey: "/repo",
    sessionId,
    userMessageId: `message_${promptId}`,
    text: `text ${promptId}`,
    status: "queued",
    createdAt: at,
    updatedAt: at,
  };
}

function run(id: string, sessionId: string, running: boolean): UiRun {
  return {
    id,
    sessionId,
    status: running ? { kind: "running", runId: id } : { kind: "idle" },
    startedAt: at,
    updatedAt: at,
  };
}

function sessionView(input: {
  readonly messages?: readonly UiMessage[];
  readonly prompts?: readonly UiPromptSubmission[];
  readonly runs?: readonly UiRun[];
  readonly unconsumedSteers?: readonly UiUnconsumedSteer[];
  readonly revision?: number;
}): UiSessionView {
  return {
    version: {
      runtimeEpoch: "e",
      sessionId: "side",
      viewGeneration: "g",
      sessionRevision: input.revision ?? 1,
    },
    session: {
      id: "side",
      title: "side",
      createdAt: at,
      updatedAt: at,
      messages: [
        {
          id: "boundary",
          role: "user",
          createdAt: at,
          parts: [{ type: "text", text: "boundary" }],
        },
        ...(input.messages ?? []),
      ],
      ...(input.unconsumedSteers === undefined
        ? {}
        : { unconsumedSteers: input.unconsumedSteers }),
    },
    runs: input.runs ?? [],
    prompts: input.prompts ?? [],
    history: { hasMore: false },
    reasoningMissing: false,
    todo: { status: "ready", value: null },
    goal: { status: "ready", value: null },
    context: { status: "ready", value: null },
  };
}

function mount(
  first: UiSessionView,
  client: Partial<CoreAPI>,
): {
  app: ReturnType<typeof render>;
  frame: () => string;
  reload: (next: UiSessionView) => void;
} {
  let current = first;
  const handlers = new Set<UiEventHandler>();
  const fullClient = {
    initializeSession: vi.fn(() => Promise.resolve()),
    getSessionView: vi.fn(() => Promise.resolve(current)),
    // Approvals never settle here; the panel's input stays usable.
    getPermissionSnapshot: vi.fn(() => new Promise(() => undefined)),
    getSessionIndex: vi.fn(() => Promise.resolve([])),
    subscribePermissionEvents: vi.fn((): (() => void) => () => undefined),
    abortRun: vi.fn(() => Promise.resolve()),
    ...client,
  } as unknown as CoreAPI;
  const app = render(
    <LayoutProvider value={computeLayoutMetrics({ columns: 80, rows: 30 })}>
      <SideChatPanel
        client={fullClient}
        subscribeEvents={(handler) => {
          handlers.add(handler);
          return (): void => {
            handlers.delete(handler);
          };
        }}
        sideChatId="side"
        boundaryMessageId="boundary"
        mainNeedsApproval={false}
        footer={{}}
        onClose={() => undefined}
      />
    </LayoutProvider>,
  );
  return {
    app,
    frame: (): string => stripVTControlCharacters(app.lastFrame() ?? ""),
    /** A view gap: the panel reads the whole view again. */
    reload: (next: UiSessionView): void => {
      current = next;
      for (const handler of handlers)
        handler({
          type: "session.changed",
          version: { ...next.version, viewGeneration: "g2" },
        } as never);
    },
  };
}

it("Ctrl+S steers into its own run and shows the server's deliveryPending message once, event before receipt", async () => {
  let settle!: (result: UiSteerQueuedPromptResult) => void;
  const steerQueuedPrompt = vi.fn(
    () =>
      new Promise<UiSteerQueuedPromptResult>((resolve) => {
        settle = resolve;
      }),
  );
  const answer: UiMessage = {
    id: "answer",
    role: "assistant",
    createdAt: "2026-12-04T00:00:02.000Z",
    runId: "run_side",
    parts: [{ type: "text", text: "working on it" }],
  };
  const { app, frame, reload } = mount(
    sessionView({
      // The main session's run and prompt never reach this panel.
      runs: [run("run_main", "main", true), run("run_side", "side", true)],
      prompts: [queued("q1"), queued("other", "main")],
      messages: [answer],
    }),
    { steerQueuedPrompt },
  );
  await tick();
  await tick();
  expect(frame()).toContain("Queued 1");
  expect(frame()).toContain("text q1 · Steer");
  expect(frame()).not.toContain("text other");
  app.stdin.write("\x13");
  await tick();
  expect(steerQueuedPrompt).toHaveBeenCalledWith(
    expect.objectContaining({ promptId: "q1", expectedRunId: "run_side" }),
  );
  const steered = (revision: number): UiSessionView =>
    sessionView({
      revision,
      runs: [run("run_side", "side", true)],
      prompts: [{ ...queued("q1"), status: "steered" }],
      messages: [
        answer,
        {
          id: "message_q1",
          role: "user",
          // Accepted at 09:41, as the server keeps it until delivery.
          createdAt: "2026-12-04T09:41:00.000Z",
          runId: "run_side",
          runtimeInputKind: "user-steer",
          deliveryPending: true,
          parts: [{ type: "text", text: "text q1" }],
        },
      ],
    });
  const expectOneBubble = (): void => {
    const shown = frame();
    expect(shown.split("› text q1")).toHaveLength(2);
    expect(shown.indexOf("› text q1")).toBeGreaterThan(
      shown.indexOf("working on it"),
    );
    expect(shown).not.toMatch(/\d{1,2}:41/u);
  };

  // The server's session.changed lands first.
  reload(steered(2));
  await tick();
  await tick();
  expectOneBubble();
  expect(frame()).not.toContain("Queued 1");
  // Then the receipt: nothing is added.
  settle({
    status: "steered",
    receipt: {
      promptId: "q1",
      userMessageId: "message_q1",
      inputId: "input_q1",
      acceptedTargetRunId: "run_side",
      acceptedAt: Date.parse("2026-12-04T09:41:00.000Z"),
      clientRequestId: "steer_1",
    },
  });
  await tick();
  expectOneBubble();
  // The same snapshot again: still one.
  reload(steered(3));
  await tick();
  await tick();
  expectOneBubble();
  app.unmount();
});

it("marks its own unprocessed Steer and Ctrl+R resends it; the copied ones stay out", async () => {
  const resendSteerInput = vi.fn(() =>
    Promise.resolve({
      clientRequestId: "resend",
      promptId: "p2",
      sessionId: "side",
      userMessageId: "message_p2",
      status: "queued" as const,
      createdAt: at,
    }),
  );
  const { app, frame } = mount(
    sessionView({
      runs: [run("run_side", "side", false)],
      messages: [
        {
          id: "own_steer",
          role: "user",
          createdAt: "2026-12-04T00:00:01.000Z",
          runtimeInputKind: "user-steer",
          parts: [{ type: "text", text: "own steer" }],
        },
      ],
      unconsumedSteers: [
        {
          inputId: "input_copied",
          promptId: "p_copied",
          messageId: "message_-copy_1_x",
          text: "main chat steer",
          state: "unconsumed",
        },
        {
          inputId: "input_own",
          promptId: "p_own",
          messageId: "own_steer",
          text: "own steer",
          state: "unconsumed",
        },
      ],
    }),
    { resendSteerInput },
  );
  await tick();
  await tick();
  expect(frame()).toContain("Not processed");
  expect(frame()).toContain("Ctrl+R Resend");
  expect(frame()).not.toContain("main chat steer");
  app.stdin.write("\x12");
  await tick();
  expect(resendSteerInput).toHaveBeenCalledWith(
    expect.objectContaining({ inputId: "input_own" }),
  );
  app.unmount();
});

it("marks a tool's title and lines its other rows up under it", async () => {
  const { app, frame } = mount(
    sessionView({
      messages: [
        {
          id: "tools",
          role: "assistant",
          createdAt: at,
          parts: [
            {
              type: "tool-call",
              call: {
                id: "call",
                name: "bash",
                input: { command: "pnpm test" },
                status: "completed",
              },
            },
            { type: "tool-result", result: { callId: "call", output: "ok" } },
          ],
        },
      ],
    }),
    {},
  );
  try {
    await vi.waitFor(() => {
      expect(frame()).toContain("✓ Bash pnpm test");
    });
    const lines = frame().split("\n");
    const title = lines.findIndex((line) => line.includes("✓ Bash"));
    // The body keeps its own two-column indent under the title's text.
    expect(lines[title + 1].indexOf("ok")).toBe(lines[title].indexOf("✓") + 4);
  } finally {
    app.unmount();
  }
});
