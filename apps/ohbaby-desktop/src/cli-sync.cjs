"use strict";
const { constants, closeSync, openSync } = require("node:fs");
const { access, realpath, stat } = require("node:fs/promises");
const { delimiter, isAbsolute, join, sep } = require("node:path");
const spawn = require("cross-spawn");
const semver = require("semver");

function exactVersion(value) {
  return (
    typeof value === "string" &&
    /^[0-9][0-9A-Za-z.+-]*$/.test(value) &&
    !!semver.valid(value)
  );
}

function environment() {
  const env = {
    ...process.env,
    OHBABY_NO_MODIFY_PATH: "1",
    OHBABY_NO_UPDATE_CHECK: "1",
  };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.OHBABY_DESKTOP;
  delete env.OHBABY_DESKTOP_KEY;
  return env;
}

async function findCommand(path) {
  const names =
    process.platform === "win32" ? ["ohbaby.exe", "ohbaby.cmd"] : ["ohbaby"];
  const self = await realpath(process.execPath);
  const runtime =
    process.resourcesPath && join(process.resourcesPath, "runtime") + sep;
  for (const dir of path.split(delimiter).filter(isAbsolute)) {
    for (const name of names) {
      const file = join(dir, name);
      try {
        await access(file, constants.X_OK);
        if (!(await stat(file)).isFile()) continue;
        const target = await realpath(file);
        if (target !== self && !(runtime && target.startsWith(runtime)))
          return file;
      } catch {
        /* Not an executable on this PATH. */
      }
    }
  }
}

// A broken first launcher does not authorize us to update a different installation.
async function detectCli(path = process.env.PATH || "", timeout = 3500) {
  const file = await findCommand(path);
  if (!file) return null;
  return new Promise((resolve) => {
    const child = spawn(file, ["--version"], {
      windowsHide: true,
      env: environment(),
      stdio: ["ignore", "pipe", "ignore"],
    });
    let text = "";
    function abort() {
      child.stdout?.destroy();
      child.kill("SIGKILL");
      resolve(null);
    }
    const timer = setTimeout(abort, timeout);
    child.stdout?.setEncoding("utf8").on("data", (chunk) => {
      text += chunk;
      if (text.length > 512) abort();
    });
    child.once("error", () => {
      clearTimeout(timer);
      resolve(null);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      const version = text.trim();
      resolve(code === 0 && exactVersion(version) ? { file, version } : null);
    });
  }).catch(() => null);
}

async function syncCli(
  target,
  log,
  { detect = detectCli, timeout = 300000 } = {},
) {
  if (!exactVersion(target)) throw new Error("Invalid update version.");
  const cli = await detect();
  if (!cli || !semver.lt(cli.version, target)) return "skipped";
  // npm can outlive Electron on timeout. Never leave it writing to a dead pipe.
  const fd = openSync(log, "a", 0o600);
  try {
    const child = spawn(cli.file, ["update", target, "-y"], {
      env: environment(),
      windowsHide: true,
      detached: true,
      stdio: ["ignore", fd, fd],
    });
    child.unref();
    return await new Promise((resolve) => {
      const timer = setTimeout(
        () => resolve({ status: "timeout", pid: child.pid }),
        timeout,
      );
      const finish = (code) => {
        clearTimeout(timer);
        resolve(code === 0 ? "updated" : "failed");
      };
      child.once("error", () => finish(null));
      child.once("exit", finish);
    });
  } finally {
    closeSync(fd);
  }
}
module.exports = { detectCli, syncCli, exactVersion };
