"use strict";
const { createHash } = require("node:crypto");
const { constants } = require("node:fs");
const {
  access,
  mkdtemp,
  realpath,
  rm,
  stat,
  writeFile,
} = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { delimiter, isAbsolute, join, relative, sep } = require("node:path");
const spawn = require("cross-spawn");
const semver = require("semver");
const { candidateId, launcherMatches } = require("./pending.cjs");
const { runtimeHome } = require("./runtime.cjs");

const windows = process.platform === "win32";
const system32 = join(process.env.SystemRoot || "C:\\Windows", "System32");
const RELEASES =
  "https://github.com/diverHansun/ohbaby-agent/releases/download";
// The first release that answers --install-info and ships packages.
const FIRST_LINKABLE = "0.1.28";
const PACKAGED = ["darwin-arm64", "linux-x64", "linux-arm64", "win32-x64"];
// Downloads and unpacks up to two archives. The installer notices a stalled
// download itself, so this only has to end one that hangs.
const PREPARE_TIMEOUT_MS = 30 * 60_000;
const KILL_DELAY_MS = 5_000;
const OUTPUT_LIMIT = 64 * 1024;
// Neither another program nor the installer needs our credentials, redirected
// downloads or Node options. Modules of PowerShell 7 break Windows PowerShell.
const PRIVATE =
  /^(?:OHBABY|ELECTRON|NODE|NPM)_|^PSModulePath$|KEY|TOKEN|SECRET|PASSW|CREDENTIAL/i;

function exactVersion(value) {
  return (
    typeof value === "string" &&
    /^[0-9][0-9A-Za-z.+-]*$/.test(value) &&
    !!semver.valid(value)
  );
}

function environment(extra) {
  const inherited = Object.entries(process.env).filter(
    ([name]) => !PRIVATE.test(name),
  );
  return { ...Object.fromEntries(inherited), ...extra };
}

// Resolves to what the command printed. Once the timeout or the signal ends
// it, this rejects within a few seconds even if the command does not react.
function run(file, args, { timeout, signal, ...options }) {
  const { promise, resolve, reject } = Promise.withResolvers();
  const child = spawn(file, args, {
    ...options,
    windowsHide: true,
    // A group of its own, so that stopping a script also ends what it started.
    detached: !windows,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let stdout = "";
  let stderr = "";
  let stopped, force;
  child.stdout?.setEncoding("utf8").on("data", (chunk) => {
    stdout = (stdout + chunk).slice(-OUTPUT_LIMIT);
  });
  child.stderr?.setEncoding("utf8").on("data", (chunk) => {
    stderr = (stderr + chunk).slice(-2048);
  });
  function kill(name) {
    try {
      if (windows)
        spawn(
          join(system32, "taskkill.exe"),
          ["/pid", String(child.pid), "/t", "/f"],
          { windowsHide: true, stdio: "ignore" },
        ).on("error", () => child.kill());
      else process.kill(-child.pid, name);
    } catch {
      /* It has already ended. */
    }
  }
  function stop(reason) {
    if (stopped) return;
    stopped = { reason };
    kill("SIGTERM");
    force = setTimeout(() => {
      kill("SIGKILL");
      settle();
    }, KILL_DELAY_MS);
  }
  const cancel = () => stop(signal.reason);
  const timer = setTimeout(
    () => stop(new Error("The command took too long.")),
    timeout,
  );
  function settle(error) {
    clearTimeout(timer);
    clearTimeout(force);
    signal?.removeEventListener("abort", cancel);
    child.stdout?.destroy();
    child.stderr?.destroy();
    if (stopped) reject(stopped.reason);
    else if (error) reject(error);
    else resolve(stdout);
  }
  child.on("error", settle);
  child.once("close", (code) =>
    // The output can name local paths. Keep it out of the message.
    settle(
      code === 0
        ? undefined
        : new Error("The command failed.", { cause: stderr.trim() }),
    ),
  );
  signal?.addEventListener("abort", cancel);
  if (signal?.aborted) cancel();
  return promise;
}

async function findCommand(path) {
  const names = windows
    ? ["ohbaby.exe", "ohbaby.bat", "ohbaby.cmd"]
    : ["ohbaby"];
  const self = await realpath(process.execPath).catch(() => process.execPath);
  const resources = process.resourcesPath;
  const own =
    resources && (await realpath(resources).catch(() => resources)) + sep;
  for (const dir of path.split(delimiter).filter(isAbsolute)) {
    for (const name of names) {
      const file = join(dir, name);
      try {
        await access(file, constants.X_OK);
        if (!(await stat(file)).isFile()) continue;
        const target = await realpath(file);
        if (target !== self && !(own && target.startsWith(own))) return file;
      } catch {
        /* Not an executable on this PATH. */
      }
    }
  }
}

// Looks only at the command a terminal would run. A broken first launcher does
// not authorize us to update a different installation. Resolves to null only if
// there is no command, and never rejects.
async function detectCli(
  path = process.env.PATH || "",
  // The first start on a Raspberry Pi took more than 8 seconds.
  timeout = windows ? 30_000 : 10_000,
) {
  const file = await findCommand(path);
  if (!file) return null;
  const cli = { kind: "other", file };
  const deadline = performance.now() + timeout;
  const home = process.env.OHBABY_HOME;
  const env = environment({
    ...(home === undefined ? {} : { OHBABY_HOME: home }),
    OHBABY_NO_UPDATE_CHECK: "1",
  });
  const ask = async (question) => {
    const left = Math.max(1, deadline - performance.now());
    return (await run(file, [question], { env, timeout: left })).trim();
  };
  try {
    const version = await ask("--version");
    if (!exactVersion(version)) return cli;
    cli.version = version;
    // An older release may open the TUI when it gets an argument it does not know.
    if (semver.lt(version, FIRST_LINKABLE)) return cli;
    const info = JSON.parse(await ask("--install-info"));
    if (info.version !== version) return cli;
    if (info.kind === "npm") return { ...cli, kind: "npm" };
    if (
      info.kind === "script" &&
      PACKAGED.includes(`${process.platform}-${info.arch}`) &&
      isAbsolute(info.installDir) &&
      isAbsolute(info.home) &&
      relative(await realpath(runtimeHome()), info.home) === "" &&
      (await launcherMatches(file, info.installDir))
    ) {
      const { installDir, home, arch } = info;
      return { ...cli, kind: "script", installDir, home, arch };
    }
  } catch {
    /* No clear answer. Leave this installation to the user. */
  }
  return cli;
}

async function download(url, signal) {
  // Chromium's network stack follows the system proxy, like the App's updater.
  const request =
    process.type === "browser" ? require("electron").net.fetch : fetch;
  const limit = AbortSignal.timeout(60_000);
  const response = await request(url, {
    cache: "no-store",
    credentials: "omit",
    signal: signal ? AbortSignal.any([signal, limit]) : limit,
  });
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`);
  return Buffer.from(await response.arrayBuffer());
}

// The release lists the script exactly once, and the script says that it can
// prepare. An older one would ignore the request and install right away.
function assertInstaller(name, script, sums) {
  const listed = sums
    .toString("utf8")
    .split(/\r?\n/)
    .map((line) => line.split(/\s+\*?/))
    .filter((fields) => fields[1] === name);
  const digest = createHash("sha256").update(script).digest("hex");
  if (listed.length !== 1 || listed[0][0].toLowerCase() !== digest)
    throw new Error("The installer does not match its release.");
  if (!/^# ohbaby-prepare-v1\r?$/m.test(script.toString("utf8")))
    throw new Error("The installer cannot prepare an update.");
}

// Adds the target release next to the active one while ohbaby keeps running.
// Only the first start of the new App may switch to it.
async function prepareCli(cli, target, { signal } = {}) {
  if (!exactVersion(target) || !semver.gt(target, cli.version))
    throw new Error("Invalid update version.");
  const name = windows ? "install.ps1" : "install.sh";
  const from = `${RELEASES}/v${target}`;
  const [sums, script] = await Promise.all([
    download(`${from}/SHA256SUMS`, signal),
    download(`${from}/${name}`, signal),
  ]);
  assertInstaller(name, script, sums);
  const dir = await mkdtemp(join(tmpdir(), "ohbaby-prepare-"));
  try {
    const sumsFile = join(dir, "SHA256SUMS");
    const scriptFile = join(dir, name);
    await writeFile(sumsFile, sums, { flag: "wx", mode: 0o600 });
    await writeFile(scriptFile, script, { flag: "wx", mode: 0o600 });
    // The user may have replaced the command since it was detected.
    if (!(await launcherMatches(cli.file, cli.installDir)))
      throw new Error("The CLI installation has changed.");
    signal?.throwIfAborted();
    const [shell, ...args] = windows
      ? [
          join(system32, "WindowsPowerShell\\v1.0\\powershell.exe"),
          "-NoProfile",
          "-NonInteractive",
          "-ExecutionPolicy",
          "Bypass",
          "-File",
        ]
      : ["/bin/sh"];
    await run(shell, [...args, scriptFile], {
      cwd: dir,
      timeout: PREPARE_TIMEOUT_MS,
      signal,
      env: environment({
        OHBABY_PREPARE_ONLY: "1",
        OHBABY_EXPECTED_CURRENT: cli.version,
        OHBABY_INSTALL_VERSION: target,
        OHBABY_INSTALL_ARCH: cli.arch,
        OHBABY_INSTALL_DIR: cli.installDir,
        OHBABY_HOME: cli.home,
        OHBABY_RELEASE_SUMS: sumsFile,
      }),
    });
    const id = await candidateId(cli.installDir, target);
    signal?.throwIfAborted();
    return { ...cli, candidateId: id };
  } finally {
    // Leftovers in the temporary directory do not undo a finished preparation.
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(
      () => undefined,
    );
  }
}

module.exports = { exactVersion, detectCli, prepareCli };
