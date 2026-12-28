"use strict";
// The hand-over from one App to the next, with real files and the real lock.
const test = require("node:test");
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const { tmpdir } = require("node:os");
const { dirname, join } = require("node:path");
const {
  writePending,
  clearPending,
  consumePending,
  launcherMatches,
  candidateId,
} = require("../src/pending.cjs");
const { lockInstallation } = require("../src/runtime.cjs");

const windows = process.platform === "win32";
const OLD = "0.1.28";
const NEW = "0.1.29";

function put(path, text, mode) {
  fs.mkdirSync(dirname(path), { recursive: true });
  fs.writeFileSync(path, text, { mode });
}

// Both launchers as the install scripts write them.
function writeLauncher(installDir, file) {
  if (windows) {
    put(
      file,
      '@echo off\r\nrem ohbaby-launcher 1\r\nsetlocal\r\nfor %%I in ("%~dp0..") do set "OHBABY_INSTALL_DIR=%%~fI"\r\n',
    );
    return;
  }
  const script = fs.readFileSync(
    join(__dirname, "../../../packages/ohbaby-cli/install.sh"),
    "utf8",
  );
  const encode = /launcher_path_bytes=\$\(([\s\S]*?\}')\)/.exec(script)[1];
  const bytes = execFileSync("/bin/sh", ["-c", encode], {
    env: { ...process.env, install_dir: installDir },
    encoding: "utf8",
  });
  put(
    file,
    `#!/bin/sh\n# ohbaby-launcher 1\nOHBABY_INSTALL_DIR=$(printf '%b' '${bytes}')\nexport OHBABY_INSTALL_DIR\n`,
    0o755,
  );
}

function addRelease(installDir, version) {
  const release = join(installDir, "releases", version);
  put(join(release, "node_modules/ohbaby-cli/dist/bin.js"), "");
  put(join(release, "node-version"), "24.22.3\n");
}

// An App profile and a CLI with a prepared update, handed over by the old App.
async function setup(t) {
  const root = fs.realpathSync.native(
    fs.mkdtempSync(join(tmpdir(), "ohbaby-待切换 'q'-")),
  );
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "profile");
  const home = join(root, "home");
  const installDir = join(root, "install");
  const file = windows
    ? join(installDir, "bin", "ohbaby.cmd")
    : join(root, "bin", "ohbaby");
  fs.mkdirSync(dir);
  fs.mkdirSync(home);
  addRelease(installDir, OLD);
  addRelease(installDir, NEW);
  const node = join(
    installDir,
    "runtime/node-v24.22.3",
    windows ? "node.exe" : "bin/node",
  );
  put(node, "", 0o755);
  const pointer = join(installDir, "current");
  put(pointer, OLD + "\n");
  writeLauncher(installDir, file);
  const cli = {
    version: OLD,
    file,
    installDir,
    home,
    arch: process.arch,
    candidateId: await candidateId(installDir, NEW),
    fingerprint: "stopped",
  };
  const cancel = new AbortController();
  const deps = {
    home: () => home,
    inspect: async () => ({ kind: "clear", fingerprint: "stopped" }),
    lock: (path) =>
      lockInstallation({ app: { isPackaged: false }, installDir: path }),
    signal: cancel.signal,
  };
  return {
    dir,
    home,
    installDir,
    file,
    node,
    pointer,
    cli,
    cancel,
    deps,
    record: join(dir, "update-pending.json"),
    current: () => fs.readFileSync(pointer, "utf8").trim(),
    start: (version = NEW, changed) =>
      consumePending(dir, version, { ...deps, ...changed }),
  };
}

test("the target App switches the CLI once and leaves nothing behind", async (t) => {
  const s = await setup(t);
  await writePending(s.dir, { target: NEW, cli: s.cli });
  if (!windows) assert.equal(fs.statSync(s.record).mode & 0o777, 0o600);
  let held;
  const inspect = async () => {
    held = fs.readFileSync(join(`${s.installDir}.lock`, "pid"), "utf8");
    assert.equal(s.current(), OLD);
    return { kind: "clear", fingerprint: "stopped" };
  };
  assert.equal(await s.start(NEW, { inspect }), undefined);
  // The service records are checked last, with the scripts locked out.
  assert.equal(held, `${process.pid}\n`);
  assert.equal(
    fs.readFileSync(s.pointer, "utf8"),
    windows ? `${NEW}\r\n` : `${NEW}\n`,
  );
  assert.deepEqual(fs.readdirSync(s.dir), []);
  assert.equal(fs.existsSync(`${s.installDir}.lock`), false);
  assert.deepEqual(fs.readdirSync(s.installDir).sort(), [
    ...(windows ? ["bin"] : []),
    "current",
    "releases",
    "runtime",
  ]);
  // A user who goes back to the old version is not overruled.
  fs.writeFileSync(s.pointer, OLD + "\n");
  assert.equal(await s.start(), undefined);
  assert.equal(s.current(), OLD);
});

test("an App older than the target only offers another try, and uses up the record", async (t) => {
  const s = await setup(t);
  await writePending(s.dir, { target: NEW, cli: s.cli });
  assert.equal(await s.start(OLD), "retry");
  assert.equal(await s.start(OLD), undefined);
  assert.equal(await s.start(NEW), undefined);
  assert.equal(s.current(), OLD);
});

test("nothing but a complete record for this exact version allows a switch", async (t) => {
  const s = await setup(t);
  const untouched = {
    inspect: t.mock.fn(),
    lock: t.mock.fn(),
  };
  const good = { target: NEW, cli: s.cli };
  for (const [text, version, expected] of [
    // An App that is newer than the target was installed some other way.
    [JSON.stringify(good), "0.1.30"],
    [JSON.stringify({ target: NEW })],
    [JSON.stringify({ target: NEW, cli: null })],
    ...[
      { file: "bin/ohbaby" },
      { home: "home" },
      { arch: null },
      { candidateId: 7 },
      { fingerprint: "" },
    ].map((fields) => [
      JSON.stringify({ target: NEW, cli: { ...s.cli, ...fields } }),
    ]),
    // The format up to 0.1.27, even with a process that is still running.
    [JSON.stringify({ target: NEW, cli: "timeout", pid: process.pid })],
    [JSON.stringify({ target: NEW, cli: "failed" })],
    [JSON.stringify({ target: NEW, cli: "updated" }), OLD, "retry"],
    [JSON.stringify({ target: `../${NEW}`, cli: s.cli })],
    [JSON.stringify({ target: "latest", cli: s.cli })],
    [JSON.stringify({ target: NEW, cli: { ...s.cli, version: NEW } })],
    [JSON.stringify({ target: NEW, cli: { ...s.cli, version: "0.2.0" } })],
    [JSON.stringify({ target: NEW, cli: { ...s.cli, version: "../x" } })],
    [JSON.stringify({ target: NEW, cli: { ...s.cli, installDir: "install" } })],
    [JSON.stringify({ target: NEW, cli: { ...s.cli, installDir: undefined } })],
    ["null"],
    [JSON.stringify(good).slice(0, -5)],
    [""],
  ]) {
    fs.writeFileSync(s.record, text);
    assert.equal(await s.start(version, untouched), expected, text);
    assert.equal(untouched.lock.mock.callCount(), 0, text);
    assert.equal(untouched.inspect.mock.callCount(), 0, text);
    assert.deepEqual(fs.readdirSync(s.dir), [], text);
  }
  await writePending(s.dir, good);
  await clearPending(s.dir);
  await clearPending(s.dir);
  assert.equal(await s.start(NEW, untouched), undefined);
  assert.equal(s.current(), OLD);
});

test("a record left by a crashed launch is never used", async (t) => {
  const s = await setup(t);
  await writePending(s.dir, { target: NEW, cli: s.cli });
  fs.renameSync(s.record, s.record + ".claimed");
  assert.equal(await s.start(), undefined);
  assert.equal(s.current(), OLD);
});

test("any change since the hand-over leaves the CLI alone", async (t) => {
  const changes = {
    "another version is active": (s) => put(s.pointer, "0.1.27\n"),
    "the pointer is damaged": (s) => put(s.pointer, ""),
    // Creating a link to a file needs special rights on Windows.
    ...(!windows && {
      "the pointer is a link": (s) => {
        fs.renameSync(s.pointer, s.pointer + "-real");
        fs.symlinkSync(s.pointer + "-real", s.pointer);
      },
    }),
    "the user chose another data directory": (s) => ({
      home: () => dirname(s.home),
    }),
    "the data directory is invalid": () => ({
      home: () => {
        throw new Error("home");
      },
    }),
    "the launcher is gone": (s) => fs.rmSync(s.file),
    "the launcher belongs to another program": (s) =>
      put(s.file, "#!/bin/sh\nexec something-else\n"),
    "the installation moved": (s) => {
      fs.renameSync(s.installDir, s.installDir + "-new");
      fs.symlinkSync(s.installDir + "-new", s.installDir, "junction");
    },
    "the release was prepared again": (s) => {
      const release = join(s.installDir, "releases", NEW);
      // Keep the old directory, so that its identity cannot be reused.
      fs.renameSync(release, release + ".old");
      addRelease(s.installDir, NEW);
    },
    "the release is gone": (s) =>
      fs.rmSync(join(s.installDir, "releases", NEW), { recursive: true }),
    "the release is incomplete": (s) =>
      fs.rmSync(join(s.installDir, "releases", NEW, "node_modules"), {
        recursive: true,
      }),
    "its Node is gone": (s) => fs.rmSync(s.node),
    "its Node is not named by a version": (s) =>
      put(join(s.installDir, "releases", NEW, "node-version"), "../24.22.3"),
    "a service ran in between": () => ({
      inspect: async () => ({ kind: "clear", fingerprint: "another" }),
    }),
    "a service is running": () => ({
      inspect: async () => ({ kind: "blocked", fingerprint: "stopped" }),
    }),
    "the last cleanup is unconfirmed": () => ({
      inspect: async () => ({ kind: "notice", fingerprint: "stopped" }),
    }),
    "the records cannot be checked": () => ({
      inspect: () => Promise.reject(new Error("records")),
    }),
    "the user closed the App meanwhile": (s) => ({
      inspect: async () => {
        s.cancel.abort();
        return { kind: "clear", fingerprint: "stopped" };
      },
    }),
  };
  for (const [name, change] of Object.entries(changes))
    await t.test(name, async (t) => {
      const s = await setup(t);
      await writePending(s.dir, { target: NEW, cli: s.cli });
      const changed = change(s);
      const before = fs.existsSync(s.pointer) && s.current();
      assert.equal(await s.start(NEW, changed), undefined);
      assert.equal(fs.existsSync(s.pointer) && s.current(), before);
      assert.notEqual(before, NEW);
      assert.equal(fs.existsSync(`${s.installDir}.lock`), false);
      const names = fs.readdirSync(dirname(s.pointer));
      assert.deepEqual(
        names.filter((name) => name.includes(".tmp.")),
        [],
      );
      // Whatever got in the way, the next launch does not try again.
      assert.deepEqual(fs.readdirSync(s.dir), []);
    });
});

test("a lock that is held, expired or being recovered is left to the install scripts", async (t) => {
  for (const [name, owner] of [
    [".lock", process.pid],
    // Not a possible PID, so its owner is certainly gone.
    [".lock", 2147483647],
    [".lock.reclaim", process.pid],
  ]) {
    const s = await setup(t);
    const pid = join(s.installDir + name, "pid");
    put(pid, `${owner}\n`);
    await writePending(s.dir, { target: NEW, cli: s.cli });
    assert.equal(await s.start(), undefined);
    assert.equal(s.current(), OLD);
    assert.equal(fs.readFileSync(pid, "utf8"), `${owner}\n`);
  }
});

test("only a regular launcher for this very directory counts as ours", async (t) => {
  const { file, installDir, dir } = await setup(t);
  assert.equal(await launcherMatches(file, installDir), true);
  assert.equal(await launcherMatches(file, dir), false);
  assert.equal(await launcherMatches(file + "-missing", installDir), false);
  assert.equal(await launcherMatches(dirname(file), installDir), false);
  const text = fs.readFileSync(file, "utf8");
  for (const changed of [
    text.replace("ohbaby-launcher 1", "ohbaby-launcher 2"),
    text.replace(/ohbaby-launcher 1\r?\n/, "$&\n"),
    text + "#".repeat(20_000),
  ]) {
    fs.writeFileSync(file, changed);
    assert.equal(await launcherMatches(file, installDir), false);
  }
  fs.writeFileSync(file, text);
  if (windows) return;
  const link = join(dir, "ohbaby");
  fs.symlinkSync(file, link);
  assert.equal(await launcherMatches(link, installDir), false);
});

test("a candidate is identified by its own directory, never through a link", async (t) => {
  const { installDir, cli } = await setup(t);
  const releases = join(installDir, "releases");
  // Changing what is inside does not make it another directory.
  put(join(releases, NEW, "note"), "");
  assert.equal(await candidateId(installDir, NEW), cli.candidateId);
  assert.notEqual(await candidateId(installDir, OLD), cli.candidateId);
  fs.symlinkSync(join(releases, NEW), join(releases, "0.1.30"), "junction");
  await assert.rejects(candidateId(installDir, "0.1.30"), /Cannot identify/);
  await assert.rejects(candidateId(installDir, "0.1.31"), { code: "ENOENT" });
  await assert.rejects(candidateId(installDir, "../releases"), /Invalid/);
  await assert.rejects(candidateId(installDir, undefined), /Invalid/);
  fs.renameSync(releases, releases + "-moved");
  fs.symlinkSync(releases + "-moved", releases, "junction");
  await assert.rejects(candidateId(installDir, NEW), /Cannot identify/);
});

test("a record that cannot be written keeps the previous one", async (t) => {
  const { dir, record } = await setup(t);
  await writePending(dir, { target: OLD });
  await assert.rejects(writePending(join(dir, "missing"), { target: NEW }));
  const loop = {};
  loop.loop = loop;
  await assert.rejects(async () =>
    writePending(dir, { target: NEW, cli: loop }),
  );
  assert.deepEqual(JSON.parse(fs.readFileSync(record, "utf8")), {
    target: OLD,
  });
  assert.deepEqual(fs.readdirSync(dir), ["update-pending.json"]);
});
