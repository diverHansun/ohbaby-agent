"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const {
  mkdtempSync,
  mkdirSync,
  rmSync,
  readFileSync,
  existsSync,
} = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { setImmediate: settle } = require("node:timers/promises");
const { createUpdates } = require("../src/update.cjs");

// A script installation that this update may prepare and hand over.
const terminal = {
  kind: "script",
  version: "0.1.25",
  file: "/secret/bin/ohbaby",
  installDir: "/secret/cli",
  home: "/secret/home",
  arch: "arm64",
};
const link = {
  version: "0.1.25",
  file: "/secret/bin/ohbaby",
  installDir: "/secret/cli",
  home: "/secret/home",
  arch: "arm64",
  candidateId: "id-1",
  fingerprint: "a",
};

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
    prepareCli: async (cli, target) => {
      calls.push("prepare " + target);
      return { ...cli, candidateId: "id-1" };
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
const prepared = ["check", "prepare 0.1.27", "download"];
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
      detect: async () => terminal,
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
    assert.deepEqual(calls, [...prepared, "detach"]);
    const state = updates.getState();
    assert.equal(state.status, "ready");
    assert.equal(state.notice, "cleanupUnconfirmed");
    assert.equal(state.confirmUpdate, true);
    assert.equal(state.detached, true);
    assert.equal(state.cliStatus, "skipped");
    assert.equal(existsSync(join(dir, "update-pending.json")), false);
    // Only the confirmation counts, and only once.
    await updates.install();
    assert.equal(calls.length, 4);
    await Promise.all([updates.install(true), updates.install(true)]);
    assert.deepEqual(calls, [...prepared, "detach", installed]);
    assert.deepEqual(pending(dir), { target: "0.1.27" });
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

test("a change right before the hand-off cancels it, and the retry updates only the App", async (t) => {
  for (const [change, notice] of [
    [{ kind: "blocked" }, "other"],
    [{ kind: "clear", fingerprint: "b" }, "recordsChanged"],
  ]) {
    let checks = 0;
    let running = true;
    const { updates, calls, dir } = fixture(t, {
      detect: async () => {
        calls.push("detect");
        return terminal;
      },
      stop: async () => {
        const status = running ? "stopped" : "absent";
        running = false;
        return { status, exited: status === "stopped" };
      },
      inspect: async () =>
        ++checks === 2 ? change : { kind: "clear", fingerprint: "a" },
    });
    await updates.check();
    await updates.install();
    const first = ["check", "detect", "prepare 0.1.27", "download", "detach"];
    assert.deepEqual(calls, first);
    const state = updates.getState();
    assert.equal(state.status, "ready");
    assert.equal(state.notice, notice);
    assert.equal(state.cliStatus, "skipped");
    assert.equal(existsSync(join(dir, "update-pending.json")), false);
    assert.equal(updates.blocking, false);
    await updates.install();
    assert.deepEqual(calls, [...first, installed]);
    assert.deepEqual(pending(dir), { target: "0.1.27" });
  }
});

test(
  "block quitting until the hand-off, and a failed installer ends the CLI's permission",
  { timeout: 10_000 },
  async (t) => {
    const wait = Promise.withResolvers();
    const failed = Promise.withResolvers();
    const { updates, updater, calls, dir } = fixture(t, {
      changed: ({ status }) => status === "error" && failed.resolve(),
      detect: async () => terminal,
      stop: () => wait.promise,
    });
    await updates.check();
    const installing = updates.install();
    await settle();
    assert.equal(updates.blocking, true);
    assert.deepEqual(calls, prepared);
    wait.resolve({ status: "stopped", exited: true });
    await installing;
    assert.equal(updates.blocking, true);
    assert.deepEqual(calls.at(-1), installed);
    assert.deepEqual(pending(dir), { target: "0.1.27", cli: link });
    updater.emit(
      "error",
      Object.assign(new Error("private path"), { code: "EACCES" }),
    );
    assert.equal(updates.blocking, true);
    // Published only after the CLI's permission has been revoked on disk.
    await failed.promise;
    const state = updates.getState();
    assert.equal(state.reopen, true);
    assert.equal(state.detail, "installerError");
    assert.equal(state.errorCode, "EACCES");
    assert.equal(state.cliStatus, undefined);
    assert.doesNotMatch(JSON.stringify(state), /private path|secret/);
    assert.equal(updates.blocking, false);
    // The old App still learns from the target that it was not replaced.
    assert.deepEqual(pending(dir), { target: "0.1.27" });
  },
);

test("never hand off without a reliable record", async (t) => {
  const { updates, calls, dir } = fixture(t, { detect: async () => terminal });
  // No file can replace a directory that is not empty.
  mkdirSync(join(dir, "update-pending.json", "taken"), { recursive: true });
  await updates.check();
  await updates.install();
  assert.deepEqual(calls, [...prepared, "stop", "detach"]);
  const { status, detail, reopen } = updates.getState();
  assert.deepEqual([status, detail, reopen], ["error", "prepareError", true]);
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

test("only an older script CLI is linked, and an unknown one needs an explicit choice", async (t) => {
  for (const [found, status, version] of [
    [null],
    [terminal, "linked", "0.1.25"],
    [{ ...terminal, version: "0.1.27" }],
    [{ ...terminal, version: "0.1.28" }],
    [{ kind: "npm", version: "0.1.25", file: "/secret" }, "npm", "0.1.25"],
    [{ kind: "npm", version: "0.1.27", file: "/secret" }],
    [{ kind: "other", version: "0.1.20", file: "/secret" }, "other", "0.1.20"],
    [{ kind: "other", file: "/secret" }, "other"],
    [new Error("timeout"), "other"],
  ]) {
    const { updates, calls, dir } = fixture(t, {
      detect: async () => {
        if (found instanceof Error) throw found;
        return found;
      },
    });
    await updates.check();
    const state = updates.getState();
    assert.equal(state.status, "available");
    assert.equal(state.cliStatus, status);
    assert.equal(state.cliVersion, version);
    assert.doesNotMatch(JSON.stringify(state), /secret/);
    await updates.install();
    if (status === "other") {
      assert.deepEqual(calls, ["check"]);
      await updates.appOnly();
      assert.equal(updates.getState().cliStatus, "skipped");
    }
    assert.equal(calls.includes("prepare 0.1.27"), status === "linked");
    assert.deepEqual(calls.at(-1), installed);
    assert.deepEqual(
      pending(dir),
      status === "linked"
        ? { target: "0.1.27", cli: link }
        : { target: "0.1.27" },
    );
  }
});

// Lets a test decide when each half of the update is done.
function pausedFixture(t, options) {
  const download = Promise.withResolvers();
  const jobs = [];
  const parts = fixture(t, {
    detect: async () => terminal,
    prepareCli: (cli, target, { signal }) => {
      parts.calls.push("prepare " + target);
      const job = Promise.withResolvers();
      job.signal = signal;
      job.done = () => job.resolve({ ...cli, candidateId: "id-1" });
      jobs.push(job);
      return job.promise;
    },
    ...options,
  });
  parts.updater.downloadUpdate = () => {
    parts.calls.push("download");
    return download.promise;
  };
  return { ...parts, download, jobs };
}

test("go on once if the CLI was ready before the App", async (t) => {
  const { updates, updater, calls, dir, download, jobs } = pausedFixture(t);
  await updates.check();
  const installing = updates.install();
  assert.equal(updates.getState().cliStatus, "preparing");
  updater.emit("download-progress", { percent: 47 });
  jobs[0].done();
  await settle();
  assert.equal(updates.getState().status, "downloading");
  assert.equal(updates.getState().percent, 47);
  assert.equal(updates.getState().cliStatus, "ready");
  assert.deepEqual(calls, prepared);
  download.resolve();
  await installing;
  assert.deepEqual(calls, [...prepared, "stop", "detach", installed]);
  assert.deepEqual(pending(dir), { target: "0.1.27", cli: link });
});

test("a CLI that needs longer or fails keeps the service up until the user restarts", async (t) => {
  for (const failsFirst of [true, false]) {
    const { updates, calls, dir, download, jobs } = pausedFixture(t);
    await updates.check();
    const installing = updates.install();
    if (failsFirst) {
      jobs[0].reject(new Error("/secret"));
      await settle();
      // The App is still on its way. Nothing to decide yet.
      updates.retryCli();
      assert.equal(updates.getState().status, "downloading");
    }
    download.resolve();
    await installing;
    assert.equal(updates.getState().status, "ready");
    if (!failsFirst) {
      assert.equal(updates.getState().cliStatus, "preparing");
      await updates.install();
      updates.retryCli();
      jobs[0].reject(new Error("/secret"));
      await settle();
    }
    assert.equal(updates.getState().cliStatus, "failed");
    assert.doesNotMatch(JSON.stringify(updates.getState()), /secret/);
    await updates.install();
    assert.deepEqual(calls, prepared);

    // Only the CLI is prepared again, and only once at a time.
    updates.retryCli();
    updates.retryCli();
    assert.equal(updates.getState().cliStatus, "preparing");
    jobs[1].done();
    await settle();
    assert.equal(updates.getState().cliStatus, "ready");
    assert.deepEqual(calls, [...prepared, "prepare 0.1.27"]);
    await updates.install();
    assert.deepEqual(calls.slice(4), ["stop", "detach", installed]);
    assert.deepEqual(pending(dir), { target: "0.1.27", cli: link });
  }
});

test("both halves finish behind a closed window but never restart by themselves", async (t) => {
  for (const cliFirst of [true, false]) {
    const { updates, calls, dir, download, jobs } = pausedFixture(t);
    await updates.check();
    const installing = updates.install();
    updates.cancel();
    if (cliFirst) jobs[0].done();
    await settle();
    download.resolve();
    await installing;
    jobs[0].done();
    await settle();
    assert.equal(jobs[0].signal.aborted, false);
    assert.equal(updates.getState().status, "ready");
    assert.equal(updates.getState().cliStatus, "ready");
    assert.deepEqual(calls, prepared);
    await updates.install();
    assert.deepEqual(pending(dir).cli, link);
  }
});

test("choosing only the App before the download never prepares a CLI", async (t) => {
  const { updates, calls, dir } = fixture(t, { detect: async () => terminal });
  await updates.check();
  await updates.appOnly();
  assert.deepEqual(calls, ["check", "download", "stop", "detach", installed]);
  assert.deepEqual(pending(dir), { target: "0.1.27" });
});

test("a late CLI result cannot undo the choice to update only the App", async (t) => {
  for (const late of ["done", "reject"]) {
    let asked = false;
    const { updates, calls, dir, download, jobs } = pausedFixture(t, {
      stop: async (token) => {
        asked = !token;
        return asked
          ? { status: "confirm", confirmation: "active" }
          : { status: "stopped", exited: true };
      },
    });
    await updates.check();
    const installing = updates.install();
    download.resolve();
    await installing;
    await updates.appOnly();
    assert.equal(asked, true);
    assert.equal(jobs[0].signal.aborted, true);
    const state = updates.getState();
    assert.equal(state.confirmStop, true);
    assert.equal(state.cliStatus, "skipped");
    jobs[0][late](new Error("late"));
    await settle();
    // Not even a new state: the question on screen stays as it is.
    assert.equal(updates.getState(), state);
    await updates.appOnly();
    updates.retryCli();
    assert.equal(updates.getState(), state);
    await updates.install(true);
    assert.deepEqual(calls, [...prepared, "detach", installed]);
    assert.deepEqual(pending(dir), { target: "0.1.27" });
  }
});

test("a failed download gives up the CLI too, and a new attempt starts over", async (t) => {
  const { updates, updater, calls, dir, download, jobs } = pausedFixture(t);
  await updates.check();
  const installing = updates.install();
  download.reject(new Error("offline"));
  await installing;
  const state = updates.getState();
  assert.equal(state.notice, "downloadFailed");
  assert.equal(state.cliStatus, undefined);
  assert.equal(jobs[0].signal.aborted, true);
  jobs[0].done();
  await settle();
  assert.equal(updates.getState(), state);
  await updates.install();
  await updates.appOnly();
  assert.deepEqual(calls, prepared);

  updater.downloadUpdate = async () => {};
  await updates.check();
  assert.equal(updates.getState().cliStatus, "linked");
  const again = updates.install();
  jobs[1].done();
  await again;
  // Which half came first is up to chance here. Either way both are complete.
  await updates.install();
  assert.deepEqual(calls.at(-1), installed);
  assert.deepEqual(pending(dir).cli, link);
});

test("recovery never looks for a CLI", async (t) => {
  const { updates, calls, dir } = fixture(t, {
    detect: () => assert.fail("must not wait for the CLI"),
  });
  await updates.recover("The database is newer.");
  assert.equal(updates.getState().status, "available");
  assert.equal(updates.getState().cliStatus, undefined);
  await updates.install();
  assert.deepEqual(calls, ["check", "download", "stop", "detach", installed]);
  assert.deepEqual(pending(dir), { target: "0.1.27" });
});
