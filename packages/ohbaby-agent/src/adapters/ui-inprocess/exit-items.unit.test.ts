import { describe, expect, it } from "vitest";
import type { CurrentRunInputRecord } from "../../runtime/prompt-scheduler/current-run-inputs.js";
import {
  prepareExitItems,
  type ExitItem,
  type ExitItemSources,
  type ReadExitItems,
  type RuntimeExitWork,
} from "./exit-items.js";

const turn = Symbol("goal turn");

function prepare(
  overrides: Partial<ExitItemSources> = {},
): Promise<ReadExitItems> {
  return prepareExitItems({
    activeRunId: (sessionId) => `run-${sessionId}`,
    approvals: () => [],
    claimedPrompts: () => new Map(),
    gate: { holds: () => [] },
    goals: {
      getOwnedRunIds: () => [],
      goalForTurn: () => undefined,
      unfinishedGoals: () => [],
    },
    wakingSessions: () => [],
    listQueued: () => Promise.resolve([]),
    listRunInputs: () => Promise.resolve([]),
    runtimeWork: () => undefined,
    ...overrides,
  });
}

async function collect(
  overrides?: Partial<ExitItemSources>,
): Promise<readonly ExitItem[] | undefined> {
  return (await prepare(overrides))();
}

function work(overrides: Partial<RuntimeExitWork> = {}): RuntimeExitWork {
  return {
    runs: [],
    shellJobs: [],
    subagents: [],
    strayCleanup: false,
    ...overrides,
  };
}

function hold(
  id: string,
  sessionId: string,
  token = Symbol(id),
): ReturnType<ExitItemSources["gate"]["holds"]>[number] {
  return { id, sessionId, token };
}

function steer(runId: string, promptId: string): CurrentRunInputRecord {
  return {
    acceptedAt: 1,
    inputId: `steer:${promptId}`,
    messageId: promptId,
    runId,
    sessionId: "s",
    source: "user-steer",
    sourceId: promptId,
  };
}

describe("prepareExitItems", () => {
  it("reports verified idle as empty", async () => {
    expect(await collect({ runtimeWork: () => work() })).toEqual([]);
  });

  it("names turns, detached work, approvals and queued prompts separately", async () => {
    const items = await collect({
      approvals: () => [{ id: "a" }],
      claimedPrompts: () => new Map([["s", "p"]]),
      gate: { holds: () => [hold("h1", "s"), hold("h2", "wake")] },
      listQueued: () => Promise.resolve([{ promptId: "q" }]),
      runtimeWork: () =>
        work({
          runs: [
            { runId: "main", sessionId: "s", active: true },
            { runId: "wake", sessionId: "wake", active: true },
            // The child has answered, but its slot is still being cleaned up.
            {
              runId: "child",
              sessionId: "c",
              contextScopeId: "sub",
              active: false,
            },
          ],
          shellJobs: [
            { jobId: "main-job", runId: "over", background: true },
            { jobId: "child-job", runId: "child", background: true },
            { jobId: "inline", runId: "main", background: false },
          ],
          subagents: [{ executionId: "e", subagentId: "sub" }],
        }),
    });
    expect(items).toEqual([
      { id: "run:h2", category: "runs" },
      { id: "prompt:p", category: "runs" },
      { id: "subagent:e", category: "backgroundJobs" },
      { id: "shell:main-job", category: "backgroundJobs" },
      { id: "shell:child-job", category: "backgroundJobs" },
      { id: "approval:a", category: "interactions" },
      { id: "prompt:q", category: "queued" },
    ]);
  });

  it("reads live work only when called, after every slow load has finished", async () => {
    const claimed = new Map<string, string>();
    const jobs: { jobId: string; background: boolean }[] = [];
    const approvals: { id: string }[] = [];
    let finishLoading!: () => void;
    const loading = new Promise<void>((resolve) => {
      finishLoading = resolve;
    });
    const prepared = prepare({
      approvals: () => approvals,
      claimedPrompts: () => claimed,
      listQueued: async () => {
        await loading;
        return [{ promptId: "q" }];
      },
      runtimeWork: () => work({ shellJobs: jobs }),
    });
    finishLoading();
    const read = await prepared;
    expect(read()).toEqual([{ id: "prompt:q", category: "queued" }]);
    // Meanwhile another workspace is loading and this one moves on by itself.
    claimed.set("s", "q");
    jobs.push({ jobId: "new", background: true });
    approvals.push({ id: "new" });
    expect(read()).toEqual([
      { id: "prompt:q", category: "runs" },
      { id: "shell:new", category: "backgroundJobs" },
      { id: "approval:new", category: "interactions" },
    ]);
  });

  it.each([
    ["its turn runs", [hold("h", "s", turn)], ["g"]],
    ["it only waits for its subagent", [], ["g"]],
    ["its last turn has settled but not left", [hold("h", "s", turn)], []],
  ])("keeps one goal identity while %s", async (_, holds, unfinished) => {
    const items = await collect({
      gate: { holds: () => holds },
      goals: {
        getOwnedRunIds: () => ["first", "second"],
        goalForTurn: (token) => (token === turn ? "g" : undefined),
        unfinishedGoals: () =>
          unfinished.map((goalId) => ({ goalId, sessionId: "s" })),
      },
      runtimeWork: () =>
        work({
          subagents: [
            { executionId: "own", subagentId: "a", goalId: "g" },
            { executionId: "older", subagentId: "b", goalId: "finished" },
          ],
        }),
    });
    expect(items).toEqual([
      { id: "goal:g", category: "runs" },
      { id: "subagent:older", category: "backgroundJobs" },
    ]);
  });

  it("renames the run that absorbs a queued message without counting it twice", async () => {
    const items = await collect({
      claimedPrompts: () => new Map([["s", "p"]]),
      gate: { holds: () => [hold("h", "s")] },
      listQueued: () => Promise.resolve([{ promptId: "q" }]),
      listRunInputs: (runId) => Promise.resolve([steer(runId, "q")]),
    });
    expect(items).toEqual([{ id: "prompt:p:q", category: "runs" }]);
  });

  it("lists a foreground command that outlives its run instead of blocking on it", async () => {
    expect(
      await collect({
        runtimeWork: () =>
          work({
            runs: [{ runId: "over", sessionId: "s", active: false }],
            shellJobs: [{ jobId: "stuck", runId: "over", background: false }],
          }),
      }),
    ).toEqual([{ id: "shell:stuck", category: "backgroundJobs" }]);
  });

  const running = {
    claimedPrompts: () => new Map([["s", "p"]]),
    gate: { holds: () => [hold("h", "s")] },
    listQueued: () => Promise.resolve([{ promptId: "q" }]),
  };
  it("counts a wake-up and its own cleanup under the same running prompt", async () => {
    expect(
      await collect({
        ...running,
        wakingSessions: () => ["s"],
        runtimeWork: () =>
          work({ runs: [{ runId: "run-s", sessionId: "s", active: false }] }),
      }),
    ).toEqual([
      { id: "prompt:p", category: "runs" },
      { id: "prompt:q", category: "queued" },
    ]);
  });

  it.each<[string, Partial<ExitItemSources>]>([
    [
      "a background result is starting a turn",
      { wakingSessions: () => ["another"] },
    ],
    [
      "cleanup has no owner",
      { runtimeWork: () => work({ strayCleanup: true }) },
    ],
    [
      "another conversation runs without a lease",
      {
        runtimeWork: () =>
          work({ runs: [{ runId: "r", sessionId: "other", active: true }] }),
      },
    ],
    [
      "an earlier run of the same conversation still holds a tool",
      {
        runtimeWork: () =>
          work({
            runs: [
              { runId: "old", sessionId: "s", active: false },
              { runId: "new", sessionId: "s", active: true },
            ],
            shellJobs: [{ jobId: "j", runId: "old", background: true }],
          }),
      },
    ],
    [
      "a subagent run has lost its slot",
      {
        runtimeWork: () =>
          work({
            runs: [
              {
                runId: "r",
                sessionId: "c",
                contextScopeId: "gone",
                active: true,
              },
            ],
          }),
      },
    ],
  ])(
    "does not let a known run and queue hide that %s",
    async (_, overrides) => {
      expect(await collect({ ...running, ...overrides })).toBeUndefined();
    },
  );
});
