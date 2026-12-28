import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import type { ProcessMatch, RecordedProcess } from "ohbaby-agent";
import type {
  DaemonPidRecord,
  DaemonShutdownReport,
  DaemonState,
} from "./types.js";

// One reading of daemon.pid and daemon-state.json for the CLI, the service and
// the desktop. The desktop main process loads this file on its own: directly
// from source in development, from dist when packaged. Keep it free of runtime
// imports beyond node: and of TypeScript syntax that Node cannot strip.

const PUBLICATION_DELAY_MS = 25;
const POLL_MS = 50;
const RECHECK_MS = 1_000;
const EXIT_WAIT_LIMIT_MS = 12_000;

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

function damagedRecord(fileName: string): DaemonStartupError {
  return new DaemonStartupError(
    "record",
    `The ohbaby startup record ${fileName} is unreadable, damaged or incomplete.`,
    { fileName },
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

export function parseShutdownReport(
  raw: string,
): DaemonShutdownReport | undefined {
  const { pid, pidToken, recordedAt, cleanup } =
    parseObject<DaemonShutdownReport>(raw);
  if (
    !isPid(pid) ||
    !isText(pidToken) ||
    typeof recordedAt !== "number" ||
    !Number.isFinite(recordedAt) ||
    (cleanup?.status !== "confirmed" && cleanup?.status !== "unconfirmed") ||
    !Array.isArray(cleanup.errors) ||
    !cleanup.errors.every((error) => typeof error === "string")
  ) {
    return undefined;
  }
  return {
    pid,
    pidToken,
    recordedAt,
    cleanup: { status: cleanup.status, errors: cleanup.errors },
  };
}

export function shutdownReportPath(statePath: string): string {
  return join(dirname(statePath), "daemon-shutdown.json");
}

export function legacyShutdownReportPath(
  statePath: string,
  token: string,
): string {
  return `${statePath}.shutdown-${encodeURIComponent(token)}.json`;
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

function recordLabel(path: string): string {
  const name = basename(path);
  // Older releases used the private instance token in the report filename.
  return name.startsWith("daemon-state.json.shutdown-")
    ? "daemon-state.json.shutdown-*.json"
    : name;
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
      const fileName = recordLabel(path);
      if (!denied) throw damagedRecord(fileName);
      throw new DaemonStartupError(
        "record",
        `Permission denied while reading the ohbaby startup record ${fileName}.`,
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
        recheckAt: performance.now() + RECHECK_MS,
        seen: JSON.stringify(found.records),
      };
    }
    await pause(POLL_MS, options.signal);
  }
}

export interface InstallationCheck {
  /**
   * - `clear`: no record stands in the way.
   * - `notice`: the last service exited without a cleanup report.
   * - `risk`: an earlier exit is unresolved, so a person has to agree first.
   * - `blocked`: a service may still run, or a record cannot be trusted.
   */
  readonly kind: "clear" | "notice" | "risk" | "blocked";
  /** Only for comparing two checks. A hash, so it reveals no record contents. */
  readonly fingerprint: string;
  /** For people. Carries no record contents either. */
  readonly reason?: string;
}

/** The same check for callers that may go on to stop a verified service. */
export interface InstallationRecords extends Omit<InstallationCheck, "kind"> {
  readonly kind: InstallationCheck["kind"] | "running";
  readonly records: StartupRecords;
}

export interface InspectInstallationRecordsOptions extends Pick<
  InspectDaemonOptions,
  "pidPath" | "statePath" | "matchProcess"
> {
  /** Longest wait for a service that is already exiting. At most 12 seconds. */
  readonly waitMs?: number;
  readonly onWaiting?: () => void;
}

interface RecordedRun extends RecordedProcess {
  readonly token: string;
}

function recordedRuns({ lock, state }: StartupRecords): RecordedRun[] {
  if (!state) return lock ? [lock] : [];
  const { pid, pidToken, startToken } = state;
  // The oldest records could omit the PID after a finished stop, never more.
  if (pid === undefined && !lock) return [];
  if (pid === undefined || !pidToken) throw damagedRecord("daemon-state.json");
  const run = { pid, startToken, token: pidToken };
  if (!lock) return [run];
  if (lock.token !== pidToken) return [lock, run];
  if (
    lock.pid !== pid ||
    (lock.startToken && startToken && lock.startToken !== startToken)
  )
    throw identityConflict(lock.pid);
  return [{ ...run, startToken: lock.startToken ?? startToken }];
}

/** "exited" requires proof for every recorded run, not just for one of them. */
async function judgeRuns(
  { lock, state }: StartupRecords,
  runs: readonly RecordedRun[],
  matchProcess: MatchProcess,
  signal?: AbortSignal,
): Promise<"exited" | "running" | "finishing"> {
  for (const run of runs) {
    const match = await matchProcess(run, { signal });
    if (signal?.aborted)
      throw run.startToken ? stillBusy(run.pid) : identityConflict(run.pid);
    if (match === "gone") continue;
    if (state && runs.length === 1) {
      if (match === "same" && state.status !== "running") return "finishing";
      if (match === "same" && lock) return "running";
      // An older service that finished may still be exiting under this PID.
      if (state.status === "stopped" && !lock && !run.startToken)
        return "finishing";
    } else if (match === "same" && run === lock) throw stillBusy(run.pid);
    throw identityConflict(run.pid);
  }
  return "exited";
}

function stillBusy(pid: number): DaemonStartupError {
  return new DaemonStartupError(
    "timeout",
    `The ohbaby service is still starting or shutting down (process ${String(pid)}).`,
    { pid },
  );
}

/** A finishing service publishes its next status and releases its own lock. */
function isSameRun(before: StartupRecords, after: StartupRecords): boolean {
  return (
    before.state !== undefined &&
    before.state.pid === after.state?.pid &&
    before.state.pidToken === after.state?.pidToken &&
    before.state.startToken === after.state?.startToken &&
    (!after.lock || JSON.stringify(after.lock) === JSON.stringify(before.lock))
  );
}

async function readReports(
  statePath: string,
  runs: readonly RecordedRun[],
): Promise<readonly (DaemonShutdownReport | undefined)[]> {
  const read = async (
    path: string,
    token?: string,
  ): Promise<DaemonShutdownReport | undefined> => {
    const report = await readRecord(path, parseShutdownReport);
    if (
      report &&
      ((token && report.pidToken !== token) ||
        runs.some(
          (run) => run.token === report.pidToken && run.pid !== report.pid,
        ))
    )
      throw damagedRecord(recordLabel(path));
    return report;
  };
  const reports = [await read(shutdownReportPath(statePath))];
  for (const { token } of runs)
    reports.push(await read(legacyShutdownReportPath(statePath, token), token));
  return reports;
}

/** Every recorded run has exited. What is known about its cleanup? */
function judgeCleanup(
  { lock, state }: StartupRecords,
  runs: readonly RecordedRun[],
  reports: readonly (DaemonShutdownReport | undefined)[],
): Pick<InstallationCheck, "kind" | "reason"> {
  const run = state && runs.length === 1 ? runs[0] : undefined;
  const own = run && reports.find((report) => report?.pidToken === run.token);
  if (own?.cleanup.status === "confirmed") return { kind: "clear" };
  const recorded = lock !== undefined || state !== undefined;
  if (own || (!recorded && reports[0]?.cleanup.status === "unconfirmed"))
    return {
      kind: "risk",
      reason:
        "When ohbaby last exited, it could not confirm that cleanup finished.",
    };
  if (!recorded) return { kind: "clear" };
  if (reports.some((report) => report?.cleanup.status === "unconfirmed"))
    return {
      kind: "risk",
      reason:
        "The last ohbaby service exited without a cleanup report. An earlier one could not confirm that its cleanup finished.",
    };
  if (
    !state ||
    runs.length > 1 ||
    state.status === "crashed" ||
    state.status === "stopping"
  )
    return {
      kind: "risk",
      reason:
        "The last ohbaby service ended abnormally, so its cleanup could not be confirmed.",
    };
  return {
    kind: "notice",
    reason: "The last ohbaby service exited without a cleanup report.",
  };
}

export const QUIT_FIRST =
  "Save your work and quit the original ohbaby app, or press Ctrl+C in the terminal running ohbaby serve. Then try again.";

const BLOCKED_GUIDANCE: Record<DaemonStartupReason, string> = {
  identity: QUIT_FIRST,
  record:
    "Try again in a moment. If it keeps failing, keep the file for diagnosis. Do not delete or share it.",
  timeout: "Try again in a moment.",
};

/**
 * Reads the records of one directory for an install decision. It never contacts
 * a service, opens the database or changes a file.
 */
export async function inspectInstallationRecords({
  matchProcess,
  onWaiting,
  pidPath,
  statePath,
  waitMs = 0,
}: InspectInstallationRecordsOptions): Promise<InstallationRecords> {
  const deadline = performance.now() + Math.min(waitMs, EXIT_WAIT_LIMIT_MS);
  const paths = { pidPath, statePath };
  let records: StartupRecords = {};
  const conclude = (
    result: Pick<InstallationRecords, "kind" | "reason">,
    reports: readonly unknown[] = [],
  ): InstallationRecords => ({
    ...result,
    records,
    fingerprint: createHash("sha256")
      .update(JSON.stringify([records.lock, records.state, ...reports]))
      .digest("hex"),
  });
  try {
    records = await readStartupRecords(paths);
    for (let waiting = false; ; ) {
      const runs = recordedRuns(records);
      const phase = await judgeRuns(
        records,
        runs,
        matchProcess,
        waiting
          ? AbortSignal.timeout(
              Math.max(1, Math.ceil(deadline - performance.now())),
            )
          : undefined,
      );
      if (phase === "finishing") {
        const { pid, startToken } = runs[0];
        if (performance.now() >= deadline)
          throw startToken ? stillBusy(pid) : identityConflict(pid);
        if (!waiting) onWaiting?.();
        waiting = true;
        const recheckAt = Math.min(deadline, performance.now() + RECHECK_MS);
        do await pause(POLL_MS);
        while (performance.now() < recheckAt && isProcessPresent(pid));
      }
      // Only what is on disk after the exit counts as the final word.
      const current = await readStartupRecords(paths);
      const unchanged = JSON.stringify(current) === JSON.stringify(records);
      if (!unchanged && !isSameRun(records, current))
        throw new DaemonStartupError(
          "timeout",
          "The ohbaby service changed during the check.",
        );
      records = current;
      if (!unchanged || phase === "finishing") continue;
      if (phase === "running") return conclude({ kind: "running" });
      const reports = await readReports(statePath, runs);
      return conclude(judgeCleanup(records, runs, reports), reports);
    }
  } catch (error) {
    return conclude({
      kind: "blocked",
      reason:
        error instanceof DaemonStartupError
          ? `${error.message} ${BLOCKED_GUIDANCE[error.startupReason]}`
          : "Could not check whether ohbaby is still running. Try again in a moment.",
    });
  }
}

/** Whether the records under `home` allow replacing the installed files. */
export async function inspectInstallation({
  home,
  matchProcess,
  waitMs,
}: {
  readonly home: string;
  readonly matchProcess: MatchProcess;
  readonly waitMs?: number;
}): Promise<InstallationCheck> {
  const { fingerprint, kind, reason } = await inspectInstallationRecords({
    matchProcess,
    pidPath: join(home, "server", "daemon.pid"),
    statePath: join(home, "server", "daemon-state.json"),
    waitMs,
  });
  if (kind === "running")
    return {
      kind: "blocked",
      fingerprint,
      reason: `The ohbaby service is still running. ${QUIT_FIRST}`,
    };
  return { kind, fingerprint, ...(reason ? { reason } : {}) };
}
