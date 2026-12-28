"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { createHash } = require("node:crypto");
const {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} = require("node:fs");
const { tmpdir } = require("node:os");
const { delimiter, dirname, join, resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { detectCli, exactVersion, prepareCli } = require("../src/cli-sync.cjs");

const win = process.platform === "win32";
const packaged = [
  "darwin-arm64",
  "linux-x64",
  "linux-arm64",
  "win32-x64",
].includes(`${process.platform}-${process.arch}`);
const command = win ? "ohbaby.cmd" : "ohbaby";
const installer = win ? "install.ps1" : "install.sh";
const releases =
  "https://github.com/diverHansun/ohbaby-agent/releases/download/v0.1.29";

function setEnv(t, values) {
  for (const [name, value] of Object.entries(values)) {
    const before = process.env[name];
    process.env[name] = value;
    t.after(() => {
      if (before === undefined) delete process.env[name];
      else process.env[name] = before;
    });
  }
}

function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "ohbaby 同步 ")));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const home = join(root, "home");
  const temp = join(root, "temp");
  mkdirSync(home);
  mkdirSync(temp);
  // Every preparation works below this directory, so leftovers are visible.
  setEnv(t, { OHBABY_HOME: home, TMPDIR: temp, TMP: temp, TEMP: temp });
  return { root, home, temp };
}

// A command whose answers are fixed. It records every question it gets.
function fakeCommand(root, name, answers) {
  const dir = join(root, name);
  const log = join(dir, "log");
  mkdirSync(dir);
  writeFileSync(
    join(dir, "cli.cjs"),
    `const answers = ${JSON.stringify(answers)};
     const [question] = process.argv.slice(2);
     require("node:fs").appendFileSync(${JSON.stringify(log)}, question + "\\n");
     const answer = answers[question];
     if (answer === "hang") setTimeout(() => {}, 20000);
     else if (answer === undefined) process.exitCode = 1;
     else console.log(typeof answer === "string" ? answer : JSON.stringify(answer));`,
  );
  const file = join(dir, command);
  writeFileSync(
    file,
    win
      ? `@"${process.execPath}" "%~dp0cli.cjs" %*\r\n`
      : `#!/bin/sh\nexec "${process.execPath}" "${join(dir, "cli.cjs")}" "$@"\n`,
    { mode: 0o755 },
  );
  const asked = () =>
    existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
  return { dir, file, asked };
}

// The launcher text comes from the installers, so both stay in step.
function officialLauncher(installDir) {
  const source = readFileSync(
    resolve(__dirname, "../../../packages/ohbaby-cli", installer),
    "utf8",
  ).replaceAll("\r\n", "\n");
  if (win)
    return (
      /\$body = @'\n(@echo off\n[^]*?)\n'@/
        .exec(source)[1]
        .replaceAll("\n", "\r\n") + "\r\n"
    );
  const bytes = [...Buffer.from(installDir)]
    .map((byte) => "\\0" + byte.toString(8).padStart(3, "0"))
    .join("");
  return (
    "#!/bin/sh\n# ohbaby-launcher 1\n" +
    `OHBABY_INSTALL_DIR=$(printf '%b' '${bytes}')\n` +
    /<<'LAUNCHER'\n([^]*?)LAUNCHER\n/.exec(source)[1]
  );
}

// An installation laid out like the official scripts leave it.
function scriptInstall({ root, home }, info = {}) {
  const installDir = join(root, "install");
  const bin = join(installDir, "bin");
  const release = join(installDir, "releases", "0.1.28");
  const cli = join(release, "node_modules", "ohbaby-cli", "dist", "bin.js");
  const node = join(
    installDir,
    "runtime",
    "node-v24.22.3",
    win ? "node.exe" : "bin/node",
  );
  for (const file of [join(bin, command), cli, node])
    mkdirSync(dirname(file), { recursive: true });
  if (win) copyFileSync(process.execPath, node);
  else symlinkSync(process.execPath, node);
  writeFileSync(join(installDir, "current"), "0.1.28\n");
  writeFileSync(join(release, "node-version"), "24.22.3\n");
  const answer = {
    kind: "script",
    version: "0.1.28",
    arch: process.arch,
    installDir,
    home,
    ...info,
  };
  writeFileSync(
    cli,
    `console.log(process.argv[2] === "--version" ? "0.1.28" : ${JSON.stringify(JSON.stringify(answer))});`,
  );
  const file = join(bin, command);
  writeFileSync(file, officialLauncher(installDir), { mode: 0o755 });
  return { bin, file, installDir };
}

test("only a plain exact version is accepted", () => {
  for (const version of ["0.1.28", "1.0.0-rc.1"])
    assert.equal(exactVersion(version), true);
  for (const version of ["v0.1.28", "0.1", "latest", "1.0.0 & calc", "", null])
    assert.equal(exactVersion(version), false);
});

test("null means that there is no command, and nothing else does", async (t) => {
  const { root } = fixture(t);
  assert.equal(await detectCli(root), null);
  assert.equal(await detectCli(""), null);
  const { dir, file } = fakeCommand(root, "slow", { "--version": "hang" });
  assert.deepEqual(await detectCli(dir, 300), { kind: "other", file });
});

test("a broken or unknown first command is never skipped for the next one", async (t) => {
  const { root } = fixture(t);
  const second = fakeCommand(root, "second", { "--version": "0.1.28" });
  for (const [name, version] of [
    ["broken", undefined],
    ["chatty", "Welcome to ohbaby"],
  ]) {
    const first = fakeCommand(root, name, { "--version": version });
    assert.deepEqual(await detectCli([first.dir, second.dir].join(delimiter)), {
      kind: "other",
      file: first.file,
    });
    assert.deepEqual(first.asked(), ["--version"]);
  }
  assert.deepEqual(second.asked(), []);
});

test("an older release is never asked something it does not know", async (t) => {
  const { root } = fixture(t);
  for (const version of ["0.1.27", "0.1.28-rc.1"]) {
    const { dir, file, asked } = fakeCommand(root, version, {
      "--version": version,
      "--install-info": { kind: "npm", version },
    });
    assert.deepEqual(await detectCli(dir), { kind: "other", file, version });
    assert.deepEqual(asked(), ["--version"]);
  }
});

test("only a consistent answer is trusted, and npm is just reported", async (t) => {
  const { root, home } = fixture(t);
  const script = {
    kind: "script",
    version: "0.1.28",
    arch: process.arch,
    installDir: root,
    home,
  };
  for (const [name, info, kind] of [
    ["npm", { kind: "npm", version: "0.1.28", home, arch: "x64" }, "npm"],
    ["changed", { kind: "npm", version: "0.1.29" }, "other"],
    ["unknown", { kind: "brew", version: "0.1.28" }, "other"],
    ["partial", { kind: "script", version: "0.1.28" }, "other"],
    ["empty", null, "other"],
    ["text", "Unknown argument", "other"],
    ["silent", undefined, "other"],
    ["slow", "hang", "other"],
    // Claims to be a script installation without the official launcher.
    ["wrapper", script, "other"],
  ]) {
    const { dir, file } = fakeCommand(root, name, {
      "--version": "0.1.28",
      "--install-info": info,
    });
    assert.deepEqual(
      await detectCli(dir, info === "hang" ? 1_500 : undefined),
      { kind, file, version: "0.1.28" },
      name,
    );
  }
});

test("a script installation needs its launcher, a package and the App's data", async (t) => {
  const paths = fixture(t);
  const { bin, file, installDir } = scriptInstall(paths);
  const other = { kind: "other", file, version: "0.1.28" };
  assert.deepEqual(
    await detectCli(bin),
    packaged
      ? {
          kind: "script",
          file,
          version: "0.1.28",
          installDir,
          home: paths.home,
          arch: process.arch,
        }
      : other,
  );
  for (const info of [
    { home: paths.root },
    { arch: "ia32" },
    { installDir: paths.root },
    { installDir: "install" },
  ]) {
    rmSync(installDir, { recursive: true });
    scriptInstall(paths, info);
    assert.deepEqual(await detectCli(bin), other, JSON.stringify(info));
  }
});

test("the command gets the data directory but none of our secrets", async (t) => {
  const { root, home } = fixture(t);
  setEnv(t, {
    OHBABY_DESKTOP_KEY: "secret",
    ELECTRON_RUN_AS_NODE: "1",
    OPENAI_API_KEY: "secret",
    HTTPS_PROXY: "http://127.0.0.1:9",
  });
  const { dir, file } = fakeCommand(root, "env", {});
  // Report only these names. A failure must not print the real environment.
  const names = [
    "OHBABY_HOME",
    "OHBABY_DESKTOP_KEY",
    "ELECTRON_RUN_AS_NODE",
    "OPENAI_API_KEY",
    "HTTPS_PROXY",
  ];
  writeFileSync(
    join(dir, "cli.cjs"),
    `const names = ${JSON.stringify(names)};
     const seen = Object.fromEntries(names.map((name) => [name, process.env[name]]));
     require("node:fs").writeFileSync(${JSON.stringify(join(root, "env.json"))}, JSON.stringify(seen));`,
  );
  assert.deepEqual(await detectCli(dir), { kind: "other", file });
  assert.deepEqual(JSON.parse(readFileSync(join(root, "env.json"), "utf8")), {
    OHBABY_HOME: home,
    HTTPS_PROXY: "http://127.0.0.1:9",
  });
});

// Runs instead of the installer and records how it was called.
const PREPARE = win
  ? `# ohbaby-prepare-v1
$names = 'OHBABY_PREPARE_ONLY','OHBABY_EXPECTED_CURRENT','OHBABY_INSTALL_VERSION','OHBABY_INSTALL_ARCH','OHBABY_INSTALL_DIR','OHBABY_HOME','OHBABY_RELEASE_SUMS','OHBABY_RELEASE_BASE_URL','OHBABY_NODE_MIRROR','GH_TOKEN'
$lines = $names | ForEach-Object { "$_=" + [Environment]::GetEnvironmentVariable($_) }
$lines += "sums=" + [IO.File]::ReadAllText($env:OHBABY_RELEASE_SUMS).Length
[IO.File]::WriteAllLines((Join-Path $env:OHBABY_INSTALL_DIR 'called'), [string[]]$lines)
[void][IO.Directory]::CreateDirectory((Join-Path $env:OHBABY_INSTALL_DIR "releases\\$env:OHBABY_INSTALL_VERSION"))
`
  : `#!/bin/sh
# ohbaby-prepare-v1
for name in OHBABY_PREPARE_ONLY OHBABY_EXPECTED_CURRENT OHBABY_INSTALL_VERSION OHBABY_INSTALL_ARCH OHBABY_INSTALL_DIR OHBABY_HOME OHBABY_RELEASE_SUMS OHBABY_RELEASE_BASE_URL OHBABY_NODE_MIRROR GH_TOKEN; do
  eval "printf '%s=%s\\n' $name \\"\\\${$name:-}\\""
done > "$OHBABY_INSTALL_DIR/called"
printf 'sums=%s\\n' "$(($(wc -c < "$OHBABY_RELEASE_SUMS")))" >> "$OHBABY_INSTALL_DIR/called"
mkdir "$OHBABY_INSTALL_DIR/releases/$OHBABY_INSTALL_VERSION"
`;

const line = (text, name = installer) =>
  createHash("sha256").update(text).digest("hex") + "  " + name + "\n";

function serve(t, script, sums = line(script) + line("x", "latest.yml")) {
  const urls = [];
  t.mock.method(globalThis, "fetch", async (url, { signal }) => {
    signal.throwIfAborted();
    urls.push(url);
    const body = { SHA256SUMS: sums, [installer]: script }[
      url.slice(releases.length + 1)
    ];
    return new Response(body, { status: body === undefined ? 404 : 200 });
  });
  return { sums, urls };
}

function installedCli(paths) {
  const { file, installDir } = scriptInstall(paths);
  return {
    called: join(installDir, "called"),
    cli: {
      kind: "script",
      file,
      version: "0.1.28",
      installDir,
      home: paths.home,
      arch: process.arch,
    },
  };
}

test("prepare runs the verified installer of the target, and only to prepare", async (t) => {
  const paths = fixture(t);
  const { cli, called } = installedCli(paths);
  setEnv(t, {
    OHBABY_RELEASE_BASE_URL: "https://example.com",
    OHBABY_NODE_MIRROR: "https://example.com",
    GH_TOKEN: "secret",
  });
  const { sums, urls } = serve(t, PREPARE);
  const { candidateId, ...rest } = await prepareCli(cli, "0.1.29");
  assert.deepEqual(rest, cli);
  assert.equal(typeof candidateId, "string");
  assert.deepEqual(urls.sort(), [
    `${releases}/SHA256SUMS`,
    `${releases}/${installer}`,
  ]);
  const env = Object.fromEntries(
    readFileSync(called, "utf8")
      .trim()
      .split(/\r?\n/)
      .map((entry) => entry.split(/=(.*)/).slice(0, 2)),
  );
  assert.equal(dirname(dirname(env.OHBABY_RELEASE_SUMS)), paths.temp);
  delete env.OHBABY_RELEASE_SUMS;
  assert.deepEqual(env, {
    OHBABY_PREPARE_ONLY: "1",
    OHBABY_EXPECTED_CURRENT: "0.1.28",
    OHBABY_INSTALL_VERSION: "0.1.29",
    OHBABY_INSTALL_ARCH: process.arch,
    OHBABY_INSTALL_DIR: cli.installDir,
    OHBABY_HOME: paths.home,
    OHBABY_RELEASE_BASE_URL: "",
    OHBABY_NODE_MIRROR: "",
    GH_TOKEN: "",
    sums: String(sums.length),
  });
  assert.deepEqual(readdirSync(paths.temp), []);
  const current = readFileSync(join(cli.installDir, "current"), "utf8");
  assert.equal(current, "0.1.28\n");
});

test("an installer that cannot be trusted or cannot prepare never runs", async (t) => {
  const paths = fixture(t);
  const { cli, called } = installedCli(paths);
  const unmarked = PREPARE.replace("prepare-v1", "prepare-v10");
  for (const [script, sums] of [
    [PREPARE, line(PREPARE + "\n")],
    [PREPARE, line(PREPARE, "other.sh")],
    [PREPARE, line(PREPARE) + line(PREPARE)],
    [PREPARE, line(PREPARE) + `damaged  ${installer}\n`],
    [unmarked, line(unmarked)],
    [undefined, line(PREPARE)],
  ]) {
    serve(t, script, sums);
    await assert.rejects(prepareCli(cli, "0.1.29"));
    t.mock.restoreAll();
  }
  serve(t, PREPARE);
  for (const target of ["0.1.28", "0.1.27", "latest", "../0.1.29"])
    await assert.rejects(prepareCli(cli, target));
  writeFileSync(cli.file, win ? "@exit /b 0\r\n" : "#!/bin/sh\n");
  await assert.rejects(prepareCli(cli, "0.1.29"), /has changed/);
  assert.equal(existsSync(called), false);
  assert.deepEqual(readdirSync(paths.temp), []);
});

test("a failed or empty preparation is no success, and its output stays out of the message", async (t) => {
  const paths = fixture(t);
  const { cli } = installedCli(paths);
  serve(
    t,
    "# ohbaby-prepare-v1\n" +
      (win ? "throw 'broken'\n" : "echo broken >&2\nexit 1\n"),
  );
  await assert.rejects(prepareCli(cli, "0.1.29"), (error) => {
    assert.equal(error.message, "The command failed.");
    assert.match(error.cause, /broken/);
    return true;
  });
  t.mock.restoreAll();
  serve(t, "# ohbaby-prepare-v1\nexit 0\n");
  await assert.rejects(prepareCli(cli, "0.1.29"));
  assert.deepEqual(readdirSync(paths.temp), []);
});

test("cancelling ends the installer and what it started", async (t) => {
  const paths = fixture(t);
  const { cli, called } = installedCli(paths);
  const early = AbortSignal.abort(new Error("skipped"));
  serve(t, PREPARE);
  await assert.rejects(prepareCli(cli, "0.1.29", { signal: early }), /skipped/);
  assert.equal(existsSync(called), false);
  t.mock.restoreAll();

  // The child would report back later if it survived.
  serve(
    t,
    win
      ? `# ohbaby-prepare-v1
[IO.File]::WriteAllText((Join-Path $env:OHBABY_INSTALL_DIR 'called'), 'started')
Start-Sleep -Seconds 2
[IO.File]::WriteAllText((Join-Path $env:OHBABY_INSTALL_DIR 'late'), '')
`
      : `# ohbaby-prepare-v1
( sleep 2; : > "$OHBABY_INSTALL_DIR/late" ) &
echo started > "$OHBABY_INSTALL_DIR/called"
wait
`,
  );
  const cancel = new AbortController();
  const preparing = prepareCli(cli, "0.1.29", { signal: cancel.signal });
  const outcome = assert.rejects(preparing, /skipped/);
  for (let i = 0; i < 1_000 && !existsSync(called); i++) await delay(20);
  assert.equal(existsSync(called), true);
  const started = performance.now();
  cancel.abort(new Error("skipped"));
  await outcome;
  assert.ok(performance.now() - started < 2_000);
  await delay(2_500);
  assert.equal(existsSync(join(cli.installDir, "late")), false);
  assert.deepEqual(readdirSync(paths.temp), []);
});
