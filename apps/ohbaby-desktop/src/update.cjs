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
      ["updated", "failed", "timeout", "probe-timeout", "unreadable"].includes(
        record.cli,
      )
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
  afterStop,
  canInstall,
  detect = detectCli,
  sync = syncCli,
  requiresMove = () => false,
}) {
  let state = { status: "idle", currentVersion };
  let confirmation,
    downloaded,
    recovery,
    committing = false;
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

  async function install(confirm = false) {
    if (committing || confirm !== !!confirmation || !canInstall()) return;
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
    const approval = confirmation;
    confirmation = undefined;
    committing = true;
    publish("installing", {
      version: downloaded,
      notice: "checkTasks",
    });
    try {
      const result = await stop(approval);
      if (result.status === "confirm" && result.confirmation) {
        confirmation = result.confirmation;
        ready({ confirmStop: true, message: result.message });
        return;
      }
      if (result.status === "unclean" && !result.exited) {
        publish("error", {
          reopen: true,
          notice: "notExited",
          hint: "retryOpen",
        });
        return;
      }
      if (
        result.status !== "stopped" &&
        !(result.status === "unclean" && result.exited)
      ) {
        ready({
          message: result.message,
          notice: result.notice ?? (result.message ? undefined : "wait"),
        });
        return;
      }
    } catch {
      ready({
        notice: "verify",
      });
      return;
    } finally {
      committing = false;
    }

    try {
      afterStop();
      publish("installing", {
        version: downloaded,
        notice: process.platform === "linux" ? "password" : "installing",
      });
      const result = await sync(downloaded, join(dir, "cli-update.log")).catch(
        () => "failed",
      );
      const cli = typeof result === "string" ? result : result.status;
      const pid = cli === "timeout" ? result.pid : undefined;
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
      if (confirmation) {
        confirmation = undefined;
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
