import { lookup } from "node:dns/promises";
import { Agent as HttpAgent, request as httpRequest } from "node:http";
import { BlockList } from "node:net";
import { networkInterfaces } from "node:os";
import {
  createShutdownOptions,
  matchRecordedProcess,
  withinShutdown,
} from "ohbaby-agent";
import { lstat } from "node:fs/promises";
import { FilePidFile } from "./pid-file.js";
import type { SharedServiceStatus } from "./shared-service.js";
import {
  QUIT_FIRST,
  inspectInstallationRecords,
  type InspectInstallationRecordsOptions,
  type InstallationCheck,
  type InstallationRecords,
  type MatchProcess,
} from "./startup-records.js";
import { JsonDaemonStateFile, readMatchingCleanup } from "./state-file.js";
import { resolveDaemonScope, type ResolveDaemonScopeOptions } from "./scope.js";
import { daemonAuthHeader } from "../../auth/token.js";
import type { DaemonPidRecord, DaemonState } from "./types.js";

interface DaemonIdentity {
  readonly pid: number;
  readonly token: string;
}

export interface StopDaemonResult {
  readonly processExit: "confirmed" | "not-running" | "unconfirmed";
  readonly cleanup: "confirmed" | "unconfirmed" | "unknown";
  readonly target?: DaemonIdentity;
  readonly rejection?: readonly string[];
  readonly requestAccepted?: boolean;
  readonly reason?: string;
  readonly cancelled?: boolean;
}

export interface StopDaemonFromStateOptions extends ResolveDaemonScopeOptions {
  /**
   * Uses authenticated idle-only shutdown, bound to the caller's inspection.
   * With a confirmation from inspectDaemonForUpgrade, it only stops a verified
   * shared service whose connections and work are still the ones seen then.
   */
  readonly idleTarget?: DaemonIdentity & { readonly confirmation?: string };
  /** Only interactive manual stops may consent to interrupt work. */
  readonly confirm?: (
    impact: Omit<SharedServiceStatus, "confirmation" | "packageVersion">,
  ) => Promise<boolean>;
  readonly onStopping?: () => void;
  readonly timeoutMs?: number;
  readonly pollMs?: number;
  readonly kill?: (pid: number, signal: NodeJS.Signals) => unknown;
  readonly observeProcess?: (pid: number) => "alive" | "dead" | "unknown";
  readonly matchProcess?: MatchProcess;
  readonly requestShutdown?: (
    state: DaemonState,
    signal: AbortSignal,
  ) => Promise<void>;
}

function observeProcess(pid: number): "alive" | "dead" | "unknown" {
  if (!Number.isInteger(pid) || pid <= 0) return "unknown";
  try {
    process.kill(pid, 0);
    return "alive";
  } catch (error) {
    return typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ESRCH"
      ? "dead"
      : "unknown";
  }
}

async function readIdentity<T>(
  path: string,
  read: () => Promise<T | undefined>,
): Promise<T | undefined> {
  const record = await read();
  if (record !== undefined) return record;
  try {
    await lstat(path);
  } catch (error) {
    if (
      typeof error === "object" &&
      error !== null &&
      "code" in error &&
      error.code === "ENOENT"
    )
      return undefined;
    throw error;
  }
  throw new Error(`Could not validate daemon identity file ${path}`);
}

interface DaemonIdentityFiles {
  readonly state?: DaemonState;
  readonly lock?: DaemonPidRecord;
  readonly statePath: string;
  readonly pidFile: FilePidFile;
}

async function readDaemonIdentity(
  options: ResolveDaemonScopeOptions,
): Promise<DaemonIdentityFiles> {
  const scope = await resolveDaemonScope(options);
  const readFiles = async (
    statePath: string,
    pidPath: string,
  ): Promise<DaemonIdentityFiles> => {
    const pidFile = new FilePidFile(pidPath);
    const state = await readIdentity(statePath, () =>
      new JsonDaemonStateFile(statePath).read(),
    );
    const lock = await readIdentity(pidPath, () => pidFile.read());
    return { state, lock, statePath, pidFile };
  };
  const global = await readFiles(scope.stateFilePath, scope.pidFilePath);
  return global.state || global.lock
    ? global
    : readFiles(scope.legacyStateFilePath, scope.legacyPidFilePath);
}

function matchesIdentity(
  record: DaemonPidRecord | DaemonIdentity | undefined,
  target: DaemonIdentity,
): boolean {
  return record?.pid === target.pid && record.token === target.token;
}

/**
 * The daemon writes its final state before releasing the PID lock. Once the
 * lock is gone, its historical PID may belong to another process.
 */
function exitedWithoutLock(
  state: DaemonState,
  lock: DaemonPidRecord | undefined,
): boolean {
  return !lock && (state.status === "stopped" || state.status === "crashed");
}

/** A PID lock alone does not identify the process listening on the old port. */
async function matchOwner(
  state: DaemonState,
  lock: DaemonPidRecord | undefined,
  matchProcess: MatchProcess,
): Promise<"same" | "gone" | "unverified"> {
  if (
    !state.pid ||
    (state.startToken &&
      lock?.startToken &&
      lock.startToken !== state.startToken)
  )
    return "unverified";
  return matchProcess({
    pid: state.pid,
    startToken: lock?.startToken ?? state.startToken,
  });
}

class ShutdownRefusedError extends Error {
  constructor(readonly reasons: readonly string[]) {
    super(reasons.join(" "));
  }
}

// Both the global HTTP agent and global fetch can be configured to use a proxy.
const localShutdownAgent = new HttpAgent({ proxyEnv: {} });

async function localDaemonAddress(host: string): Promise<string> {
  const unbracketed = host.replace(/^\[(.*)\]$/u, "$1");
  if (unbracketed === "0.0.0.0") return "127.0.0.1";
  if (unbracketed === "::") return "::1";

  const { address, family } = await lookup(unbracketed);
  const local = new BlockList();
  local.addSubnet("127.0.0.0", 8);
  local.addAddress("::1", "ipv6");
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      local.addAddress(
        entry.address,
        entry.family === "IPv6" ? "ipv6" : "ipv4",
      );
    }
  }
  if (!local.check(address, family === 6 ? "ipv6" : "ipv4"))
    throw new Error("The daemon address is not on this machine.");
  return address;
}

function postLocalRequest({
  authToken,
  hostname,
  port,
  path,
  body,
  signal,
}: {
  readonly authToken: string;
  readonly hostname: string;
  readonly port: number;
  readonly path: string;
  readonly body: string;
  readonly signal: AbortSignal;
}): Promise<{ readonly status: number; readonly body?: string }> {
  return new Promise((resolve, reject) => {
    let conflictReceived = false;
    const request = httpRequest(
      {
        agent: localShutdownAgent,
        hostname,
        port,
        path,
        method: "POST",
        headers: {
          authorization: daemonAuthHeader(authToken),
          "content-type": "application/json",
          "content-length": Buffer.byteLength(body),
        },
        signal,
      },
      (response) => {
        const status = response.statusCode ?? 0;
        const finish = (): void => {
          resolve({ status });
        };
        response.once("error", finish);
        if (status !== 409 && path !== "/api/service/status") {
          response.resume();
          finish();
          return;
        }
        conflictReceived = status === 409;
        const limit = 64 * 1024;
        let result = "";
        response.setEncoding("utf8");
        response.on("data", (chunk: string) => {
          result += chunk.slice(0, limit - result.length);
        });
        response.once("end", () => {
          resolve({ status, body: result });
        });
        response.once("close", finish);
      },
    );
    request.once("error", (error) => {
      if (conflictReceived) resolve({ status: 409 });
      else reject(error);
    });
    request.end(body);
  });
}

async function requestService(
  state: DaemonState,
  target: DaemonIdentity,
  signal: AbortSignal,
  path: "/api/shutdown/idle" | "/api/service/stop" | "/api/service/status",
  extra?: { mode: "manual" | "maintenance" | "update"; confirmation?: string },
): Promise<string | undefined> {
  if (!state.host || !state.port || !state.authToken)
    throw new Error("Daemon authentication identity is unavailable");
  let hostname: string;
  try {
    hostname = await localDaemonAddress(state.host);
  } catch {
    throw new ShutdownRefusedError([
      "Could not verify that the daemon is listening on a local address.",
    ]);
  }
  signal.throwIfAborted();
  const response = await postLocalRequest({
    hostname,
    authToken: state.authToken,
    port: state.port,
    path,
    body: JSON.stringify({ pidToken: target.token, ...extra }),
    signal,
  });
  if (response.status === 404 && path === "/api/shutdown/idle")
    throw new ShutdownRefusedError([
      "The running daemon does not support idle shutdown. Confirm its tasks are finished, run ohbaby serve stop, then try again.",
    ]);
  if (response.status === 409) {
    let body: unknown;
    try {
      body = JSON.parse(response.body ?? "");
    } catch {
      // The conflict status is definitive even if its reasons are unavailable.
    }
    const reasons =
      body &&
      typeof body === "object" &&
      "reasons" in body &&
      Array.isArray(body.reasons)
        ? body.reasons.filter(
            (reason): reason is string => typeof reason === "string",
          )
        : [];
    throw new ShutdownRefusedError([
      "The daemon declined to stop. Check the service and try again.",
      ...reasons,
    ]);
  }
  if (response.status < 200 || response.status >= 300)
    throw new Error(
      `Daemon service request failed: HTTP ${String(response.status)}`,
    );
  return response.body;
}

async function readServiceStatus(
  state: DaemonState,
  target: DaemonIdentity,
  timeoutMs = 5000,
  // "update" also reports work owned by other processes.
  mode?: "update",
): Promise<SharedServiceStatus> {
  const body = await requestService(
    state,
    target,
    AbortSignal.timeout(timeoutMs),
    "/api/service/status",
    mode && { mode },
  );
  const status = JSON.parse(body ?? "null") as SharedServiceStatus | null;
  if (
    !status ||
    typeof status.desktop !== "boolean" ||
    typeof status.foreground !== "boolean" ||
    !Number.isSafeInteger(status.web) ||
    status.web < 0 ||
    !Number.isSafeInteger(status.tui) ||
    status.tui < 0 ||
    typeof status.confirmation !== "string" ||
    !status.confirmation ||
    !Array.isArray(status.reasons) ||
    !status.reasons.every((reason) => typeof reason === "string")
  ) {
    throw new Error(
      "Could not verify daemon activity. Leave the service running and retry.",
    );
  }
  return status;
}

async function requestShutdown(
  state: DaemonState,
  signal: AbortSignal,
): Promise<void> {
  if (!state.host || !state.port || !state.authToken)
    throw new Error("Daemon authentication identity is unavailable");
  const response = await fetch(
    `http://${state.host}:${String(state.port)}/api/shutdown`,
    {
      method: "POST",
      headers: { authorization: `Bearer ${state.authToken}` },
      signal,
    },
  );
  if (!response.ok)
    throw new Error(
      `Daemon shutdown request failed: HTTP ${String(response.status)}`,
    );
}

export type DaemonMaintenanceStatus =
  | { readonly kind: "empty" }
  | {
      readonly kind: "running";
      readonly target: DaemonIdentity;
      readonly desktop: boolean;
    }
  | { readonly kind: "stopped"; readonly target: DaemonIdentity }
  | { readonly kind: "blocked"; readonly reason: string };

/** Reads identity and cleanup records without opening the workspace database. */
export async function inspectDaemonForMaintenance(
  options: ResolveDaemonScopeOptions & { readonly matchProcess?: MatchProcess },
): Promise<DaemonMaintenanceStatus> {
  const blocked = (reason: string): DaemonMaintenanceStatus => ({
    kind: "blocked",
    reason,
  });
  try {
    const { state, lock, statePath, pidFile } =
      await readDaemonIdentity(options);
    if (!state && !lock) return { kind: "empty" };
    if (
      !state?.pid ||
      !Number.isSafeInteger(state.pid) ||
      state.pid <= 0 ||
      !state.pidToken?.trim()
    )
      return blocked(
        "The daemon lock or state exists without a verifiable identity.",
      );
    const target = { pid: state.pid, token: state.pidToken };
    if (lock && !matchesIdentity(lock, target))
      return blocked("The daemon state and process lock do not match.");
    const liveness = exitedWithoutLock(state, lock)
      ? "dead"
      : observeProcess(target.pid);
    if (liveness === "unknown")
      return blocked(`Could not verify daemon process ${String(target.pid)}.`);
    if (liveness === "alive") {
      if (!lock || state.status !== "running")
        return blocked(
          "The daemon is starting, stopping, or has an unverifiable process lock. Try again after it settles.",
        );
      if (
        (await matchOwner(
          state,
          lock,
          options.matchProcess ?? matchRecordedProcess,
        )) !== "same"
      )
        return blocked(QUIT_FIRST);
      const desktop = state.shared
        ? (await readServiceStatus(state, target)).desktop
        : state.desktop === true;
      return { kind: "running", target, desktop };
    }
    const cleanup = await readMatchingCleanup(statePath, target);
    if (cleanup?.status !== "confirmed") {
      const details = cleanup?.errors.join(" ");
      return blocked(
        `Cleanup for daemon process ${String(target.pid)} could not be confirmed.${details ? ` ${details}` : ""}`,
      );
    }
    const current = await pidFile.read();
    if (lock ? !matchesIdentity(current, target) : current !== undefined)
      return blocked("The daemon process lock changed during inspection.");
    return { kind: "stopped", target };
  } catch (error) {
    return blocked(error instanceof Error ? error.message : String(error));
  }
}

export type DaemonUpgradeStatus =
  | (Pick<InstallationCheck, "fingerprint" | "reason"> & {
      readonly kind: "clear" | "notice" | "risk";
      /** The service whose exit was verified, when the records name one. */
      readonly target?: DaemonIdentity;
    })
  | {
      readonly kind: "running";
      readonly fingerprint: string;
      readonly target: DaemonIdentity;
      readonly service: SharedServiceStatus;
    }
  | { readonly kind: "blocked"; readonly reason: string };

interface InspectDaemonForUpgradeOptions
  extends
    ResolveDaemonScopeOptions,
    Pick<InspectInstallationRecordsOptions, "waitMs" | "onWaiting"> {
  readonly matchProcess?: MatchProcess;
}

const SEVERITY: readonly InstallationRecords["kind"][] = [
  "clear",
  "notice",
  "risk",
  "running",
  "blocked",
];

/**
 * Upgrades check old cleanup reports separately from a manual stop or uninstall.
 */
export async function inspectDaemonForUpgrade({
  matchProcess = matchRecordedProcess,
  onWaiting,
  waitMs,
  ...scopeOptions
}: InspectDaemonForUpgradeOptions = {}): Promise<DaemonUpgradeStatus> {
  try {
    const scope = await resolveDaemonScope(scopeOptions);
    const inspect = (
      pidPath: string,
      statePath: string,
    ): Promise<InstallationRecords> =>
      inspectInstallationRecords({
        matchProcess,
        onWaiting,
        pidPath,
        statePath,
        waitMs,
      });
    let found = await inspect(scope.pidFilePath, scope.stateFilePath);
    let { fingerprint } = found;
    if (
      found.kind !== "blocked" &&
      !found.records.lock &&
      !found.records.state
    ) {
      // Services used to keep their records in the project.
      const legacy = await inspect(
        scope.legacyPidFilePath,
        scope.legacyStateFilePath,
      );
      fingerprint += legacy.fingerprint;
      if (SEVERITY.indexOf(legacy.kind) > SEVERITY.indexOf(found.kind))
        found = legacy;
    }
    const { kind, reason, records } = found;
    if (kind === "blocked") return { kind, reason: reason ?? QUIT_FIRST };
    const { state } = records;
    const target =
      state?.pid && state.pidToken
        ? { pid: state.pid, token: state.pidToken }
        : undefined;
    if (kind !== "running") return { kind, reason, fingerprint, target };
    if (!state?.shared || !target)
      return {
        kind: "blocked",
        reason: `An older ohbaby service is still running. ${QUIT_FIRST}`,
      };
    try {
      const service = await readServiceStatus(
        state,
        target,
        undefined,
        "update",
      );
      return { kind, fingerprint, target, service };
    } catch (error) {
      const detail =
        error instanceof ShutdownRefusedError
          ? error.message
          : "The running ohbaby service did not report its status.";
      return { kind: "blocked", reason: `${detail} ${QUIT_FIRST}` };
    }
  } catch (error) {
    return {
      kind: "blocked",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}

async function observeDaemonStop(
  options: StopDaemonFromStateOptions,
  deadlineAt: number,
  files: DaemonIdentityFiles,
  confirmation?: string,
): Promise<StopDaemonResult> {
  const observe = options.observeProcess ?? observeProcess;
  const failure = (
    reason: string,
    target?: StopDaemonResult["target"],
  ): StopDaemonResult => ({
    processExit: "unconfirmed",
    cleanup: "unknown",
    reason,
    ...(target ? { target } : {}),
  });
  try {
    const { state, lock, statePath, pidFile } = files;
    if (
      options.idleTarget &&
      (state?.pid !== options.idleTarget.pid ||
        state.pidToken !== options.idleTarget.token)
    )
      return failure(
        "Daemon identity changed before the idle shutdown request.",
      );
    if (!state?.pid || !state.pidToken) {
      if (lock && observe(lock.pid) !== "dead")
        return failure(
          "Daemon identity is missing while its pid lock may still be live",
        );
      if (state?.pid && observe(state.pid) !== "dead")
        return failure("Daemon state lacks a verifiable pid token");
      return { processExit: "not-running", cleanup: "unknown" };
    }
    const target = { pid: state.pid, token: state.pidToken };
    const confirmed = async (
      requestAccepted: boolean,
    ): Promise<StopDaemonResult> => {
      const cleanup = await readMatchingCleanup(statePath, target);
      const reason = cleanup?.errors.join("; ");
      return {
        processExit: "confirmed",
        cleanup: cleanup?.status ?? "unknown",
        target,
        ...(options.idleTarget && requestAccepted ? { requestAccepted } : {}),
        ...(reason ? { reason } : {}),
      };
    };
    const initial = exitedWithoutLock(state, lock)
      ? "dead"
      : observe(target.pid);
    if (initial === "unknown")
      return failure("Process liveness could not be verified", target);
    if (initial === "dead") {
      if (lock && (lock.pid !== target.pid || lock.token !== target.token))
        return failure("Daemon pid lock identity changed", target);
      return { processExit: "not-running", cleanup: "unknown", target };
    }
    if (!matchesIdentity(lock, target))
      return failure(
        "Refusing to stop daemon: state does not match the live pid lock",
        target,
      );
    // Neither an idle check nor manual consent authorizes a replacement PID.
    const bound = options.idleTarget?.confirmation;
    const owner = await matchOwner(
      state,
      lock,
      options.matchProcess ?? matchRecordedProcess,
    );
    if ((bound !== undefined && !state.shared) || owner !== "same")
      return failure(QUIT_FIRST, target);
    // Recheck the lock immediately before the only shutdown request. Production
    // uses authenticated HTTP, so a recycled unrelated PID is never signalled.
    const current = await pidFile.read();
    if (
      !matchesIdentity(current, target) ||
      current?.startToken !== lock?.startToken
    )
      return failure(
        "Daemon pid lock identity changed before shutdown",
        target,
      );
    if (Date.now() >= deadlineAt)
      return failure(
        "Shutdown observation deadline exceeded before request",
        target,
      );
    let requestError: string | undefined;
    try {
      const signal = AbortSignal.timeout(Math.max(1, deadlineAt - Date.now()));
      if (state.shared)
        await requestService(
          state,
          target,
          signal,
          "/api/service/stop",
          options.idleTarget
            ? { mode: "maintenance", confirmation: bound }
            : { mode: "manual", confirmation },
        );
      else if (options.idleTarget)
        await requestService(
          state,
          options.idleTarget,
          signal,
          "/api/shutdown/idle",
        );
      else if (options.kill) options.kill(target.pid, "SIGTERM");
      else await (options.requestShutdown ?? requestShutdown)(state, signal);
      options.onStopping?.();
    } catch (error) {
      if (error instanceof ShutdownRefusedError) {
        return {
          ...failure(error.message, target),
          rejection: error.reasons,
        };
      }
      requestError = error instanceof Error ? error.message : String(error);
    }
    while (Date.now() < deadlineAt) {
      const liveness = observe(target.pid);
      if (liveness === "dead")
        return await confirmed(requestError === undefined);
      if (liveness === "unknown")
        return failure("Process liveness could not be verified", target);
      const currentLock = await pidFile.read();
      if (
        currentLock &&
        (currentLock.pid !== target.pid || currentLock.token !== target.token)
      )
        return failure(
          "Daemon identity changed while awaiting the original process",
          target,
        );
      await new Promise<void>((resolve) =>
        setTimeout(
          resolve,
          Math.min(options.pollMs ?? 25, Math.max(0, deadlineAt - Date.now())),
        ),
      );
    }
    return failure(
      requestError ??
        "Original daemon process exit was not confirmed before the observation deadline",
      target,
    );
  } catch (error) {
    return failure(error instanceof Error ? error.message : String(error));
  }
}

export async function stopDaemonFromState(
  options: StopDaemonFromStateOptions = {},
): Promise<StopDaemonResult> {
  try {
    const files = await readDaemonIdentity(options);
    const { state, lock } = files;
    // Check before sending credentials, and again after a possible user prompt.
    if (
      !options.idleTarget &&
      state?.pid &&
      state.pidToken &&
      (state.startToken || lock?.startToken || (state.shared && lock)) &&
      (!lock ||
        matchesIdentity(lock, { pid: state.pid, token: state.pidToken }))
    ) {
      const owner = await matchOwner(
        state,
        lock,
        options.matchProcess ?? matchRecordedProcess,
      );
      if (owner !== "same")
        return {
          processExit: owner === "gone" ? "not-running" : "unconfirmed",
          cleanup: "unknown",
          target: { pid: state.pid, token: state.pidToken },
          ...(owner === "unverified" ? { reason: QUIT_FIRST } : {}),
        };
    }
    let confirmation: string | undefined;
    if (
      !options.idleTarget &&
      state?.shared &&
      state.pid &&
      state.pidToken &&
      state.status === "running" &&
      matchesIdentity(lock, { pid: state.pid, token: state.pidToken }) &&
      (options.observeProcess ?? observeProcess)(state.pid) === "alive"
    ) {
      const status = await readServiceStatus(
        state,
        { pid: state.pid, token: state.pidToken },
        options.timeoutMs,
      );
      const { desktop, foreground, web, tui, reasons } = status;
      if (desktop || tui > 0 || reasons.length > 0) {
        if (
          !(await options.confirm?.({ desktop, foreground, web, tui, reasons }))
        ) {
          return {
            processExit: "unconfirmed",
            cleanup: "unknown",
            cancelled: true,
            reason: "Stop cancelled. The service is still running.",
          };
        }
        confirmation = status.confirmation;
      }
    }
    // Time spent waiting for a human must not consume the shutdown deadline.
    const shutdown = createShutdownOptions(options.timeoutMs ?? 12_000);
    return await withinShutdown(shutdown, "daemon observation", () =>
      observeDaemonStop(options, shutdown.deadlineAt, files, confirmation),
    );
  } catch (error) {
    return {
      processExit: "unconfirmed",
      cleanup: "unknown",
      reason: error instanceof Error ? error.message : String(error),
    };
  }
}
