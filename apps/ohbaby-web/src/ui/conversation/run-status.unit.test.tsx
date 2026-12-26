// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import type {
  UiMessage,
  UiMessagePart,
  UiModelActivity,
  UiPromptSubmission,
  UiRun,
  UiToolCall,
} from "ohbaby-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { RunStatusRow, STATUS_HOLD_MS } from "./ExecutionProgress.js";
import {
  projectRunStatus,
  runStartedAt,
  type RunStatus,
} from "./run-status.js";

(
  globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT?: boolean }
).IS_REACT_ACT_ENVIRONMENT = true;

const run: UiRun = {
  id: "run",
  sessionId: "session",
  startedAt: "2026-12-26T00:00:00Z",
  updatedAt: "2026-12-26T00:00:00Z",
  status: { kind: "running", runId: "run" },
};

type Phase = NonNullable<UiToolCall["execution"]>["phase"];

function call(
  id: string,
  name = "read",
  phase: Phase = "executing",
  input: Record<string, unknown> = { path: `${id}.ts` },
): UiMessagePart {
  return {
    type: "tool-call",
    call: {
      id,
      input,
      name,
      status: phase === "ended" ? "completed" : "running",
      execution: { createdAt: 0, phase, phaseStartedAt: 0 },
    },
  };
}

function step(id: string, parts: readonly UiMessagePart[]): UiMessage {
  return {
    createdAt: "2026-12-26T00:00:01Z",
    id,
    parts,
    role: "assistant",
    runId: "run",
  };
}

function request(
  patch: Partial<Pick<UiModelActivity, "messageId">> = {},
): UiModelActivity {
  return {
    attempt: 1,
    messageId: "1",
    outcome: "running",
    phase: "requesting",
    purpose: "agent-step",
    requestId: "r",
    runId: "run",
    startedAt: 0,
    step: 1,
    ...patch,
  };
}

const status = (
  messages: readonly UiMessage[],
  modelActivity?: UiModelActivity,
): RunStatus | undefined =>
  projectRunStatus({ messages, run: { ...run, modelActivity } });

const text = (value: string): UiMessagePart => ({ text: value, type: "text" });

describe("what a run is doing", () => {
  it("says nothing before the run has asked the model for anything", () => {
    expect(status([])).toBeUndefined();
    expect(status([], request())).toEqual({ kind: "thinking" });
  });

  it("stays through the gap between a tool's end and the next request", () => {
    expect(status([step("1", [call("a", "read", "ended")])])).toEqual({
      kind: "thinking",
    });
  });

  it("names the one call at work, or counts several", () => {
    const a = call("a");
    expect(status([step("1", [a])])).toEqual({
      detail: "a.ts",
      id: "a",
      kind: "tool",
      name: "read",
    });
    expect(status([step("1", [a, call("b", "grep")])])).toEqual({
      count: 2,
      kind: "tools",
    });
    // A call still queued gives way to the one that runs.
    expect(status([step("1", [a, call("b", "grep", "queued")])])).toMatchObject(
      { id: "a" },
    );
    expect(status([step("1", [call("s", "subagent_run")])])).toEqual({
      id: "s",
      kind: "subagent",
    });
  });

  it("puts waiting for the user before other calls and skips hidden tools", () => {
    expect(
      status([step("1", [call("a"), call("b", "bash", "awaiting-approval")])]),
    ).toEqual({ kind: "approval" });
    expect(status([step("1", [call("t", "todo_write")])])).toEqual({
      kind: "thinking",
    });
  });

  it("replies while text is the latest content, and thinks for a new step", () => {
    const messages = [step("1", [call("a", "read", "ended"), text("Here")])];
    expect(status(messages, request())).toEqual({ kind: "replying" });
    expect(status(messages)).toEqual({ kind: "replying" });
    expect(status(messages, request({ messageId: "2" }))).toEqual({
      kind: "thinking",
    });
    expect(status([step("1", [text("  ")])], request())).toEqual({
      kind: "thinking",
    });
  });

  it("puts compaction before everything else", () => {
    expect(
      projectRunStatus({ compacting: true, messages: [], run: undefined }),
    ).toEqual({ kind: "compacting" });
  });

  it("times the turn from its accepted prompt, else from the run", () => {
    const prompt = {
      acceptedAt: "2025-12-31T23:59:58Z",
      createdAt: "2025-12-31T23:59:50Z",
      runId: "run",
    } as UiPromptSubmission;
    expect(runStartedAt(run, [prompt])).toBe(
      Date.parse(prompt.acceptedAt ?? ""),
    );
    expect(runStartedAt(run, [])).toBe(Date.parse(run.startedAt));
    expect(runStartedAt(undefined, [prompt])).toBeUndefined();
  });
});

describe("the status row", () => {
  let container: HTMLElement;
  let root: Root;
  const tool = (id: string): RunStatus => ({
    detail: `${id}.ts`,
    id,
    kind: "tool",
    name: "read",
  });
  const show = (next: RunStatus | undefined, id = "run"): void => {
    act(() => {
      root.render(
        <RunStatusRow
          run={{ ...run, id }}
          startedAt={undefined}
          status={next}
        />,
      );
    });
  };
  const label = (): string | null | undefined =>
    container.querySelector(".ohb-thinking")?.getAttribute("aria-label");
  const wait = (ms: number): void => {
    act(() => {
      vi.advanceTimersByTime(ms);
    });
  };

  beforeEach(() => {
    vi.useFakeTimers();
    container = document.createElement("div");
    root = createRoot(container);
  });
  afterEach(() => {
    act(() => {
      root.unmount();
    });
    vi.useRealTimers();
  });

  it("gives a quick call its moment, then shows the latest status", () => {
    show({ kind: "thinking" });
    show(tool("a"));
    expect(label()).toBe("Reading a.ts");
    show(tool("b"));
    show({ kind: "thinking" });
    expect(label()).toBe("Reading a.ts");
    wait(STATUS_HOLD_MS - 1);
    expect(label()).toBe("Reading a.ts");
    wait(1);
    expect(label()).toBe("Thinking");
  });

  it("holds each call afresh when one follows another", () => {
    show(tool("a"));
    wait(STATUS_HOLD_MS);
    show(tool("b"));
    show({ kind: "thinking" });
    expect(label()).toBe("Reading b.ts");
    wait(STATUS_HOLD_MS);
    expect(label()).toBe("Thinking");
  });

  it("never holds back an approval, the end, or another run", () => {
    show(tool("a"));
    show({ kind: "approval" });
    expect(label()).toBe("Waiting for your approval");
    show(tool("b"));
    show(undefined);
    expect(label()).toBeUndefined();
    show(tool("c"));
    show({ kind: "thinking" }, "next");
    expect(label()).toBe("Thinking");
  });

  it("does not read every call aloud", () => {
    show(tool("a"));
    expect(container.querySelector('[role="status"]')?.textContent).toBe(
      "Thinking",
    );
    expect(container.querySelector(".ohb-status-detail")?.textContent).toBe(
      "a.ts",
    );
  });
});
