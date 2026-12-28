import { join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { resolveOhbabyHome } from "ohbaby-agent";
import type {
  DaemonUpgradeStatus,
  inspectDaemonForMaintenance,
  inspectDaemonForUpgrade,
  stopDaemonFromState,
} from "ohbaby-server";

import type { InstallMethod } from "../install/install-method.js";
import { findWindowsInstallBlockers } from "./windows-processes.js";

export interface InstallPreflightOptions {
  readonly installMethod: InstallMethod;
  readonly platform?: NodeJS.Platform;
  readonly env?: Readonly<NodeJS.ProcessEnv>;
}

export interface UpgradeReviewOptions
  extends
    Pick<InstallPreflightOptions, "env" | "platform">,
    Pick<
      NonNullable<Parameters<typeof inspectDaemonForUpgrade>[0]>,
      "waitMs" | "onWaiting"
    > {}

export type InstallableDaemon = Exclude<
  DaemonUpgradeStatus,
  { readonly kind: "blocked" }
>;

export interface UpgradePreflightOptions extends InstallPreflightOptions {
  /** What the user, or the rules for an unattended update, agreed to. */
  readonly approved: InstallableDaemon;
}

interface Refused {
  readonly ok: false;
  readonly reasons: readonly string[];
  readonly stoppedDaemon?: boolean;
}

export type UpgradePreflight =
  | { readonly ok: true; readonly stoppedDaemon: boolean }
  | Refused;

export type UpgradeReview =
  | Refused
  | {
      readonly ok: true;
      readonly daemon: InstallableDaemon;
      /** Shown with the update question. Unattended updates stop here instead. */
      readonly warnings: readonly string[];
      /** Only an explicit yes will do. */
      readonly needsYes: boolean;
    };

export interface UpgradePreflightRuntime {
  readonly resolveOhbabyHome: typeof resolveOhbabyHome;
  readonly inspectDaemonForMaintenance: typeof inspectDaemonForMaintenance;
  readonly inspectDaemonForUpgrade: typeof inspectDaemonForUpgrade;
  readonly stopDaemonFromState: typeof stopDaemonFromState;
}

function refuse(...reasons: readonly string[]): Refused {
  return { ok: false, reasons: reasons.map(stripVTControlCharacters) };
}

function serviceLogs(
  env: Readonly<NodeJS.ProcessEnv>,
  { resolveOhbabyHome }: Pick<UpgradePreflightRuntime, "resolveOhbabyHome">,
): string | undefined {
  try {
    const configured = env.OHBABY_LOG_DIR?.trim();
    return join(
      configured
        ? configured
        : join(resolveOhbabyHome({ environment: env }), "logs"),
      "serve",
    );
  } catch {
    return undefined;
  }
}

async function findInstallBlocker(
  {
    installMethod,
    platform = process.platform,
    env = process.env,
  }: InstallPreflightOptions,
  daemonPid: number | undefined,
): Promise<string | undefined> {
  if (platform !== "win32" || installMethod.kind !== "npm") return undefined;
  try {
    const pids = await findWindowsInstallBlockers(
      env,
      daemonPid,
      installMethod.prefix,
    );
    return pids.length
      ? `Close other ohbaby processes before continuing (PID ${pids.join(", ")}).`
      : undefined;
  } catch (error) {
    return `Could not check for other ohbaby processes: ${error instanceof Error ? error.message : String(error)}`;
  }
}

function plural(count: number, noun: string): string {
  return `${String(count)} ${noun}${count === 1 ? "" : "s"}`;
}

/** Reads what an update would run into. Nothing is stopped or changed. */
export async function reviewUpgrade(
  {
    env = process.env,
    onWaiting,
    platform = process.platform,
    waitMs,
  }: UpgradeReviewOptions,
  runtime: Pick<
    UpgradePreflightRuntime,
    "inspectDaemonForUpgrade" | "resolveOhbabyHome"
  >,
): Promise<UpgradeReview> {
  const daemon = await runtime.inspectDaemonForUpgrade({
    environment: env,
    onWaiting,
    waitMs,
  });
  const logs = serviceLogs(env, runtime);
  const logLines = logs === undefined ? [] : [`Service logs: ${logs}`];
  if (daemon.kind === "blocked") return refuse(daemon.reason, ...logLines);
  if (daemon.kind === "clear")
    return { ok: true, daemon, warnings: [], needsYes: false };
  if (daemon.kind !== "running") {
    const needsYes = daemon.kind === "risk";
    return {
      ok: true,
      daemon,
      needsYes,
      warnings: [
        `${daemon.reason ?? ""} Tasks may still be running, and updating will not stop them.`.trim(),
        ...(needsYes
          ? ["Check for running tasks before you continue.", ...logLines]
          : []),
      ],
    };
  }

  const { desktop, foreground, reasons, tui, web } = daemon.service;
  if (desktop)
    return refuse(
      `The ohbaby desktop app is running. ${platform === "darwin" ? "Quit it with Command+Q (closing its window is not enough)" : "Quit it"} and try again. To update, you can also use Settings > About in the app.`,
    );
  if (reasons.length)
    return refuse(
      "The ohbaby service still has unfinished work. Save your work, finish tasks and close terminals before retrying. Use ohbaby serve stop only to stop the whole service for all clients.",
      ...reasons,
    );
  const effects = [
    ...(foreground ? ["end the foreground ohbaby serve command"] : []),
    ...(web ? [`disconnect ${plural(web, "Web client")}`] : []),
    ...(tui ? [`disconnect ${plural(tui, "remote TUI")}`] : []),
  ];
  return {
    ok: true,
    daemon,
    needsYes: effects.length > 0,
    warnings: effects.length
      ? [
          `Updating will ${effects.join(" and ")}. You will need to run ohbaby serve again afterwards.`,
        ]
      : [],
  };
}

function isUnchanged(
  current: DaemonUpgradeStatus,
  approved: InstallableDaemon,
): boolean {
  if (
    current.kind === "blocked" ||
    current.fingerprint !== approved.fingerprint
  )
    return false;
  if (current.kind !== "running" || approved.kind !== "running")
    return current.kind === approved.kind;
  return current.service.confirmation === approved.service.confirmation;
}

/** Runs right before the installer and acts only on what was approved. */
export async function runUpgradePreflight(
  { approved, ...options }: UpgradePreflightOptions,
  runtime: Pick<
    UpgradePreflightRuntime,
    "inspectDaemonForUpgrade" | "resolveOhbabyHome" | "stopDaemonFromState"
  >,
): Promise<UpgradePreflight> {
  const { env = process.env } = options;
  const inspect = (): Promise<DaemonUpgradeStatus> =>
    runtime.inspectDaemonForUpgrade({ environment: env });
  const changed = refuse(
    "The ohbaby service changed during the check. Nothing was installed. Run ohbaby update again.",
  );

  const initial = await inspect();
  if (initial.kind === "blocked") return refuse(initial.reason);
  if (!isUnchanged(initial, approved)) return changed;
  const running = approved.kind === "running" ? approved : undefined;
  const blocker = await findInstallBlocker(options, running?.target.pid);
  if (blocker) return refuse(blocker);
  if (!running) {
    const final = await inspect();
    if (final.kind === "blocked") return refuse(final.reason);
    return isUnchanged(final, approved)
      ? { ok: true, stoppedDaemon: false }
      : changed;
  }

  const { target, service } = running;
  const stop = await runtime.stopDaemonFromState({
    environment: env,
    idleTarget: { ...target, confirmation: service.confirmation },
  });
  if (stop.rejection) return refuse(...stop.rejection);
  const stoppedDaemon = stop.requestAccepted === true;
  // A problem that this very stop caused never turns into an old one that can
  // be waved through. The next run may ask about it.
  const final = await inspect();
  if (
    stop.processExit === "unconfirmed" ||
    final.kind !== "clear" ||
    final.target?.pid !== target.pid ||
    final.target.token !== target.token
  ) {
    const logs = serviceLogs(env, runtime);
    return {
      ...refuse(
        stop.processExit === "unconfirmed"
          ? `Could not confirm that the ohbaby service exited. ${stop.reason ?? ""}`.trim()
          : "The ohbaby service stopped, but its cleanup could not be confirmed.",
        "Nothing was installed. Check for running tasks, then run ohbaby update again.",
        ...(logs === undefined ? [] : [`Service logs: ${logs}`]),
      ),
      stoppedDaemon,
    };
  }
  return { ok: true, stoppedDaemon };
}

/** Uninstalling keeps its own rules. It inherits no consent from an update. */
export async function runUninstallPreflight(
  options: InstallPreflightOptions,
  runtime: Pick<
    UpgradePreflightRuntime,
    "inspectDaemonForMaintenance" | "resolveOhbabyHome" | "stopDaemonFromState"
  >,
): Promise<UpgradePreflight> {
  const { env = process.env } = options;
  const scope = { environment: env };
  const initial = await runtime.inspectDaemonForMaintenance(scope);
  const unsafeDaemon = (reason: string): Refused => {
    const logs = serviceLogs(env, runtime);
    return logs === undefined
      ? refuse(reason)
      : refuse(
          reason,
          `Check the logs in ${logs}. If the daemon can start, run ohbaby serve and stop it normally before trying again.`,
        );
  };

  if (initial.kind === "blocked") return unsafeDaemon(initial.reason);
  if (initial.kind === "running" && initial.desktop)
    return refuse(
      "The ohbaby desktop app is running. Quit it before uninstalling the CLI.",
    );

  const blocker = await findInstallBlocker(
    options,
    initial.kind === "running" ? initial.target.pid : undefined,
  );
  if (blocker) return refuse(blocker);

  let stoppedDaemon = false;
  if (initial.kind === "running") {
    const stop = await runtime.stopDaemonFromState({
      ...scope,
      idleTarget: initial.target,
    });
    if (stop.rejection) return refuse(...stop.rejection);
    // When it exited before our request, the final inspection still requires
    // a cleanup report for the same instance.
    if (
      stop.processExit !== "not-running" &&
      (stop.processExit !== "confirmed" || stop.cleanup !== "confirmed")
    )
      return unsafeDaemon(
        stop.reason ?? "Daemon exit and cleanup could not both be confirmed.",
      );
    stoppedDaemon = stop.requestAccepted === true;
  }

  const final = await runtime.inspectDaemonForMaintenance(scope);
  if (final.kind === "blocked") return unsafeDaemon(final.reason);
  if (
    initial.kind === "empty"
      ? final.kind !== "empty"
      : final.kind !== "stopped" ||
        final.target.pid !== initial.target.pid ||
        final.target.token !== initial.target.token
  )
    return refuse(
      "The daemon changed during the check. Keep it stopped and try again.",
    );
  return { ok: true, stoppedDaemon };
}
