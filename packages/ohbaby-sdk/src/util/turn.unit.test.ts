import { describe, expect, it } from "vitest";
import type { UiPromptSubmission } from "../contract/prompt.js";
import type { UiMessage, UiRun, UiToolResult } from "../contract/snapshot.js";
import {
  isToolStoppedByUser,
  latestTurnEnd,
  listEndedTurns,
  promptEnding,
} from "./turn.js";

const prompt = (
  patch: Partial<UiPromptSubmission> = {},
): UiPromptSubmission => ({
  promptId: "p1",
  clientRequestId: "c1",
  scopeKey: "s",
  sessionId: "s",
  userMessageId: "user",
  text: "Ask",
  status: "succeeded",
  runId: "r1",
  createdAt: "2026-01-01T00:00:00Z",
  acceptedAt: "2026-01-01T00:00:00Z",
  updatedAt: "2026-01-01T00:00:16Z",
  endedAt: "2026-01-01T00:00:16Z",
  ...patch,
});
const run = (id: string, patch: Partial<UiRun> = {}): UiRun => ({
  id,
  sessionId: "s",
  status: { kind: "idle" },
  startedAt: "2026-01-01T00:00:10Z",
  endedAt: "2026-01-01T00:00:14Z",
  updatedAt: "2026-01-01T00:00:14Z",
  trigger: "user",
  outcome: "succeeded",
  ...patch,
});
const answer = (id: string, runId: string): UiMessage => ({
  id,
  role: "assistant",
  runId,
  createdAt: "2026-01-01T00:00:12Z",
  parts: [{ type: "text", text: "Done" }],
});

describe("listEndedTurns", () => {
  it("shows automatic failures before the first message, without surfacing silent success or Stop", () => {
    const error = {
      code: "INTERNAL",
      message: "Input admission failed",
      source: "runtime" as const,
      retryable: false,
    };
    const turns = listEndedTurns({
      sessionId: "s",
      prompts: [],
      messages: [],
      runs: [
        run("failed", { trigger: "subagent", outcome: "failed", error }),
        run("interrupted", { trigger: "goal", outcome: "interrupted", error }),
        run("success", { trigger: "subagent" }),
        run("stop", { trigger: "subagent", outcome: "cancelled", error }),
      ],
    });
    expect(turns.map((turn) => [turn.runId, turn.error?.message])).toEqual([
      ["failed", "Input admission failed"],
      ["interrupted", "Input admission failed"],
    ]);
  });
  it("chooses one error per visible failed turn with session and terminal boundaries", () => {
    const error = {
      code: "PROVIDER_API",
      message: "Limited",
      source: "provider" as const,
      retryable: true,
    };
    const runs = [
      run("r1", { outcome: "failed", error }),
      run("wake", { outcome: "failed", error }),
      run("empty", { outcome: "failed", error }),
      run("foreign", { sessionId: "side", outcome: "failed", error }),
      run("stopped", { outcome: "cancelled", error }),
    ];
    const messages = [
      answer("wake-message", "wake"),
      answer("stop-message", "stopped"),
    ];
    const input = {
      sessionId: "s",
      runs,
      messages,
      prompts: [
        prompt({
          status: "failed",
          error: { ...error, message: "Prompt error" },
        }),
      ],
    };
    expect(
      listEndedTurns(input).map((turn) => [turn.runId, turn.error?.message]),
    ).toEqual([
      ["r1", "Prompt error"],
      ["stopped", undefined],
      ["wake", "Limited"],
    ]);
    expect(
      listEndedTurns({
        ...input,
        prompts: [prompt({ status: "running" })],
      }).map((turn) => turn.runId),
    ).toEqual(["stopped", "wake"]);
    expect(
      listEndedTurns({ ...input, runs: [], prompts: [], messages: [] }),
    ).toEqual([]);
  });
  it("waits for a run's prompt to end, then times the turn by the prompt", () => {
    const input = {
      sessionId: "s",
      runs: [run("r1")],
      messages: [answer("a1", "r1")],
    };
    // The run reports its end before its prompt does.
    expect(
      listEndedTurns({ ...input, prompts: [prompt({ status: "running" })] }),
    ).toEqual([]);
    expect(
      listEndedTurns({ ...input, prompts: [prompt()] })[0]?.timing,
    ).toEqual({
      id: "p1",
      startedAt: "2026-01-01T00:00:00Z",
      endedAt: "2026-01-01T00:00:16Z",
      status: "succeeded",
      recovered: false,
    });
  });

  it("orders turns by run start, not by when a queued prompt was accepted", () => {
    const turns = listEndedTurns({
      sessionId: "s",
      // Queued at 00:00, ran after the wake-up that started at 00:05.
      prompts: [prompt({ endedAt: "2026-01-01T00:00:20Z" })],
      runs: [
        run("r1", { startedAt: "2026-01-01T00:00:10Z" }),
        run("wake", {
          trigger: "subagent",
          startedAt: "2026-01-01T00:00:05Z",
          endedAt: "2026-01-01T00:00:08Z",
        }),
      ],
      messages: [answer("a-wake", "wake"), answer("a1", "r1")],
    });
    expect(turns.map((turn) => turn.runId)).toEqual(["wake", "r1"]);
  });
});

describe("how an unfinished turn reads", () => {
  const error = (
    code: string,
    patch: Partial<NonNullable<UiPromptSubmission["error"]>> = {},
  ): NonNullable<UiPromptSubmission["error"]> => ({
    code,
    message: "Limited",
    source: "provider",
    retryable: true,
    ...patch,
  });
  const stop = (reason: string): ReturnType<typeof error> =>
    error("RUN_INTERRUPTED", {
      message: reason,
      source: "runtime",
      terminalReason: "cancelled",
    });
  const failed = prompt({ status: "failed", error: error("PROVIDER_API") });
  const later = (patch: Partial<UiPromptSubmission> = {}): UiPromptSubmission =>
    prompt({
      promptId: "p2",
      runId: "r2",
      userMessageId: "user2",
      status: "running",
      createdAt: "2026-01-01T00:01:00Z",
      endedAt: undefined,
      ...patch,
    });
  const ending = (
    prompts: readonly UiPromptSubmission[],
  ): { readonly ending?: string; readonly error?: string } => {
    const turn = listEndedTurns({
      sessionId: "s",
      runs: [],
      messages: [],
      prompts,
    }).find(({ runId }) => runId === "r1");
    return { ending: turn?.ending, error: turn?.error?.message };
  };

  it.each([
    ["cancelled", undefined, "stopped", undefined],
    ["interrupted", stop("user-stop"), "stopped", undefined],
    ["interrupted", stop("service-shutdown"), "shutdown", undefined],
    ["interrupted", error("PROCESS_INTERRUPTED"), "interrupted", "Limited"],
    ["failed", error("PROVIDER_STREAM_INTERRUPTED"), "interrupted", "Limited"],
    [
      "failed",
      error("PROVIDER_STREAM_INTERRUPTED", { statusCode: 429 }),
      "failed",
      "Limited",
    ],
    ["failed", error("PROVIDER_API"), "failed", "Limited"],
    ["succeeded", undefined, undefined, undefined],
  ] as const)("reads %s as it ended (%#)", (status, cause, reads, message) => {
    const own = prompt({ status, error: cause });
    expect(ending([own])).toEqual({ ending: reads, error: message });
    expect(promptEnding(own, [own])).toBe(reads);
  });

  it("drops a failure or cut-off, but not a stop, once the user sends again", () => {
    for (const own of [
      failed,
      prompt({ status: "failed", error: error("PROVIDER_STREAM_INTERRUPTED") }),
    ]) {
      expect(ending([own, later()])).toEqual({});
      expect(promptEnding(own, [own, later()])).toBeUndefined();
    }
    expect(ending([prompt({ status: "cancelled" }), later()]).ending).toBe(
      "stopped",
    );
  });

  it("keeps a failure past rewound prompts and other sessions", () => {
    expect(
      ending([failed, later({ rewoundAt: "2026-01-01T00:02:00Z" })]).ending,
    ).toBe("failed");
    expect(ending([failed, later({ sessionId: "side" })]).ending).toBe(
      "failed",
    );
  });

  it("counts a prompt queued during the turn from when it starts", () => {
    const queued = {
      createdAt: "2026-01-01T00:00:05Z",
      status: "queued" as const,
    };
    expect(ending([failed, later(queued)]).ending).toBe("failed");
    expect(
      ending([failed, later({ ...queued, startedAt: "2026-01-01T00:00:16Z" })])
        .ending,
    ).toBeUndefined();
  });

  it("tells a call the user ended from one that failed or was denied", () => {
    const ended = (
      outcome: NonNullable<UiToolResult["execution"]>["outcome"],
      text?: string,
    ): boolean =>
      isToolStoppedByUser(undefined, {
        callId: "c",
        output: "",
        ...(text ? { error: text } : {}),
        execution: { phase: "ended", createdAt: 0, phaseStartedAt: 0, outcome },
      });
    expect(ended("cancelled")).toBe(true);
    expect(ended("rejected", "Tool rejected by user: bash")).toBe(true);
    expect(ended("rejected", "Denied by policy")).toBe(false);
    expect(ended("timed-out")).toBe(false);
    expect(ended("error", "exit code 1")).toBe(false);
  });
});

describe("latestTurnEnd", () => {
  const ended = (ms: number): string => new Date(ms).toISOString();

  it("takes the session's latest succeeded or failed run or prompt", () => {
    const runs = [
      { sessionId: "a", outcome: "succeeded", endedAt: ended(10) },
      { sessionId: "a", outcome: "failed", endedAt: ended(30) },
      { sessionId: "a", outcome: "interrupted", endedAt: ended(50) },
      { sessionId: "a", outcome: "cancelled", endedAt: ended(60) },
      { sessionId: "a", endedAt: "not a time", outcome: "succeeded" },
      { sessionId: "a" },
      { sessionId: "b", outcome: "succeeded", endedAt: ended(90) },
    ] as const;
    expect(latestTurnEnd(runs, "a")).toBe(30);
    expect(latestTurnEnd(runs, "c")).toBeUndefined();
    expect(latestTurnEnd(runs, null)).toBeUndefined();
    expect(
      latestTurnEnd(
        [
          ...runs,
          {
            promptId: "p0",
            sessionId: "a",
            status: "failed",
            endedAt: ended(40),
          },
          {
            promptId: "p1",
            sessionId: "a",
            status: "steered",
            endedAt: ended(70),
          },
          { promptId: "p2", sessionId: "a", status: "running" },
        ],
        "a",
      ),
    ).toBe(40);
  });
});
