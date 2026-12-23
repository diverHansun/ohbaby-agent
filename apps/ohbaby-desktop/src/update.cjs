"use strict";
const { join } = require("node:path");
const { readFile, writeFile, rm } = require("node:fs/promises");
const semver = require("semver");
const { detectCli, exactVersion, syncCli } = require("./cli-sync.cjs");

const pendingFile = (dir) => join(dir, "update-pending.json");

async function previousUpdate(dir, current, detect = detectCli) {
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
  }
  await rm(path, { force: true });
  if (!exactVersion(record?.target)) return;
  if (semver.lt(current, record.target)) return "retry";
  if (["updated", "failed", "timeout"].includes(record.cli)) {
    const cli = await detect();
    if (cli && semver.lt(cli.version, current)) return "cli";
  }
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
  let background = false;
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
  function failedInstall() {
    clearTimeout(installTimer);
    installTimer = undefined;
    publish("error", {
      message: "Installation failed. Reopen ohbaby to try again.",
      reopen: true,
    });
  }
  updater.on("error", () => {
    // Check/download also reject their promises. Native macOS installation
    // instead reports signing and staging errors asynchronously.
    if (installTimer) failedInstall();
  });
  updater.on("download-progress", ({ percent }) => {
    if (state.status === "downloading" && Number.isFinite(percent))
      publish("downloading", {
        version: state.version,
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
          message: recovery
            ? "No newer version is available yet."
            : manual
              ? "You’re up to date."
              : undefined,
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
      if (manual)
        publish("error", { message: "Couldn’t check for updates. Try again." });
      else publish(before.status, before);
    }
  }

  async function install(confirm = false) {
    if (committing || confirm !== !!confirmation || !canInstall()) return;
    if (state.status === "available") {
      if (requiresMove()) {
        publish("error", {
          message: "Move ohbaby to Applications before updating.",
        });
        return;
      }
      const version = state.version;
      background = false;
      publish("downloading", { version, percent: 0 });
      try {
        await updater.downloadUpdate();
      } catch {
        publish("error", {
          version,
          message: "Download failed. Check your connection and try again.",
        });
        return;
      }
      downloaded = version;
      ready();
      if (background) return;
    }
    if (state.status !== "ready" || !canInstall()) return;
    const approval = confirmation;
    confirmation = undefined;
    committing = true;
    publish("installing", {
      version: downloaded,
      message: "Checking for active tasks…",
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
          message: "The service did not exit. Reopen ohbaby to retry.",
        });
        return;
      }
      if (
        result.status !== "stopped" &&
        !(result.status === "unclean" && result.exited)
      ) {
        ready({
          message:
            result.message ||
            "Wait for active tasks to finish and close open terminals, then try again.",
        });
        return;
      }
    } catch {
      ready({
        message: "Couldn’t verify that the service is idle. Try again.",
      });
      return;
    } finally {
      committing = false;
    }

    try {
      afterStop();
      publish("installing", {
        version: downloaded,
        message:
          process.platform === "linux"
            ? "You may be asked for your password."
            : "Installing…",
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
      installTimer = setTimeout(failedInstall, 300_000);
      installTimer.unref();
      updater.quitAndInstall(true, true);
    } catch {
      failedInstall();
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
      if (state.status === "downloading") background = true;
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
