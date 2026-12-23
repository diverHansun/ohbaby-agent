import {
  SESSION_OCCUPIED_ERROR_CODE,
  SESSION_OCCUPIED_MESSAGE,
  type UiEvent,
} from "ohbaby-sdk";

export class SessionOccupiedError extends Error {
  readonly code = SESSION_OCCUPIED_ERROR_CODE;
  constructor() {
    super(SESSION_OCCUPIED_MESSAGE);
    this.name = "SessionOccupiedError";
  }
}

interface Claim {
  readonly clientId: string;
  /** The operation itself is the work, e.g. a compaction. */
  readonly long: boolean;
  readonly settled: Promise<void>;
  released: boolean;
}

interface SessionState {
  /** The last client whose operation was accepted. It only excludes others while busy. */
  owner?: string;
  goalActive: boolean;
  readonly claims: Set<Claim>;
  readonly interactions: Set<string>;
  readonly prompts: Set<string>;
  readonly runs: Set<string>;
  publishedHolder?: string;
}

const PENDING_PROMPTS = new Set(["queued", "starting", "running"]);

function isBusy(state: SessionState): boolean {
  return (
    state.goalActive ||
    state.prompts.size > 0 ||
    state.runs.size > 0 ||
    state.interactions.size > 0 ||
    [...state.claims].some((claim) => claim.long && !claim.released)
  );
}

/** Claims come first: a run can start before its submission is acknowledged. */
function holderOf(state: SessionState): string | undefined {
  if (!isBusy(state)) return undefined;
  return (
    [...state.claims].find((claim) => !claim.released)?.clientId ?? state.owner
  );
}

/** Which client may operate a session that still has work in this daemon. */
export class SessionOwnership {
  private readonly sessions = new Map<string, SessionState>();

  constructor(private readonly onHolderChanged?: (sessionId: string) => void) {}

  isOccupiedFor(clientId: string, sessionId: string): boolean {
    const state = this.sessions.get(sessionId);
    const holder = state && holderOf(state);
    return holder !== undefined && holder !== clientId;
  }

  assertAvailable(clientId: string, sessionId: string): void {
    if (this.isOccupiedFor(clientId, sessionId))
      throw new SessionOccupiedError();
  }

  /**
   * Runs one operation. Ownership moves only if it is accepted, so requests from
   * different clients are decided in turn and a rejected one leaves no trace.
   */
  async operate<T>(
    clientId: string,
    sessionId: string,
    run: () => Promise<T>,
    options: {
      readonly long?: boolean;
      /** For operations that report a refusal in their result. */
      readonly accepted?: (result: T) => boolean;
    } = {},
  ): Promise<T> {
    let state: SessionState;
    for (;;) {
      // An idle entry may be dropped and replaced while this request waits.
      state = this.state(sessionId);
      if (isBusy(state) && state.owner && state.owner !== clientId)
        throw new SessionOccupiedError();
      const other = [...state.claims].find(
        (claim) =>
          claim.clientId !== clientId && !(claim.long && claim.released),
      );
      if (!other) break;
      if (other.long) throw new SessionOccupiedError();
      await other.settled;
    }
    const wasBusy = isBusy(state);
    let settle!: () => void;
    const claim: Claim = {
      clientId,
      long: options.long === true,
      settled: new Promise((resolve) => {
        settle = resolve;
      }),
      released: false,
    };
    state.claims.add(claim);
    this.publish(sessionId, state);
    let accepted = false;
    try {
      const result = await run();
      accepted = options.accepted?.(result) ?? true;
      return result;
    } finally {
      state.claims.delete(claim);
      // An unknown outcome may still have started work; it belongs to its sender.
      if (!claim.released && (accepted || (!wasBusy && isBusy(state))))
        state.owner = clientId;
      this.publish(sessionId, state);
      settle();
    }
  }

  /** The client left. Its work continues for whoever operates next. */
  release(clientId: string): void {
    for (const [sessionId, state] of [...this.sessions]) {
      for (const claim of state.claims)
        if (claim.clientId === clientId) claim.released = true;
      if (state.owner === clientId) state.owner = undefined;
      this.publish(sessionId, state);
    }
  }

  setInteraction(
    sessionId: string,
    interactionId: string,
    pending: boolean,
  ): void {
    this.track(sessionId, "interactions", interactionId, pending);
  }

  observe(event: UiEvent): void {
    switch (event.type) {
      case "prompt.submitted":
      case "prompt.updated": {
        const { prompt } = event;
        this.track(
          prompt.sessionId,
          "prompts",
          prompt.promptId,
          PENDING_PROMPTS.has(prompt.status) && prompt.rewoundAt === undefined,
        );
        return;
      }
      case "run.updated": {
        const { run } = event;
        this.track(
          run.sessionId,
          "runs",
          run.id,
          run.endedAt === undefined &&
            (run.status.kind === "running" ||
              run.status.kind === "waiting-for-permission"),
        );
        return;
      }
      case "run.interrupted":
        this.track(event.sessionId, "runs", event.runId, false);
        return;
      case "goal.updated": {
        const active = event.goal?.status === "active";
        if (!active && !this.sessions.has(event.sessionId)) return;
        const state = this.state(event.sessionId);
        state.goalActive = active;
        this.publish(event.sessionId, state);
        return;
      }
      default:
        return;
    }
  }

  clear(): void {
    this.sessions.clear();
  }

  private state(sessionId: string): SessionState {
    let state = this.sessions.get(sessionId);
    if (!state) {
      state = {
        goalActive: false,
        claims: new Set(),
        interactions: new Set(),
        prompts: new Set(),
        runs: new Set(),
      };
      this.sessions.set(sessionId, state);
    }
    return state;
  }

  private track(
    sessionId: string,
    kind: "interactions" | "prompts" | "runs",
    id: string,
    pending: boolean,
  ): void {
    if (!pending && !this.sessions.has(sessionId)) return;
    const state = this.state(sessionId);
    if (pending) state[kind].add(id);
    else state[kind].delete(id);
    this.publish(sessionId, state);
  }

  private publish(sessionId: string, state: SessionState): void {
    const holder = holderOf(state);
    if (holder !== state.publishedHolder) {
      state.publishedHolder = holder;
      this.onHolderChanged?.(sessionId);
    }
    if (!state.owner && state.claims.size === 0 && !isBusy(state))
      this.sessions.delete(sessionId);
  }
}
