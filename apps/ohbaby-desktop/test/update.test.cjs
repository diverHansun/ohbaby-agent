"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const {
  mkdtempSync,
  rmSync,
  writeFileSync,
  readFileSync,
  existsSync,
} = require("node:fs");
const { tmpdir } = require("node:os");
const { join, delimiter } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { createUpdates, previousUpdate } = require("../src/update.cjs");
const { detectCli, syncCli } = require("../src/cli-sync.cjs");

function fixture(t, options = {}) {
  const dir = mkdtempSync(join(tmpdir(), "ohbaby update "));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }));
  const calls = [];
  const updater = Object.assign(new EventEmitter(), {
    async checkForUpdates() {
      calls.push("check");
      return { isUpdateAvailable: true, updateInfo: { version: "0.1.27" } };
    },
    async downloadUpdate() {
      calls.push("download");
    },
    quitAndInstall(silent, restart) {
      calls.push(["install", silent, restart]);
    },
  });
  const updates = createUpdates({
    dir,
    updater,
    currentVersion: "0.1.26",
    changed() {},
    detect: async () => null,
    stop: async () => {
      calls.push("stop");
      return { status: "stopped" };
    },
    afterStop: () => calls.push("detach"),
    sync: async (target) => {
      calls.push(target);
      return "failed";
    },
    canInstall: () => true,
    ...options,
  });
  return { calls, updates, updater, dir };
}

test("automatic errors stay quiet, manual failures are visible and recovery can retry", async (t) => {
  const { updates, updater } = fixture(t);
  assert.equal(updater.autoDownload, false);
  assert.equal(updater.autoInstallOnAppQuit, false);
  updater.checkForUpdates = async () => {
    throw new Error("offline");
  };
  await updates.check(false);
  assert.equal(updates.getState().status, "idle");
  await updates.check();
  assert.equal(updates.getState().status, "error");
  updater.checkForUpdates = async () => ({ isUpdateAvailable: false });
  await updates.recover("The database is newer.");
  assert.equal(updates.getState().recovery, true);
  assert.equal(updates.getState().reason, "The database is newer.");
  assert.equal(updates.getState().notice, "noNewer");
  updater.checkForUpdates = async () => ({
    isUpdateAvailable: true,
    updateInfo: { version: "1.0.0 & echo bad" },
  });
  await updates.check();
  assert.equal(updates.getState().status, "error");
});

test("a closed download stays ready even when reopened; one download and a single target", async (t) => {
  const { updates, updater, calls } = fixture(t);
  const wait = Promise.withResolvers();
  updater.downloadUpdate = () => {
    calls.push("download");
    return wait.promise;
  };
  await updates.check();
  const first = updates.install();
  await updates.install();
  await updates.check(false);
  updater.emit("download-progress", { percent: 47 });
  assert.equal(updates.getState().percent, 47);
  updates.cancel();
  wait.resolve();
  await first;
  await updates.check(false);
  assert.equal(updates.getState().status, "ready");
  assert.deepEqual(calls, ["check", "download"]);
  await updates.install();
  assert.deepEqual(calls, [
    "check",
    "download",
    "stop",
    "detach",
    "0.1.27",
    ["install", true, true],
  ]);
});

test("confirm only the observed service, never override a task that started during confirmation", async (t) => {
  const tokens = [];
  const { updates, calls } = fixture(t, {
    stop: async (token) => {
      tokens.push(token);
      if (!token)
        return { status: "confirm", confirmation: "active-" + tokens.length };
      if (token === "active-2") return { status: "busy", notice: "activity" };
      return { status: "stopped" };
    },
  });
  await updates.check();
  await updates.install();
  assert.equal(updates.getState().confirmStop, true);
  updates.cancel();
  await updates.install(true);
  await updates.install();
  await updates.install();
  assert.equal(tokens.length, 2);
  await updates.install(true);
  assert.equal(updates.getState().notice, "activity");
  assert.equal(updates.getState().status, "ready");
  assert.deepEqual(calls, ["check", "download"]);
  await updates.install();
  await updates.install(true);
  assert.deepEqual(tokens, [
    undefined,
    undefined,
    "active-2",
    undefined,
    "active-4",
  ]);
  assert.deepEqual(calls.at(-1), ["install", true, true]);
});

test("unverified stop or a still-running daemon blocks installation", async (t) => {
  for (const result of [
    undefined,
    { status: "unclean", exited: false },
    { status: "busy" },
  ]) {
    const { updates, calls } = fixture(t, {
      stop: async () => {
        if (!result) throw new Error("timeout");
        return result;
      },
    });
    await updates.check();
    await updates.install();
    assert.deepEqual(calls, ["check", "download"]);
    assert.equal(
      updates.getState().status,
      result?.status === "unclean" ? "error" : "ready",
    );
  }
});

test("block quitting until sync finishes, surface late native installation errors", async (t) => {
  const wait = Promise.withResolvers();
  const { updates, updater, calls } = fixture(t, {
    stop: async () => ({ status: "unclean", exited: true }),
    sync: () => wait.promise,
  });
  await updates.check();
  const installing = updates.install();
  await delay(1);
  assert.equal(updates.blocking, true);
  assert.equal(calls.at(-1), "detach");
  wait.reject(new Error("cannot run CLI"));
  await installing;
  assert.equal(updates.blocking, true);
  assert.deepEqual(calls.at(-1), ["install", true, true]);
  updater.emit("error", new Error("signature"));
  assert.equal(updates.getState().reopen, true);
  assert.equal(updates.blocking, false);
});

test("let the native installer quit only once it takes over", async (t) => {
  const { updates } = fixture(t);
  await updates.check();
  await updates.install();
  assert.equal(updates.blocking, true);
  updates.beforeQuitForUpdate();
  assert.equal(updates.blocking, false);
});

test("only verify real attempts and report the actual versions once", async (t) => {
  const { dir } = fixture(t);
  const verify = (version, cli = "timeout", current = "0.1.27") => {
    writeFileSync(
      join(dir, "update-pending.json"),
      JSON.stringify({ target: "0.1.27", cli }),
    );
    return previousUpdate(dir, current, async () =>
      version ? { version } : null,
    );
  };
  assert.equal(await previousUpdate(dir, "0.1.26"), undefined);
  assert.equal(await verify("0.1.26", "skipped"), undefined);
  assert.equal(await verify("0.1.26", "failed", "0.1.26"), "retry");
  assert.equal(await verify("0.1.26"), "cli");
  assert.equal(await previousUpdate(dir, "0.1.27"), undefined);
  assert.equal(await verify("0.1.27"), undefined);
  assert.equal(await verify(null), undefined);
});

test("never install a missing, unreadable, current or newer CLI", async (t) => {
  const { dir } = fixture(t);
  const log = join(dir, "log");
  assert.equal(await detectCli(dir), null);
  for (const version of [null, "0.1.27", "0.1.28"]) {
    const detect = async () =>
      version ? { version, file: "unreachable" } : null;
    assert.equal(await syncCli("0.1.27", log, { detect }), "skipped");
  }
  assert.equal(existsSync(log), false);
});

test("probe and update only the first external CLI, preserving PATH", async (t) => {
  const { dir } = fixture(t),
    second = fixture(t).dir;
  const path = [dir, second].join(delimiter);
  const win = process.platform === "win32";
  const file = join(dir, win ? "ohbaby.cmd" : "ohbaby");
  const log = join(dir, "log");
  const detect = () => detectCli(path);
  const launcher = (version) =>
    win
      ? '@echo off\r\nif "%1"=="--version" (echo ' +
        version +
        ") else (echo %* %OHBABY_NO_MODIFY_PATH%)\r\n"
      : '#!/bin/sh\nif [ "$1" = --version ]; then echo ' +
        version +
        '; else echo "$@ $OHBABY_NO_MODIFY_PATH"; fi\n';
  writeFileSync(file, launcher("bad"), { mode: 0o755 });
  writeFileSync(
    join(second, win ? "ohbaby.cmd" : "ohbaby"),
    launcher("0.1.22"),
    { mode: 0o755 },
  );
  assert.equal(await detect(), null);
  writeFileSync(file, launcher("0.1.26"));
  assert.deepEqual(await detect(), { file, version: "0.1.26" });
  assert.equal(await syncCli("0.1.27", log, { detect }), "updated");
  assert.equal(readFileSync(log, "utf8").trim(), "update 0.1.27 -y 1");
});

test(
  "a timed-out installer can finish writing to its log",
  { skip: process.platform === "win32" },
  async (t) => {
    const { dir } = fixture(t);
    const file = join(dir, "ohbaby"),
      log = join(dir, "log");
    writeFileSync(file, "#!/bin/sh\nsleep .2\necho finished\n", {
      mode: 0o755,
    });
    const detect = async () => ({ file, version: "0.1.26" });
    const result = await syncCli("0.1.27", log, { detect, timeout: 20 });
    assert.equal(result.status, "timeout");
    const pending = join(dir, "update-pending.json");
    writeFileSync(
      pending,
      JSON.stringify({ target: "0.1.27", cli: "timeout", pid: result.pid }),
    );
    assert.equal(await previousUpdate(dir, "0.1.27", detect), undefined);
    assert.equal(existsSync(pending), true);
    for (let i = 0; i < 100 && !readFileSync(log, "utf8"); i++) await delay(20);
    assert.match(readFileSync(log, "utf8"), /finished/);
  },
);
