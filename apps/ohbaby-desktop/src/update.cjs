"use strict";
const semver = require("semver");
const cliSync = require("./cli-sync.cjs");
const { exactVersion } = cliSync;
const { clearPending, writePending } = require("./pending.cjs");

// What this update may do about the command the user's terminal runs. A CLI we
// could not identify is not the same as having none.
function offer(found, target) {
  if (!found) return {};
  const version = exactVersion(found.version) ? found.version : undefined;
  if (version && !semver.lt(version, target)) return {};
  if (found.kind === "npm") return { status: "npm", version };
  if (found.kind === "script" && version)
    return { status: "linked", version, found };
  return { status: "other", version };
}

// The updater owns the feed, cached download and installer. Only this process
// can choose a target, consume a stop confirmation or hand off to the OS.
function createUpdates({
  updater,
  currentVersion,
  dir,
  changed,
  stop,
  inspect,
  afterStop,
  canInstall,
  detect = cliSync.detectCli,
  prepareCli = cliSync.prepareCli,
  requiresMove = () => false,
}) {
  let state = { status: "idle", currentVersion };
  // What the window last asked the user to accept: either ending the observed
  // connections or the exact service records. Good for one attempt.
  let approval,
    downloaded,
    recovery,
    committing = false;
  // The CLI half of this update. Only a "ready" one is handed over. Replacing
  // the object also retires whatever was still being prepared for the old one.
  let cli = {};
  // Our service has exited and taken the main window with it.
  let detached = false;
  // The stop made by this app did not end cleanly.
  let unclean = false;
  let installTimer;
  let allowQuit = false;
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;

  function useCli(next) {
    if (cli.status === "preparing") cli.control.abort();
    cli = next;
  }
  function limitToApp() {
    if (cli.status && cli.status !== "npm")
      useCli({ status: "skipped", version: cli.version });
  }
  const waitingForCli = () => ["preparing", "failed"].includes(cli.status);

  function publish(status, fields = {}) {
    // The next check decides afresh what to do about the CLI.
    if (status === "idle" || status === "error") useCli({});
    state = {
      ...fields,
      currentVersion,
      status,
      cliStatus: cli.status,
      cliVersion: cli.version,
    };
    if (recovery) {
      state.recovery = true;
      // The check may finish before the recovery renderer first subscribes.
      if (status === "error") state.reason = recovery;
    }
    if (detached) state.detached = true;
    changed(state);
  }
  function ready(fields = {}) {
    // With our service gone, retrying is about getting this App back.
    if (detached) limitToApp();
    publish("ready", { version: downloaded, ...fields });
  }
  async function failedInstall(detail, error) {
    clearTimeout(installTimer);
    installTimer = undefined;
    // Reopening must not race revocation of the old CLI hand-off.
    if (detail !== "prepareError" && cli.status === "ready")
      await revokeLink().catch(() => {});
    publish("error", {
      notice: "installFailed",
      detail,
      // Installer messages can contain URLs, local paths and credentials.
      errorCode:
        typeof error?.code === "string" && /^E[A-Z0-9_]{1,63}$/.test(error.code)
          ? error.code
          : undefined,
      hint: "retryOpen",
      reopen: true,
    });
  }
  // This attempt may not switch the CLI any more, even if the user installs the
  // App by hand later. The target stays, so a reopened old App can say why.
  async function revokeLink() {
    try {
      await writePending(dir, { target: downloaded });
    } catch {
      await clearPending(dir);
    }
  }

  // Runs beside the download while the service keeps working.
  async function prepareLinked(target) {
    const task = {
      ...cli,
      status: "preparing",
      control: new AbortController(),
    };
    cli = task;
    let prepared;
    try {
      prepared = await prepareCli(task.found, target, {
        signal: task.control.signal,
      });
    } catch {
      // Offered again as a retry below.
    }
    if (cli !== task) return;
    cli = { ...task, status: prepared ? "ready" : "failed", prepared };
    publish(state.status, state);
  }
  updater.on("error", (error) => {
    // Check/download also reject their promises. Native macOS installation
    // instead reports signing and staging errors asynchronously.
    if (installTimer) failedInstall("installerError", error);
  });
  updater.on("download-progress", ({ percent }) => {
    if (state.status === "downloading" && Number.isFinite(percent))
      publish("downloading", {
        ...state,
        percent: Math.min(100, Math.max(0, Math.round(percent))),
      });
  });

  async function check(manual = true) {
    if (state.reopen || !["idle", "available", "error"].includes(state.status))
      return;
    const before = state;
    publish("checking", { message: recovery, version: before.version });
    try {
      const result = await updater.checkForUpdates();
      if (!result) throw new Error("Unavailable");
      if (!result.isUpdateAvailable) {
        publish(recovery ? "error" : "idle", {
          notice: recovery ? "noNewer" : manual ? "current" : undefined,
        });
        return;
      }
      const version = result.updateInfo.version;
      if (!exactVersion(version) || !semver.gt(version, currentVersion))
        throw new Error("Invalid version");
      // Recovery only has to get the App running again.
      const found = recovery
        ? null
        : await detect().catch(() => ({ kind: "other" }));
      useCli(offer(found, version));
      publish("available", { version, message: recovery });
    } catch {
      if (manual) publish("error", { notice: "checkFailed", hint: "tryAgain" });
      else publish(before.status, before);
    }
  }

  // Only these answers allow an install. A failed inspection is no evidence
  // that the previous service is gone.
  async function examine(waitMs) {
    const found = await inspect(waitMs).catch(() => undefined);
    return ["clear", "notice", "risk"].includes(found?.kind)
      ? found
      : { kind: "blocked", reason: found?.reason };
  }

  function blocked(reason) {
    // The reason is not translated. Take only a known file name from it.
    const file = /\bdaemon(?:-state|-shutdown)?\.(?:json|pid)\b/.exec(reason);
    if (file)
      ready({
        notice: "startupRecord",
        hint: "startupRecordHelp",
        file: file[0],
        showLogs: true,
      });
    else ready({ notice: "other", showLogs: true });
  }

  // Stops our service and checks its records. Resolves to what may be
  // installed over, or to undefined once the window explains why not.
  async function prepare(approved) {
    const result = await stop(approved?.connections);
    if (result.status === "confirm" && result.confirmation) {
      approval = { connections: result.confirmation };
      ready({ confirmStop: true, message: result.message });
      return;
    }
    if (result.exited) {
      detached = true;
      afterStop();
    } else if (result.status !== "absent") {
      ready({
        message: result.message,
        notice: result.notice ?? (result.message ? undefined : "wait"),
        hint:
          result.hint ?? (result.status === "unclean" ? "tryAgain" : undefined),
      });
      return;
    }
    if (result.status === "unclean") unclean = true;
    // The user is waiting here, so give a service that is still exiting the
    // same time as the CLI does.
    const found = await examine(result.exited ? 0 : 12_000);
    if (found.kind === "blocked") {
      blocked(found.reason);
      return;
    }
    const { kind, fingerprint } = found;
    const ask = unclean || kind !== "clear";
    if (!ask && approved?.fingerprint && approved.fingerprint !== fingerprint) {
      ready({ notice: "recordsChanged" });
      return;
    }
    if (ask && approved?.fingerprint !== fingerprint) {
      approval = { fingerprint };
      // The new App would judge the same records again without the user.
      limitToApp();
      ready({
        confirmUpdate: true,
        notice:
          kind === "notice" && !unclean && !result.exited
            ? "cleanupMissing"
            : "cleanupUnconfirmed",
        showLogs: true,
      });
      return;
    }
    return found;
  }

  async function install(confirm = false) {
    if (committing || confirm !== !!approval || !canInstall()) return;
    if (state.status === "available") {
      // Leaving an unidentified CLI behind takes an explicit appOnly().
      if (cli.status === "other") return;
      if (requiresMove()) {
        publish("error", {
          notice: "move",
        });
        return;
      }
      const version = state.version;
      if (cli.status === "linked") void prepareLinked(version);
      publish("downloading", { version, percent: 0 });
      try {
        await updater.downloadUpdate();
      } catch {
        publish("error", {
          version,
          notice: "downloadFailed",
          hint: "checkConnection",
        });
        return;
      }
      downloaded = version;
      const background = state.background;
      ready();
      // The only chance to go on by itself. After any wait the user restarts.
      if (background) return;
    }
    if (state.status !== "ready" || waitingForCli() || !canInstall()) return;
    const approved = approval;
    approval = undefined;
    committing = true;
    publish("installing", {
      version: downloaded,
      notice: "checkTasks",
    });
    let target;
    try {
      target = await prepare(approved);
      if (!target) return;
    } catch {
      ready({
        notice: "verify",
      });
      return;
    } finally {
      committing = false;
    }

    try {
      publish("installing", {
        version: downloaded,
        notice: process.platform === "linux" ? "password" : "installing",
      });
      // Look once more right before the hand-off.
      const last = await examine(0);
      if (last.kind === "blocked") {
        blocked(last.reason);
        return;
      }
      if (last.fingerprint !== target.fingerprint) {
        ready({ notice: "recordsChanged" });
        return;
      }
      const record = { target: downloaded };
      if (cli.status === "ready") {
        const { version, file, installDir, home, arch, candidateId } =
          cli.prepared;
        record.cli = {
          version,
          file,
          installDir,
          home,
          arch,
          candidateId,
          fingerprint: last.fingerprint,
        };
      }
      await writePending(dir, record);
      // Squirrel still needs this process to serve the ZIP and verify it.
      installTimer = setTimeout(
        () => failedInstall("installerTimeout"),
        300_000,
      );
      installTimer.unref();
      updater.quitAndInstall(true, true);
    } catch (error) {
      await failedInstall(
        installTimer ? "installerError" : "prepareError",
        error,
      );
    }
  }

  return {
    getState: () => state,
    get blocking() {
      return state.status === "installing" && !allowQuit;
    },
    beforeQuitForUpdate() {
      if (!installTimer) return;
      clearTimeout(installTimer);
      installTimer = undefined;
      allowQuit = true;
    },
    check,
    install,
    // The user leaves the CLI out of this update and goes on without it.
    async appOnly() {
      if (committing || approval || !canInstall()) return;
      if (!["available", "ready"].includes(state.status)) return;
      limitToApp();
      await install();
    },
    retryCli() {
      if (state.status !== "ready" || cli.status !== "failed") return;
      void prepareLinked(downloaded);
      ready();
    },
    // Closing the window. The download and the CLI may finish behind it.
    cancel() {
      if (state.status === "downloading" && !state.background)
        publish("downloading", { ...state, background: true });
      if (approval) {
        approval = undefined;
        ready();
      }
    },
    recover(message) {
      recovery = message;
      return check();
    },
  };
}
module.exports = { createUpdates };
