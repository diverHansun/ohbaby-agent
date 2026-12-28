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
const { detectCli, probeCli, syncCli } = require("../src/cli-sync.cjs");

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
      return { status: "stopped", exited: true };
    },
    inspect: async () => ({ kind: "clear", fingerprint: "a" }),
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
  assert.equal(updates.getState().background, true);
  updater.emit("download-progress", { percent: 86 });
  assert.equal(updates.getState().background, true);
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
      return { status: "stopped", exited: true };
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
    { status: "unclean", exited: false, notice: "timeout" },
    { status: "busy" },
    { status: "busy", hint: "waitShared" },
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
    // The download and the window stay, and only the user can try again.
    const { status, notice, hint, confirmUpdate, detached } =
      updates.getState();
    assert.equal(status, "ready");
    assert.equal(notice, result ? (result.notice ?? "wait") : "verify");
    const again = result?.status === "unclean" ? "tryAgain" : undefined;
    assert.equal(hint, result?.hint ?? again);
    assert.ok(!confirmUpdate && !detached);
  }
});

const installed = ["install", true, true];
const pending = (dir) =>
  JSON.parse(readFileSync(join(dir, "update-pending.json"), "utf8"));

test("a stop that ends uncleanly aborts this round, and one click updates only the App", async (t) => {
  for (const [status, kind] of [
    ["unclean", "clear"], // confirmed cleanup, but our child failed
    ["unclean", "risk"],
    ["stopped", "notice"],
  ]) {
    const waits = [];
    let running = true;
    const { updates, calls, dir } = fixture(t, {
      stop: async () => {
        if (!running) return { status: "absent" };
        running = false;
        return { status, exited: true };
      },
      inspect: async (waitMs) => {
        waits.push(waitMs);
        return { kind, fingerprint: "a" };
      },
    });
    await updates.check();
    await updates.install();
    assert.deepEqual(calls, ["check", "download", "detach"]);
    const state = updates.getState();
    assert.equal(state.status, "ready");
    assert.equal(state.notice, "cleanupUnconfirmed");
    assert.equal(state.confirmUpdate, true);
    assert.equal(state.detached, true);
    assert.equal(existsSync(join(dir, "update-pending.json")), false);
    // Only the confirmation counts, and only once.
    await updates.install();
    assert.equal(calls.length, 3);
    await Promise.all([updates.install(true), updates.install(true)]);
    assert.deepEqual(calls, ["check", "download", "detach", installed]);
    assert.equal(pending(dir).cli, "app-only");
    assert.deepEqual(waits, [0, 12_000, 0]);
  }
});

test("an earlier unclean exit asks once, and changed records need a new answer", async (t) => {
  let found = { kind: "notice", fingerprint: "a" };
  const { updates, calls } = fixture(t, {
    stop: async () => ({ status: "absent" }),
    inspect: async () => found,
  });
  await updates.check();
  await updates.install();
  assert.equal(updates.getState().notice, "cleanupMissing");
  updates.cancel();
  assert.equal(updates.getState().confirmUpdate, undefined);
  await updates.install(true);
  assert.deepEqual(calls, ["check", "download"]);
  await updates.install();
  found = { kind: "risk", fingerprint: "b" };
  await updates.install(true);
  assert.equal(updates.getState().notice, "cleanupUnconfirmed");
  assert.deepEqual(calls, ["check", "download"]);
  // A later run ended cleanly. The earlier answer no longer applies.
  found = { kind: "clear", fingerprint: "c" };
  await updates.install(true);
  assert.equal(updates.getState().notice, "recordsChanged");
  assert.deepEqual(calls, ["check", "download"]);
});

test("a live, unverified or unreadable service cannot be confirmed away", async (t) => {
  for (const [answer, expected] of [
    [{ kind: "blocked", fingerprint: "a", reason: "PID 7 secret" }, "other"],
    [
      { kind: "blocked", reason: "/private/home/server/daemon-state.json bad" },
      "startupRecord",
    ],
    [{ kind: "unexpected", fingerprint: "a" }, "other"],
    [undefined, "other"],
  ]) {
    const { updates, calls } = fixture(t, {
      stop: async () => ({ status: "absent" }),
      inspect: async () => {
        if (!answer) throw new Error("cannot load secret");
        return answer;
      },
    });
    await updates.check();
    await updates.install();
    await updates.install(true);
    const state = updates.getState();
    assert.equal(state.status, "ready");
    assert.equal(state.notice, expected);
    assert.equal(
      state.file,
      expected === "startupRecord" ? "daemon-state.json" : undefined,
    );
    assert.equal(state.confirmUpdate, undefined);
    assert.doesNotMatch(JSON.stringify(state), /secret|private/);
    assert.deepEqual(calls, ["check", "download"]);
  }
});

test("a change while the CLI syncs stops the hand-off without syncing twice", async (t) => {
  for (const [change, notice] of [
    [{ kind: "blocked" }, "other"],
    [{ kind: "clear", fingerprint: "b" }, "recordsChanged"],
  ]) {
    let found = { kind: "clear", fingerprint: "a" };
    let running = true;
    const { updates, calls, dir } = fixture(t, {
      stop: async () => {
        const status = running ? "stopped" : "absent";
        running = false;
        return { status, exited: status === "stopped" };
      },
      inspect: async () => found,
      sync: async () => {
        calls.push("sync");
        found = change;
        return "updated";
      },
    });
    await updates.check();
    await updates.install();
    assert.deepEqual(calls, ["check", "download", "detach", "sync"]);
    const state = updates.getState();
    assert.equal(state.status, "ready");
    assert.equal(state.notice, notice);
    assert.equal(state.cliUpdated, true);
    assert.equal(existsSync(join(dir, "update-pending.json")), false);
    assert.equal(updates.blocking, false);
    found = { kind: "clear", fingerprint: "c" };
    await updates.install();
    assert.deepEqual(calls.slice(3), ["sync", installed]);
    assert.equal(pending(dir).cli, "updated");
  }
});

test("block quitting until sync finishes, surface late native installation errors", async (t) => {
  const wait = Promise.withResolvers();
  const { updates, updater, calls } = fixture(t, {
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
  updater.emit(
    "error",
    Object.assign(new Error("private path"), { code: "EACCES" }),
  );
  assert.equal(updates.getState().reopen, true);
  assert.equal(updates.getState().detail, "installerError");
  assert.equal(updates.getState().errorCode, "EACCES");
  assert.doesNotMatch(JSON.stringify(updates.getState()), /private path/);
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
  assert.equal(await verify("0.1.26", "app-only"), "cli");
  assert.equal(await verify("0.1.27", "app-only"), undefined);
  assert.equal(await previousUpdate(dir, "0.1.27"), undefined);
  assert.equal(await verify("0.1.27"), undefined);
  assert.equal(await verify(null), undefined);
});

test("a CLI probe timeout retains the pending check until the version is known", async (t) => {
  const { dir } = fixture(t);
  const pending = join(dir, "update-pending.json");
  for (const outcome of ["missing", "probe-timeout", "unreadable"]) {
    const detect = async () => outcome;
    assert.equal(
      await syncCli("0.1.27", join(dir, "log"), { detect }),
      outcome,
    );
  }
  writeFileSync(
    pending,
    JSON.stringify({ target: "0.1.27", cli: "probe-timeout" }),
  );
  assert.equal(
    await previousUpdate(dir, "0.1.27", async () => "probe-timeout"),
    undefined,
  );
  assert.equal(existsSync(pending), true);
  assert.equal(
    await previousUpdate(dir, "0.1.27", async () => ({ version: "0.1.26" })),
    "cli",
  );
  assert.equal(existsSync(pending), false);
});

test("never install a missing, unreadable, current or newer CLI", async (t) => {
  const { dir } = fixture(t);
  const log = join(dir, "log");
  assert.equal(await detectCli(dir), null);
  assert.equal(await probeCli(dir), "missing");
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
      ? '@echo off\r\nif "%~1"=="--version" (echo ' +
        version +
        ") else (echo %~1 %~2 %~3 %OHBABY_NO_MODIFY_PATH%)\r\n"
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
  assert.equal(await probeCli(path), "unreadable");
  writeFileSync(file, launcher("0.1.26"));
  assert.deepEqual(await detect(), { file, version: "0.1.26" });
  assert.equal(await syncCli("0.1.27", log, { detect }), "updated");
  assert.equal(readFileSync(log, "utf8").trim(), "update 0.1.27 -y 1");
});

test(
  "Windows probes a slow CLI and logs both streams of its Node child",
  {
    skip: process.platform !== "win32",
  },
  async (t) => {
    const { dir } = fixture(t);
    const file = join(dir, "ohbaby.cmd");
    const log = join(dir, "update & %PATH% !.log");
    writeFileSync(
      file,
      '@echo off\r\n"' + process.execPath + '" "%~dp0cli.cjs" %*\r\n',
    );
    writeFileSync(
      join(dir, "cli.cjs"),
      [
        'if (process.argv[2] === "--version") setTimeout(() => console.log("0.1.26"), 3700);',
        'else { console.log(process.argv.slice(2).join(" ")); console.error("diagnostics"); process.exitCode = 1; }',
      ].join("\n"),
    );
    assert.equal(await probeCli(dir, 20), "probe-timeout");
    assert.equal(
      await syncCli("0.1.27", log, { detect: () => probeCli(dir) }),
      "failed",
    );
    assert.match(
      readFileSync(log, "utf8"),
      /update 0\.1\.27 -y\r?\ndiagnostics/,
    );
  },
);

test("a timed-out installer can finish writing to its log", async (t) => {
  const { dir } = fixture(t);
  const win = process.platform === "win32";
  const file = join(dir, win ? "ohbaby.cmd" : "ohbaby"),
    log = join(dir, "log");
  const script = win
    ? '@echo off\r\n"' +
      process.execPath +
      '" -e "setTimeout(() => console.log(\'finished\'), 500)"\r\n'
    : "#!/bin/sh\nsleep .2\necho finished\n";
  writeFileSync(file, script, {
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
  for (let i = 0; i < 500 && !readFileSync(log, "utf8"); i++) await delay(20);
  assert.match(readFileSync(log, "utf8"), /finished/);
  if (win) {
    // Electron may have closed the shim before its Node child is done.
    const { pid } = require("node:child_process").spawnSync(
      process.execPath,
      ["-v"],
      { windowsHide: true },
    );
    writeFileSync(
      pending,
      JSON.stringify({ target: "0.1.27", cli: "timeout", pid }),
    );
    assert.equal(await previousUpdate(dir, "0.1.27", detect), undefined);
    assert.equal(await previousUpdate(dir, "0.1.27", detect), "cli");
    assert.equal(existsSync(pending), false);
  }
});
