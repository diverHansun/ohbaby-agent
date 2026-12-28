import type { GoalService } from "../../goals/index.js";
import type { CurrentRunInputRecord } from "../../runtime/prompt-scheduler/current-run-inputs.js";
import type { SessionExecutionGate } from "../session-execution.js";

/** One piece of live work that stopping this backend would affect. */
export interface ExitItem {
  /** Kept while the same work lives. Replacement work never reuses it. */
  readonly id: string;
  /** Decides the consequence: queued work is kept, everything else ends. */
  readonly category: "runs" | "backgroundJobs" | "interactions" | "queued";
}

/** Runtime facts, matched below to the work that owns them. */
export interface RuntimeExitWork {
  /** Unfinished runs, and finished ones still releasing tools or environment. */
  readonly runs: readonly {
    readonly runId: string;
    readonly sessionId: string;
    readonly contextScopeId?: string;
    readonly active: boolean;
  }[];
  readonly shellJobs: readonly {
    readonly jobId: string;
    readonly runId?: string;
    readonly background: boolean;
  }[];
  readonly subagents: readonly {
    readonly executionId: string;
    readonly subagentId: string;
    readonly goalId?: string | null;
  }[];
  /** Cleanup in progress that belongs to none of the above. */
  readonly strayCleanup: boolean;
}

export interface ExitItemSources {
  readonly activeRunId: (sessionId: string) => string | undefined;
  readonly approvals: () => readonly { readonly id: string }[];
  readonly claimedPrompts: () => ReadonlyMap<string, string>;
  readonly gate: Pick<SessionExecutionGate, "holds">;
  readonly goals: Pick<
    GoalService,
    "getOwnedRunIds" | "goalForTurn" | "unfinishedGoals"
  >;
  /** A background result may be starting a turn that has no identity yet. */
  readonly wakingSessions: () => readonly string[];
  readonly listQueued: () => Promise<readonly { readonly promptId: string }[]>;
  readonly listRunInputs: (
    runId: string,
  ) => Promise<readonly CurrentRunInputRecord[]>;
  readonly runtimeWork: () => RuntimeExitWork | undefined;
}

export type ReadExitItems = () => readonly ExitItem[] | undefined;

/** Conversation work by identity. Each session has at most one running turn. */
function readTurns(
  sources: ExitItemSources,
): Map<string, { sessionId: string; runIds: readonly string[] }> {
  const { gate, goals } = sources;
  const turns = new Map<
    string,
    { sessionId: string; runIds: readonly string[] }
  >();
  const add = (id: string, sessionId: string): void => {
    const runId = sources.activeRunId(sessionId);
    turns.set(id, { sessionId, runIds: runId === undefined ? [] : [runId] });
  };
  // Every turn of a goal shares the goal's identity.
  const addGoal = (goalId: string, sessionId: string): void => {
    turns.set(`goal:${goalId}`, {
      sessionId,
      runIds: goals.getOwnedRunIds(goalId),
    });
  };
  const prompts = sources.claimedPrompts();
  for (const { id, sessionId, token } of gate.holds()) {
    const goalId = goals.goalForTurn(token);
    if (goalId !== undefined) addGoal(goalId, sessionId);
    else if (!prompts.has(sessionId)) add(`run:${id}`, sessionId);
  }
  for (const [sessionId, promptId] of prompts)
    add(`prompt:${promptId}`, sessionId);
  for (const { goalId, sessionId } of goals.unfinishedGoals())
    addGoal(goalId, sessionId);
  return turns;
}

/** Whether every runtime fact belongs to something the user will be told about. */
function isAccountedFor(
  work: RuntimeExitWork,
  sessions: ReadonlySet<string>,
  activeRunId: ExitItemSources["activeRunId"],
): boolean {
  const subagents = new Set(work.subagents.map(({ subagentId }) => subagentId));
  // A tool that outlives its run is named only if it is a listed command.
  const commands = new Set(
    work.shellJobs.flatMap(({ background, runId }) =>
      background ? [] : [runId],
    ),
  );
  return (
    !work.strayCleanup &&
    work.runs.every(({ active, contextScopeId, runId, sessionId }) => {
      if (!active && commands.has(runId)) return true;
      return contextScopeId === undefined
        ? sessions.has(sessionId) &&
            (active || activeRunId(sessionId) === runId)
        : subagents.has(contextScopeId);
    })
  );
}

/**
 * Loads what only storage knows, then returns a synchronous reader. Work can
 * start by itself while another workspace is still loading, so everything held
 * in memory is read at the last moment, in the same tick that closes admission.
 *
 * The reader returns undefined when some work cannot be named: reporting only
 * the rest would let consent for it cover something the user never saw.
 */
export async function prepareExitItems(
  sources: ExitItemSources,
): Promise<ReadExitItems> {
  // Queue first: a prompt claimed after this read is recognised as running.
  const queued = await sources.listQueued();
  const steered = new Map<string, readonly string[]>();
  for (const [id, { runIds }] of readTurns(sources))
    steered.set(
      id,
      (await Promise.all(runIds.map(sources.listRunInputs)))
        .flat()
        .flatMap(({ source, sourceId }) =>
          source === "user-steer" ? [sourceId] : [],
        ),
    );
  const absorbed = new Set([...steered.values()].flat());

  return () => {
    const turns = readTurns(sources);
    const work = sources.runtimeWork();
    const sessions = new Set(
      [...turns.values()].map(({ sessionId }) => sessionId),
    );
    // A wake-up spans the whole turn. Once the turn owns its session it is
    // already included, so only an unassigned wake-up makes the check fail.
    if (sources.wakingSessions().some((id) => !sessions.has(id)))
      return undefined;
    if (work && !isAccountedFor(work, sessions, sources.activeRunId))
      return undefined;

    const items: ExitItem[] = [];
    for (const id of turns.keys()) {
      // A queued message handed to this turn is no longer kept. It adds no
      // second run, but consent given before the hand-over must not cover it.
      const latest = steered.get(id)?.at(-1);
      items.push({ id: latest ? `${id}:${latest}` : id, category: "runs" });
    }
    // Subagents outlive the turn that started them, but a goal waits for its own.
    for (const { executionId, goalId } of work?.subagents ?? [])
      if (!goalId || !turns.has(`goal:${goalId}`))
        items.push({
          id: `subagent:${executionId}`,
          category: "backgroundJobs",
        });
    // A foreground command belongs to its run until that run is over.
    const activeRuns = new Set(
      work?.runs.flatMap(({ active, runId }) => (active ? [runId] : [])),
    );
    for (const { background, jobId, runId } of work?.shellJobs ?? [])
      if (background || !runId || !activeRuns.has(runId))
        items.push({ id: `shell:${jobId}`, category: "backgroundJobs" });
    for (const { id } of sources.approvals())
      items.push({ id: `approval:${id}`, category: "interactions" });
    for (const { promptId } of queued)
      if (!turns.has(`prompt:${promptId}`) && !absorbed.has(promptId))
        items.push({ id: `prompt:${promptId}`, category: "queued" });
    return items;
  };
}
