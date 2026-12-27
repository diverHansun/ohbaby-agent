// @vitest-environment jsdom
import { act, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import type { UiMessage, UiMessagePart, UiRun, UiToolCall } from "ohbaby-sdk";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ConversationPresentation } from "./ConversationPresentation.js";
import { SshAccess } from "../ssh/SshAccessPrompt.js";
import { ConversationStream } from "./ConversationStream.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const time = "2026-01-01T00:00:00.000Z";
const text = (value: string): UiMessagePart => ({ type: "text", text: value });
const thinking = (value: string, ended = true): UiMessagePart => ({
  type: "reasoning",
  text: value,
  ...(ended ? { endReason: "normal" as const } : {}),
});
/** A finished call, or a running one in the given phase. */
function tool(
  id: string,
  name = "read",
  phase?: "executing" | "awaiting-approval" | "failed",
): UiMessagePart[] {
  const running = phase === "executing" || phase === "awaiting-approval";
  const call: UiToolCall = {
    id,
    input: { path: `src/${id}.ts` },
    name,
    status: running ? "running" : phase === "failed" ? "failed" : "completed",
    ...(running
      ? {
          execution: {
            createdAt: 0,
            phase,
            phaseStartedAt: 0,
            ...(phase === "executing" ? { executionStartedAt: 0 } : {}),
          },
        }
      : {}),
  };
  return [
    { call, type: "tool-call" },
    ...(running
      ? []
      : [
          {
            result: {
              callId: id,
              output: `output of ${id}`,
              ...(phase === "failed" ? { error: "ENOENT" } : {}),
            },
            type: "tool-result" as const,
          },
        ]),
  ];
}
function step(
  id: string,
  parts: readonly UiMessagePart[],
  extra: Partial<UiMessage> = {},
): UiMessage {
  return {
    createdAt: time,
    id,
    parts,
    role: "assistant",
    runId: "run",
    status: "completed",
    ...extra,
  };
}
const prompt = step("prompt", [text("Fix it")], { role: "user" });
const activeRun: UiRun = {
  id: "run",
  sessionId: "session",
  startedAt: time,
  status: { kind: "running", runId: "run" },
  updatedAt: time,
};
const endedRun = (outcome: UiRun["outcome"]): UiRun => ({
  ...activeRun,
  endedAt: "2026-01-01T00:01:00.000Z",
  outcome,
  status: { kind: "idle" },
});

let container: HTMLElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => {
    root.unmount();
  });
  container.remove();
});

function show(
  messages: readonly UiMessage[],
  running = false,
  extra: Partial<ComponentProps<typeof ConversationStream>> = {},
  presentation: ComponentProps<
    typeof ConversationPresentation.Provider
  >["value"] = {},
  access?: ComponentProps<typeof SshAccess.Provider>["value"],
): void {
  act(() => {
    root.render(
      <SshAccess.Provider value={access}>
        <ConversationPresentation.Provider value={presentation}>
          <ConversationStream
            activeRun={running ? activeRun : undefined}
            commandNotices={null}
            historyHasMore={false}
            historyStale={false}
            historyState="ready"
            isRunning={running}
            messages={messages}
            onLoadHistory={() => Promise.resolve(false)}
            promptRows={[]}
            prompts={[]}
            reasoningByMessageId={{}}
            sessionId="session"
            {...extra}
          />
        </ConversationPresentation.Provider>
      </SshAccess.Provider>,
    );
  });
}
const titles = (): HTMLButtonElement[] => [
  ...container.querySelectorAll<HTMLButtonElement>("[data-activity-title]"),
];
const card = (name: string): HTMLButtonElement => {
  const found = [
    ...container.querySelectorAll<HTMLButtonElement>(
      "[data-activity-member] > button",
    ),
  ].find((button) => button.textContent.includes(name));
  if (!found) throw new Error(`No card for ${name}`);
  return found;
};
const shown = (node: Element): boolean => node.closest("[hidden]") === null;
const click = (node: HTMLElement): void => {
  act(() => {
    node.click();
  });
};
const row = (id: string): HTMLElement | null =>
  container.querySelector(`[data-message-id="${id}"]`);

it("folds a run of calls to one line and opens each level on its own (T13)", () => {
  const messages = [
    prompt,
    step("1", [text("Looking."), ...tool("a"), ...tool("b", "grep")]),
    step("2", [thinking("Hm"), ...tool("c")]),
    step("answer", [text("Done.")]),
  ];
  show(messages, false, { runs: [endedRun("succeeded")] });
  const run = container.querySelector<HTMLButtonElement>(".ohb-run-disclosure");
  if (!run) throw new Error("No run disclosure");
  expect(shown(titles()[0])).toBe(false);
  click(run);
  const [title] = titles();
  expect(titles()).toHaveLength(1);
  expect(shown(title)).toBe(true);
  expect(title.textContent).toBe("2 reads · 1 code search");
  expect(title.getAttribute("aria-expanded")).toBe("false");
  expect(shown(card("src/a.ts"))).toBe(false);
  // A step whose content is all folded away leaves no gap.
  expect(row("2")?.hidden).toBe(true);

  click(title);
  expect(["a", "b", "c"].map((id) => shown(card(`src/${id}.ts`)))).toEqual([
    true,
    true,
    true,
  ]);
  expect(row("2")?.className).toBe("ohb-activity-continued");
  click(card("src/b.ts"));
  expect(container.textContent).toContain("output of b");
  click(title);
  expect(shown(card("src/b.ts"))).toBe(false);
  expect(run.getAttribute("aria-expanded")).toBe("true");
  click(title);
  // The cards stayed mounted, so an opened one is still open.
  expect(container.textContent).toContain("output of b");
});

it.each(["failed", "cancelled"] as const)(
  "keeps the calls of a %s turn folded, failures counted (T7, T14)",
  (outcome) => {
    show(
      [prompt, step("1", [...tool("a"), ...tool("b", "bash", "failed")])],
      false,
      { runs: [endedRun(outcome)] },
    );
    expect(container.querySelector(".ohb-run-disclosure")).toBeNull();
    expect(titles()[0].textContent).toBe("1 read · 1 command · 1 failed");
    // The turn's end hangs under this row, so it must not hide.
    expect(row("1")?.hidden).toBe(false);
  },
);

const status = (): string | null | undefined =>
  container.querySelector(".ohb-thinking")?.getAttribute("aria-label");

it("counts what is done and leaves the call at work to one status row (T11)", () => {
  const done = step("1", [...tool("a"), ...tool("b", "grep")]);
  show([prompt, done, step("2", tool("c", "bash", "executing"))], true);
  expect(titles()).toHaveLength(1);
  expect(titles()[0].textContent).toBe("1 read · 1 code search");
  expect(status()).toBe("Running src/c.ts");
  expect(shown(card("src/c.ts"))).toBe(false);
  expect(row("2")?.hidden).toBe(true);
  // Opened, the group lists that call too, still under way.
  click(titles()[0]);
  expect(shown(card("src/c.ts"))).toBe(true);
  expect(card("src/c.ts").textContent).toContain("Running");
  click(titles()[0]);
  show([prompt, done, step("2", tool("c", "bash"))], true);
  expect(titles()[0].textContent).toBe("1 read · 1 code search · 1 command");
  expect(container.querySelectorAll(".ohb-thinking")).toHaveLength(1);
});

it("keeps a lone call at work out of the transcript until it ends (T23)", () => {
  show([prompt, step("1", tool("a", "bash", "executing"))], true);
  expect(titles()).toHaveLength(0);
  expect(row("1")?.hidden).toBe(true);
  expect(status()).toBe("Running src/a.ts");
  show([prompt, step("1", tool("a", "bash"))], true);
  expect(row("1")?.hidden).toBe(false);
  expect(shown(card("src/a.ts"))).toBe(true);
});

it("shows a call while it awaits approval and folds it after (T12)", () => {
  const at = (phase?: "awaiting-approval"): readonly UiMessage[] => [
    prompt,
    step("1", [...tool("z"), ...tool("a")]),
    step("2", tool("b", "bash", phase)),
  ];
  show(at("awaiting-approval"), true);
  expect(status()).toBe("Waiting for your approval");
  expect(card("src/b.ts").textContent).toContain("To run");
  expect(shown(card("src/a.ts"))).toBe(false);
  expect(shown(card("src/b.ts"))).toBe(true);
  expect(row("2")?.className).toBe("ohb-activity-continued");
  show(at(), true);
  expect(shown(card("src/b.ts"))).toBe(false);
  expect(titles()).toHaveLength(1);
});

it("shows thinking until it ends, then folds it (T22)", () => {
  const at = (ended: boolean): readonly UiMessage[] => [
    prompt,
    step("1", [...tool("a"), ...tool("b")]),
    step("2", [thinking("Next step", ended)]),
  ];
  show(at(false), true);
  expect(shown(container.querySelectorAll(".ohb-reasoning")[0])).toBe(true);
  show(at(true), true);
  expect(shown(container.querySelectorAll(".ohb-reasoning")[0])).toBe(false);
});

it("leaves a single call as it was (T9)", () => {
  show([prompt, step("1", [thinking("Look"), ...tool("a")])]);
  expect(titles()).toHaveLength(0);
  expect(shown(card("src/a.ts"))).toBe(true);
  expect(container.querySelector(".ohb-activity-member")).toBeNull();
});

it("forms open around a card being read, then folds as one (T21)", () => {
  show([prompt, step("1", tool("a"))], true);
  click(card("src/a.ts"));
  const reading = card("src/a.ts");
  show([prompt, step("1", tool("a")), step("2", tool("b"))], true);
  expect(titles()[0].getAttribute("aria-expanded")).toBe("true");
  expect(card("src/a.ts")).toBe(reading);
  expect(container.textContent).toContain("output of a");
  // Closing that card leaves the group open; the title folds it.
  click(reading);
  expect(titles()[0].getAttribute("aria-expanded")).toBe("true");
  click(titles()[0]);
  expect(shown(reading)).toBe(false);
});

it("stays open when an earlier page extends the group (T16)", () => {
  const late = step("2", [...tool("b"), ...tool("c")]);
  show([late]);
  click(titles()[0]);
  show([step("1", [text("Earlier."), ...tool("a")]), late]);
  expect(titles()).toHaveLength(1);
  expect(row("1")?.contains(titles()[0])).toBe(true);
  expect(titles()[0].getAttribute("aria-expanded")).toBe("true");
  expect(titles()[0].textContent).toBe("3 reads");
});

it("moves focus to the title when its content folds away (T18)", () => {
  show([prompt, step("1", tool("a"))], true);
  act(() => {
    card("src/a.ts").focus();
  });
  show([prompt, step("1", tool("a")), step("2", tool("b"))], true);
  expect(document.activeElement).toBe(titles()[0]);
  click(titles()[0]);
  act(() => {
    card("src/b.ts").focus();
  });
  click(titles()[0]);
  expect(document.activeElement).toBe(titles()[0]);
});

it("groups beside a delegation's own row in any transcript (T8, T15)", () => {
  const messages = [
    prompt,
    step("1", [...tool("a"), ...tool("b")]),
    step("2", tool("child", "subagent_run")),
    step("3", [...tool("c"), ...tool("d")]),
  ];
  show(
    messages,
    false,
    { preserveMessageOrder: true, variant: "side-chat" },
    {
      renderTool: (_message, call) =>
        call.name === "subagent_run" ? (
          <button>Open subagent</button>
        ) : undefined,
    },
  );
  expect(titles()).toHaveLength(2);
  const entry = [...container.querySelectorAll("button")].find(
    (button) => button.textContent === "Open subagent",
  );
  expect(entry && shown(entry)).toBe(true);
});

it("keeps scan and display limits on folded lookups", () => {
  const lookup = (id: string, scanComplete: boolean): UiMessagePart[] => [
    tool(id, "grep")[0],
    {
      type: "tool-result",
      result: {
        callId: id,
        output: "a",
        details: {
          kind: "search",
          unit: "files",
          scanComplete,
          displayLimited: true,
        },
      },
    },
  ];
  show([prompt, step("1", [...lookup("a", false), ...lookup("b", true)])]);
  const [title] = titles();
  expect(title.textContent).toContain("Partial scan");
  expect(title.textContent.match(/Output truncated/gu)).toHaveLength(1);
  click(title);
  expect(title.textContent).not.toContain("Partial scan");
  expect(container.querySelector(".ohb-tool-limits")?.textContent).toContain(
    "Partial scan",
  );
});
it("keeps a trusted SSH reason on the saved card once its action is gone", () => {
  const result: UiMessagePart = {
    type: "tool-result",
    result: {
      callId: "a",
      output: "",
      error: "Sign in for this read.",
      hasErrorSummary: true,
      sshCode: "PASSWORD_REQUIRED",
    },
  };
  const messages = [
    prompt,
    step("1", [tool("a", "read", "failed")[0], result]),
  ];
  const access = {
    label: "lab",
    disconnected: false,
    login: vi.fn(),
    resume: vi.fn(),
  };
  show(messages, false, {}, {}, access);
  expect(container.querySelector(".ohb-ssh-access")).not.toBeNull();
  expect(container.querySelector(".ohb-tool-denied")).toBeNull();
  show(messages, false, {}, {}, { ...access, answeredCall: "a" });
  expect(container.querySelector(".ohb-ssh-access")).toBeNull();
  expect(container.querySelector(".ohb-tool-denied")?.textContent).toBe(
    result.result.error,
  );
  show(
    [
      ...messages,
      step("next", [text("next")], { role: "user", runId: "next" }),
    ],
    false,
    {},
    {},
    access,
  );
  expect(container.querySelector(".ohb-ssh-access")).toBeNull();
  expect(container.querySelector(".ohb-tool-denied")?.textContent).toBe(
    result.result.error,
  );
});

it("keeps unconfirmed cleanup visible even when the grouped command exited successfully", () => {
  show([
    prompt,
    step("1", [
      tool("a", "bash")[0],
      {
        type: "tool-result",
        result: {
          callId: "a",
          output: "ok",
          details: {
            kind: "bash",
            status: "completed",
            exitCode: 0,
            cleanup: "unconfirmed",
          },
        },
      },
      ...tool("b"),
    ]),
  ]);
  const [title] = titles();
  expect(title.textContent).toContain("may still be running");
  expect(title.textContent).not.toContain("failed");
  click(title);
  expect(title.textContent).not.toContain("may still be running");
  expect(container.querySelector(".ohb-tool-denied")?.textContent).toContain(
    "may still be running",
  );
});
