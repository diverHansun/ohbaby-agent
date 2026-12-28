"use strict";
const { join } = require("node:path");
const { readFile, writeFile, rm } = require("node:fs/promises");
const semver = require("semver");
const {
  detectCli,
  exactVersion,
  probeCli,
  syncCli,
} = require("./cli-sync.cjs");

const pendingFile = (dir) => join(dir, "update-pending.json");

async function previousUpdate(dir, current, detect = probeCli) {
  const path = pendingFile(dir);
  let record;
  try {
    record = JSON.parse(await readFile(path, "utf8"));
  } catch {
    return;
  }
  // npm may still be replacing files after a timeout. Defer the CLI check
  // to the next launch instead of encouraging a second concurrent install.
  if (
    record?.cli === "timeout" &&
    Number.isSafeInteger(record.pid) &&
    record.pid > 0
  ) {
    try {
      process.kill(record.pid, 0);
      return;
    } catch (error) {
      if (error.code !== "ESRCH") return;
    }
    // Windows may close the .cmd launcher with Electron while npm is still
    // writing. Skip the automatic restart's check, then verify on next launch.
    if (process.platform === "win32" && record.target === current) {
      await writeFile(path, JSON.stringify({ ...record, pid: undefined }));
      return;
    }
  }
  let notice;
  if (exactVersion(record?.target)) {
    if (semver.lt(current, record.target)) notice = "retry";
    else if (
      [
        "updated",
        "failed",
        "timeout",
        "probe-timeout",
        "unreadable",
        "app-only",
      ].includes(record.cli)
    ) {
      const cli = await detect();
      // A slow launch is not evidence the user uninstalled the CLI. Keep the
      // pending check until we know whether the terminal actually needs help.
      if (cli === "probe-timeout") return;
      if (cli?.version && semver.lt(cli.version, current)) notice = "cli";
    }
  }
  await rm(path, { force: true });
  return notice;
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
  detect = detectCli,
  sync = syncCli,
  requiresMove = () => false,
}) {
  let state = { status: "idle", currentVersion };
  // What the window last asked the user to accept: either ending the observed
  // connections or the exact service records. Good for one attempt.
  let approval,
    downloaded,
    recovery,
    synced,
    committing = false;
  // Our service has exited and taken the main window with it.
  let detached = false;
  // The stop made by this app did not end cleanly.
  let unclean = false;
  let installTimer;
  let allowQuit = false;
  updater.autoDownload = false;
  updater.autoInstallOnAppQuit = false;

  function publish(status, fields = {}) {
    state = { currentVersion, status, ...fields };
    if (recovery) {
      state.recovery = true;
      // The check may finish before the recovery renderer first subscribes.
      if (status === "error") state.reason = recovery;
    }
    if (detached) state.detached = true;
    if (synced === "updated") state.cliUpdated = true;
    changed(state);
  }
  function ready(fields = {}) {
    publish("ready", { version: downloaded, ...fields });
  }
  function failedInstall(detail, error) {
    clearTimeout(installTimer);
    installTimer = undefined;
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
      const cli = await detect().catch(() => null);
      publish("available", {
        version,
        message: recovery,
        cliVersion:
          cli && semver.lt(cli.version, version) ? cli.version : undefined,
      });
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
    // The older CLI would judge the same records again without the user.
    return { fingerprint, appOnly: ask || !!approved?.fingerprint };
  }

  async function install(confirm = false) {
    if (committing || confirm !== !!approval || !canInstall()) return;
    if (state.status === "available") {
      if (requiresMove()) {
        publish("error", {
          notice: "move",
        });
        return;
      }
      const version = state.version;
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
      if (background) return;
    }
    if (state.status !== "ready" || !canInstall()) return;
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
      // Once per run: after a timeout npm may still be writing, and a retry
      // must not start a second one beside it.
      if (!target.appOnly)
        synced ??= await sync(downloaded, join(dir, "cli-update.log")).catch(
          () => "failed",
        );
      const result = synced ?? "app-only";
      const cli = typeof result === "string" ? result : result.status;
      const pid = cli === "timeout" ? result.pid : undefined;
      // Syncing can take minutes. Look once more right before the hand-off.
      const last = await examine(0);
      if (last.kind === "blocked") {
        blocked(last.reason);
        return;
      }
      if (last.fingerprint !== target.fingerprint) {
        ready({ notice: "recordsChanged" });
        return;
      }
      await writeFile(
        pendingFile(dir),
        JSON.stringify({ target: downloaded, cli, pid }),
        { mode: 0o600 },
      );
      // Squirrel still needs this process to serve the ZIP and verify it.
      installTimer = setTimeout(
        () => failedInstall("installerTimeout"),
        300_000,
      );
      installTimer.unref();
      updater.quitAndInstall(true, true);
    } catch (error) {
      failedInstall(installTimer ? "installerError" : "prepareError", error);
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
module.exports = { createUpdates, previousUpdate };
