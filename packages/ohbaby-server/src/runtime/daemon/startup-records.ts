import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ProcessMatch, RecordedProcess } from "ohbaby-agent";
import type { DaemonPidRecord, DaemonState } from "./types.js";

// One reading of daemon.pid and daemon-state.json for the CLI, the service and
// the desktop. The desktop main process loads this file on its own: directly
// from source in development, from dist when packaged. Keep it free of runtime
// imports beyond node: and of TypeScript syntax that Node cannot strip.

const PUBLICATION_DELAY_MS = 25;
const POLL_MS = 50;

export type DaemonStartupReason = "identity" | "record" | "timeout";

/** A failure the user can clear and retry. Never carries record contents. */
export class DaemonStartupError extends Error {
  readonly startupReason: DaemonStartupReason;
  readonly pid?: number;
  readonly fileName?: string;

  constructor(
    startupReason: DaemonStartupReason,
    message: string,
    details: { readonly pid?: number; readonly fileName?: string } = {},
  ) {
    super(message);
    this.name = "DaemonStartupError";
    this.startupReason = startupReason;
    this.pid = details.pid;
    this.fileName = details.fileName;
  }
}

export function identityConflict(pid: number): DaemonStartupError {
  return new DaemonStartupError(
    "identity",
    `Cannot verify whether the previous ohbaby service has exited (process ${String(pid)}).`,
    { pid },
  );
}

export type MatchProcess = (
  process: RecordedProcess,
  options?: { readonly signal?: AbortSignal },
) => Promise<ProcessMatch>;

export interface StartupRecords {
  readonly lock?: DaemonPidRecord;
  readonly state?: DaemonState;
}

/** The caller's own child, once it has reported ready over its private pipe. */
export interface LaunchedDaemon {
  readonly pid: number;
  readonly token: string;
  isRunning(): boolean;
}

export interface InspectDaemonOptions {
  readonly pidPath: string;
  readonly statePath: string;
  readonly matchProcess: MatchProcess;
  readonly launched?: LaunchedDaemon;
  readonly signal?: AbortSignal;
}

export type DaemonInspection =
  /** Every recorded run has exited, so a start may compete for the lock. */
  | { readonly kind: "vacant"; readonly records: StartupRecords }
  /** The recorded service is running and its process is verified. */
  | {
      readonly kind: "ready";
      readonly records: StartupRecords;
      readonly state: DaemonState;
    }
  /** A verified process is still starting up or shutting down. */
  | {
      readonly kind: "busy";
      readonly records: StartupRecords;
      readonly pid: number;
    };

function errorCode(error: unknown): string | undefined {
  return error instanceof Error &&
    "code" in error &&
    typeof error.code === "string"
    ? error.code
    : undefined;
}

function isPid(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value <= 2_147_483_647
  );
}

function isText(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/** JSON.parse quotes its input when it fails, and records hold credentials. */
function parseObject<T>(raw: string): Partial<T> {
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    // Reported below without the original error.
  }
  if (typeof value !== "object" || value === null)
    throw new Error("The daemon record is not a JSON object.");
  return value;
}

export function parsePidRecord(raw: string): DaemonPidRecord | undefined {
  let parsed: Partial<DaemonPidRecord>;
  try {
    parsed = parseObject<DaemonPidRecord>(raw);
  } catch {
    return undefined;
  }
  if (
    !isPid(parsed.pid) ||
    (parsed.startToken !== undefined && !isText(parsed.startToken)) ||
    typeof parsed.startedAt !== "number" ||
    !Number.isFinite(parsed.startedAt) ||
    !isText(parsed.token)
  ) {
    return undefined;
  }
  return {
    pid: parsed.pid,
    startedAt: parsed.startedAt,
    token: parsed.token,
    ...(isText(parsed.startToken) ? { startToken: parsed.startToken } : {}),
  };
}

export function parseDaemonState(raw: string): DaemonState | undefined {
  const parsed = parseObject<DaemonState>(raw);
  if (
    parsed.status !== "running" &&
    parsed.status !== "stopping" &&
    parsed.status !== "stopped" &&
    parsed.status !== "crashed"
  ) {
    return undefined;
  }
  // A malformed value must not become an absent field on an older record.
  if (
    typeof parsed.updatedAt !== "number" ||
    !Number.isFinite(parsed.updatedAt) ||
    (parsed.pid !== undefined && !isPid(parsed.pid)) ||
    (parsed.pidToken !== undefined && !isText(parsed.pidToken)) ||
    (parsed.startToken !== undefined && !isText(parsed.startToken))
  ) {
    return undefined;
  }
  if (
    parsed.status === "running" &&
    (typeof parsed.pid !== "number" ||
      typeof parsed.host !== "string" ||
      parsed.host.length === 0 ||
      !Number.isInteger(parsed.port) ||
      typeof parsed.authToken !== "string" ||
      parsed.authToken.length === 0)
  ) {
    return undefined;
  }

  return {
    ...(parsed.shared === true ? { shared: true } : {}),
    ...(parsed.desktop === true ? { desktop: true } : {}),
    ...(typeof parsed.authToken === "string"
      ? { authToken: parsed.authToken }
      : {}),
    ...(typeof parsed.error === "string" ? { error: parsed.error } : {}),
    ...(typeof parsed.host === "string" ? { host: parsed.host } : {}),
    ...(typeof parsed.idleSince === "number"
      ? { idleSince: parsed.idleSince }
      : {}),
    ...(typeof parsed.packageVersion === "string"
      ? { packageVersion: parsed.packageVersion }
      : {}),
    ...(typeof parsed.pid === "number" ? { pid: parsed.pid } : {}),
    ...(typeof parsed.pidToken === "string"
      ? { pidToken: parsed.pidToken }
      : {}),
    ...(typeof parsed.port === "number" ? { port: parsed.port } : {}),
    ...(typeof parsed.scopeRoot === "string" && parsed.scopeRoot.length > 0
      ? { scopeRoot: parsed.scopeRoot }
      : {}),
    ...(isText(parsed.startToken) ? { startToken: parsed.startToken } : {}),
    ...(typeof parsed.startedAt === "number"
      ? { startedAt: parsed.startedAt }
      : {}),
    status: parsed.status,
    updatedAt: parsed.updatedAt,
  };
}

function hasFinished(state: DaemonState): boolean {
  return state.status === "stopped" || state.status === "crashed";
}

/** Startup decides on the PID, so a record that lost it is damaged. */
function parseStartupState(raw: string): DaemonState | undefined {
  const state = parseDaemonState(raw);
  if (!state) return undefined;
  const { pid, port, status } = state;
  if (pid === undefined ? !hasFinished(state) : !isPid(pid)) return undefined;
  if (status === "running" && (!port || port < 1 || port > 65_535))
    return undefined;
  return state;
}

async function pause(ms: number, signal?: AbortSignal): Promise<void> {
  await delay(ms, undefined, { signal }).catch(() => undefined);
  signal?.throwIfAborted();
}

async function readRecord<T>(
  path: string,
  parse: (raw: string) => T | undefined,
  signal?: AbortSignal,
): Promise<T | undefined> {
  for (let retried = false; ; retried = true) {
    let denied = false;
    try {
      const record = parse(await readFile(path, "utf8"));
      if (record) return record;
    } catch (error) {
      const code = errorCode(error);
      if (code === "ENOENT") return undefined;
      denied = code === "EACCES" || code === "EPERM";
    }
    if (retried) {
      const fileName = basename(path);
      throw new DaemonStartupError(
        "record",
        denied
          ? `Permission denied while reading the ohbaby startup record ${fileName}.`
          : `The ohbaby startup record ${fileName} is unreadable, damaged or incomplete.`,
        { fileName },
      );
    }
    // The lock is created empty and then filled. Windows also denies reads
    // briefly while a file is being removed or replaced.
    await pause(PUBLICATION_DELAY_MS, signal);
  }
}

export function readStateForStartup(
  path: string,
  signal?: AbortSignal,
): Promise<DaemonState | undefined> {
  return readRecord(path, parseStartupState, signal);
}

export async function readStartupRecords({
  pidPath,
  statePath,
  signal,
}: Pick<
  InspectDaemonOptions,
  "pidPath" | "statePath" | "signal"
>): Promise<StartupRecords> {
  const lock = await readRecord(pidPath, parsePidRecord, signal);
  const state = await readStateForStartup(statePath, signal);
  return { lock, state };
}

// Used both before competing for the lock and after winning it.
export function previousRunFinished(
  state: DaemonState,
  match: ProcessMatch,
): boolean {
  return (
    match === "gone" ||
    (state.pid === process.pid && hasFinished(state)) ||
    (match === "unverified" && state.status === "stopped" && !state.startToken)
  );
}

async function judge(
  records: StartupRecords,
  { launched, matchProcess, signal }: InspectDaemonOptions,
): Promise<DaemonInspection> {
  const { lock, state } = records;
  const match = async (
    run: RecordedProcess,
    token: string | undefined,
  ): Promise<ProcessMatch> => {
    // Our child told us its token directly, so it needs no system marker.
    if (
      launched?.pid === run.pid &&
      launched.token === token &&
      launched.isRunning()
    )
      return "same";
    const result = await matchProcess(run, { signal });
    signal?.throwIfAborted();
    return result;
  };
  const vacant: DaemonInspection = { kind: "vacant", records };
  const busy = (pid: number): DaemonInspection => ({
    kind: "busy",
    pid,
    records,
  });
  const recorded =
    state?.pid === undefined
      ? undefined
      : { pid: state.pid, startToken: state.startToken, state };

  if (!lock) {
    if (!recorded) return vacant;
    const previous = await match(recorded, recorded.state.pidToken);
    if (previousRunFinished(recorded.state, previous)) return vacant;
    if (previous === "same" && recorded.state.status !== "running")
      return busy(recorded.pid);
    throw identityConflict(recorded.pid);
  }

  const holder = await match(lock, lock.token);
  const sameRun =
    recorded?.pid === lock.pid && recorded.state.pidToken === lock.token;
  if (sameRun && recorded.startToken === lock.startToken) {
    if (holder === "gone") return vacant;
    if (holder === "unverified") throw identityConflict(lock.pid);
    return recorded.state.status === "running"
      ? { kind: "ready", records, state: recorded.state }
      : busy(lock.pid);
  }

  // The records describe two runs. One exited process says nothing about the other.
  const previous = recorded
    ? await match(recorded, recorded.state.pidToken)
    : "gone";
  if (holder === "gone") {
    if (!recorded || previous === "gone") return vacant;
    if (previous === "same" && recorded.state.status !== "running")
      return busy(recorded.pid);
    throw identityConflict(recorded.pid);
  }
  if (holder === "same" && !sameRun) {
    // A new holder has not published its state yet.
    if (
      !recorded ||
      previous === "gone" ||
      (recorded.pid === lock.pid && recorded.startToken !== lock.startToken) ||
      hasFinished(recorded.state) ||
      (previous === "same" && recorded.state.status === "stopping")
    )
      return busy(lock.pid);
    throw identityConflict(recorded.pid);
  }
  throw identityConflict(lock.pid);
}

/**
 * Decides once what the records allow, without contacting the recorded address.
 * Throws a DaemonStartupError when the records cannot be trusted.
 */
export async function inspectDaemon(
  options: InspectDaemonOptions,
): Promise<DaemonInspection> {
  let retried = false;
  for (;;) {
    const records = await readStartupRecords(options);
    try {
      return await judge(records, options);
    } catch (error) {
      if (!(error instanceof DaemonStartupError)) throw error;
      // The two files change one after the other. Believe a conflict only if
      // it survives a second read. Repeated changes cannot authorize a start.
      if (retried) throw error;
      retried = true;
      await pause(PUBLICATION_DELAY_MS, options.signal);
    }
  }
}

export function isProcessPresent(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return errorCode(error) !== "ESRCH";
  }
}

/**
 * Waits for a starting service, or for a stopping one to exit. Resolves to
 * undefined when a start may be attempted. The signal bounds the whole wait.
 */
export async function waitForDaemon(
  options: InspectDaemonOptions,
): Promise<DaemonState | undefined> {
  let waiting:
    | {
        readonly pid: number;
        readonly seen: string;
        readonly recheckAt: number;
      }
    | undefined;
  for (;;) {
    options.signal?.throwIfAborted();
    // Recheck even unchanged files occasionally: a PID may be reassigned
    // between polls. Avoid launching a macOS process query every 50 ms.
    if (
      !waiting ||
      performance.now() >= waiting.recheckAt ||
      !isProcessPresent(waiting.pid) ||
      JSON.stringify(await readStartupRecords(options)) !== waiting.seen
    ) {
      const found = await inspectDaemon(options);
      if (found.kind === "vacant") return undefined;
      if (found.kind === "ready") return found.state;
      waiting = {
        pid: found.pid,
        recheckAt: performance.now() + 1000,
        seen: JSON.stringify(found.records),
      };
    }
    await pause(POLL_MS, options.signal);
  }
}
