"use strict";
const { t } = require("./language.cjs");

const semver = require("semver");
const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { mkdir, readFile, realpath } = require("node:fs/promises");
const { homedir } = require("node:os");
const { basename, isAbsolute, join, resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

const HOST = "127.0.0.1";
const STARTUP_TIMEOUT_MS = 45_000;
const REASONS = {
  identity: "identity",
  record: "metadata",
  timeout: "startTimeout",
};

// A failure the user can clear and retry. The text is only a fallback: raw
// errors from the service never reach a dialog.
function startupError({ startupReason, pid, fileName }) {
  const error = new Error(t(REASONS[startupReason]));
  error.startupReason = startupReason;
  if (Number.isSafeInteger(pid)) error.pid = pid;
  if (typeof fileName === "string") error.fileName = basename(fileName);
  return error;
}

function localized(error) {
  return Object.hasOwn(REASONS, error?.startupReason ?? "")
    ? startupError(error)
    : error;
}

// Share the service's own reading of its records without loading the service.
// Like the language files, these two modules run from source in development.
function loadRecords(packaged, cli) {
  const [agent, server] = packaged
    ? [
        "ohbaby-agent/dist/process-identity.js",
        "ohbaby-server/dist/startup-records.js",
      ]
    : [
        "ohbaby-agent/src/shell/process-identity.ts",
        "ohbaby-server/src/runtime/daemon/startup-records.ts",
      ];
  const root = !packaged
    ? resolve(__dirname, "../../../packages")
    : process.resourcesPath
      ? join(process.resourcesPath, "runtime", "node_modules")
      : resolve(cli, "..");
  const { matchRecordedProcess: matchProcess } = require(join(root, agent));
  const { inspectInstallation, readStartupRecords, waitForDaemon } = require(
    join(root, server),
  );
  return {
    inspectInstallation,
    matchProcess,
    readStartupRecords,
    waitForDaemon,
  };
}

async function readRecord(path) {
  const text = await readFile(path, "utf8").catch((error) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    // A malformed state file may contain the bearer token.
    throw new Error(t("metadata"));
  }
}

function alive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false;
    throw error;
  }
}

function runtimeHome() {
  const home = process.env.OHBABY_HOME?.trim() || join(homedir(), ".ohbaby");
  if (!isAbsolute(home)) throw new Error(t("home"));
  return home;
}

// Whether the records allow replacing the app. Shares the CLI's rules, and
// never contacts or stops a service.
async function checkInstallation({ app, waitMs }) {
  const { inspectInstallation, matchProcess } = loadRecords(app.isPackaged);
  return inspectInstallation({ home: runtimeHome(), matchProcess, waitMs });
}

function assertCompatible(state, version) {
  if (state.packageVersion !== version) {
    const error = new Error(
      t("incompatible", {
        running: state.packageVersion ?? t("unknown"),
        version,
      }),
    );
    if (
      semver.valid(state.packageVersion) &&
      semver.valid(version) &&
      semver.gt(state.packageVersion, version)
    )
      error.updateAvailable = true;
    throw error;
  }
  if (
    state.host !== HOST ||
    !Number.isInteger(state.port) ||
    state.port < 1 ||
    state.port > 65535
  ) {
    throw new Error(t("host"));
  }
}

function launch(cliDir, home, cwd, packaged, signal) {
  const node =
    process.platform === "linux"
      ? packaged
        ? resolve(cliDir, "../../node")
        : process.env.npm_node_execpath
      : undefined;
  const electron = !node && process.versions.electron;
  const env = {
    ...process.env,
    OHBABY_HOME: home,
    OHBABY_NO_UPDATE_CHECK: "1",
  };
  if (electron) env.ELECTRON_RUN_AS_NODE = "1";
  else delete env.ELECTRON_RUN_AS_NODE;
  delete env.OHBABY_DESKTOP;
  delete env.OHBABY_DESKTOP_KEY;
  env.OHBABY_SHARED_DAEMON = "1";
  // ELECTRON_RUN_AS_NODE still advertises Electron to yargs, which otherwise
  // mistakes the CLI script path for a subcommand. Keep paths out of the
  // bootstrap code and preserve the CLI's normal direct-entry lifecycle.
  const bootstrap = electron
    ? [
        "-e",
        'process.defaultApp = true; import(require("node:url").pathToFileURL(process.argv[1]).href)',
        "--",
      ]
    : [];
  const child = spawn(
    node || process.execPath,
    [
      ...bootstrap,
      join(cliDir, "dist", "bin.js"),
      "serve",
      "--no-open",
      "--host",
      HOST,
    ],
    {
      cwd,
      env,
      windowsHide: true,
      detached: true,
      stdio: ["ignore", "ignore", "pipe", "ipc"],
    },
  );
  let diagnostics = "";
  let refusal;
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    diagnostics = (diagnostics + chunk).slice(-2048);
  });
  return new Promise((resolveReady, reject) => {
    let settled = false;
    // Stop listening on every outcome. The service itself keeps running and
    // exits on its own when nobody uses it.
    function finish(error, ready) {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", expire);
      child.stderr.destroy();
      if (child.connected) child.disconnect();
      child.unref();
      if (error) reject(error);
      else resolveReady(ready);
    }
    const expire = () => finish(signal.reason);
    signal.addEventListener("abort", expire);
    if (signal.aborted) expire();
    child.once("error", finish);
    child.once("close", (code) =>
      finish(
        refusal ??
          Object.assign(
            new Error(diagnostics.trim() || t("exitCode", { code })),
            { exitCode: code },
          ),
      ),
    );
    child.on("message", (message) => {
      if (Object.hasOwn(REASONS, message?.startupReason ?? ""))
        refusal = startupError(message);
      if (message?.ready && !message.pidToken)
        return finish(new Error(t("handshake")));
      if (message?.ready)
        finish(undefined, {
          child,
          // What proves this service is ours when the system cannot.
          daemon: {
            pid: child.pid,
            token: message.pidToken,
            isRunning: () =>
              child.exitCode === null && child.signalCode === null,
          },
          cleanupUnconfirmed: message.cleanupUnconfirmed === true,
        });
    });
  });
}

// Requests keep their own short limit, and startup can cut it shorter still.
function limit(signal) {
  const own = AbortSignal.timeout(8_000);
  return signal ? AbortSignal.any([own, signal]) : own;
}

function request(url, options, signal) {
  return fetch(url, { ...options, redirect: "error", signal: limit(signal) });
}

// One deadline covers checks, launch, attach and page verification. When it
// passes, only this attempt ends: no lock, process or shared service is touched
// and whatever still arrives late is dropped.
async function startRuntime({ timeoutMs = STARTUP_TIMEOUT_MS, ...options }) {
  const attempt = new AbortController();
  const timer = setTimeout(
    () => attempt.abort(startupError({ startupReason: "timeout" })),
    timeoutMs,
  );
  try {
    return await Promise.race([
      connect(options, attempt.signal),
      // A stuck file or process query must not outlast the deadline either.
      new Promise((_, reject) =>
        attempt.signal.addEventListener("abort", () =>
          reject(attempt.signal.reason),
        ),
      ),
    ]);
  } catch (error) {
    throw localized(error);
  } finally {
    clearTimeout(timer);
  }
}

async function connect(
  { app, workspace, cliDir, onExit, frontend = "desktop" },
  signal,
) {
  const home = runtimeHome();
  const directory = workspace || join(home, "workspace", "default");
  if (!workspace) await mkdir(directory, { mode: 0o700, recursive: true });
  const cwd = await realpath(directory);
  const cli =
    cliDir ??
    (app.isPackaged
      ? join(process.resourcesPath, "runtime", "node_modules", "ohbaby-cli")
      : resolve(__dirname, "../../../packages/ohbaby-cli"));
  const version = (await readRecord(join(cli, "package.json")))?.version;
  if (!version) throw new Error(t("missingVersion"));
  const index = await readFile(join(cli, "dist", "web", "index.html"), "utf8");
  const records = loadRecords(app.isPackaged, cli);
  const paths = {
    pidPath: join(home, "server", "daemon.pid"),
    statePath: join(home, "server", "daemon-state.json"),
  };
  const find = (daemon) =>
    records.waitForDaemon({
      ...paths,
      matchProcess: records.matchProcess,
      launched: daemon,
      signal,
    });
  let state = await find();
  signal.throwIfAborted();
  let launched;
  if (!state) {
    let failure;
    try {
      launched = await launch(cli, home, cwd, app.isPackaged, signal);
    } catch (error) {
      signal.throwIfAborted();
      if (error.exitCode === 78) throw error;
      failure = error;
    }
    // Another launcher may have won. Look for its service, but do not launch again.
    state = await find(launched?.daemon);
    if (!state) throw failure ?? new Error(t("newService"));
  }
  assertCompatible(state, version);
  if (!state.shared) throw new Error(t("inUse"));
  const own =
    launched?.daemon.pid === state.pid &&
    launched.daemon.token === state.pidToken;
  const child = own ? launched.child : undefined;
  const origin = `http://${HOST}:${state.port}`;
  const desktop = frontend === "desktop";
  const key = randomBytes(32).toString("hex");
  const desktopKey = desktop ? key : undefined;
  const credentials = { role: desktop ? "desktop" : "foreground", key };
  const headers = {
    authorization: `Bearer ${state.authToken}`,
    "content-type": "application/json",
    ...(desktopKey ? { "x-ohbaby-desktop-key": desktopKey } : {}),
  };
  const post = (action, body = {}, signal = AbortSignal.timeout(8_000)) =>
    fetch(`${origin}/api/service/${action}`, {
      method: "POST",
      redirect: "error",
      signal,
      headers,
      body: JSON.stringify({ pidToken: state.pidToken, ...body }),
    });
  signal.throwIfAborted();
  const control = new AbortController();
  const expire = () => control.abort(signal.reason);
  signal.addEventListener("abort", expire);
  const timeout = setTimeout(() => control.abort(new Error(t("attach"))), 8000);
  let stream;
  try {
    const result = await post(
      "attach",
      { ...credentials, protocol: 1, packageVersion: version },
      control.signal,
    );
    if (!result.ok || !result.body) throw new Error(t("attach"));
    stream = result.body.pipeThrough(new TextDecoderStream()).getReader();
    let line = "";
    while (!line.includes("\n")) {
      const chunk = await stream.read();
      if (chunk.done || line.length > 4096) throw new Error(t("handshake"));
      line += chunk.value;
    }
    const hello = JSON.parse(line.split("\n")[0]);
    if (!hello.ok || hello.packageVersion !== version || hello.protocol !== 1)
      throw new Error(t("compatibility"));
    await verify(signal);
    signal.throwIfAborted();
  } catch (error) {
    control.abort();
    throw error;
  } finally {
    clearTimeout(timeout);
  }
  const url = `${origin}/#${new URLSearchParams({ directory: cwd })}`;

  async function checkIdentity(signal) {
    const current = await records
      .readStartupRecords({ ...paths, signal })
      .catch((error) => {
        throw localized(error);
      });
    if (
      current.lock?.pid !== state.pid ||
      current.lock.token !== state.pidToken ||
      current.lock.startToken !== state.startToken ||
      (own
        ? !launched.daemon.isRunning()
        : (await records.matchProcess(state, { signal })) !== "same")
    )
      throw new Error(t("lock"));
    if (
      current.state?.status !== "running" ||
      current.state.pid !== state.pid ||
      current.state.pidToken !== state.pidToken ||
      current.state.startToken !== state.startToken ||
      current.state.port !== state.port ||
      !current.state.shared ||
      current.state.authToken !== state.authToken
    )
      throw new Error(t("changed"));
  }

  const assertTrusted = () => verify();

  async function verify(signal) {
    await checkIdentity(signal);
    // A successful response must contain the daemon's independent API token.
    const response = await request(
      origin,
      { headers: desktopKey ? { "x-ohbaby-desktop-key": desktopKey } : {} },
      signal,
    );
    const html = await response.text();
    const injection = /<script>window\.__OHBABY__=([^<]+);<\/script>/.exec(
      html,
    );
    let bootstrap;
    try {
      if (injection) bootstrap = JSON.parse(injection[1]);
    } catch {
      // Treat an invalid bootstrap like any other untrusted page.
    }
    const template = injection && html.replace(injection[0], "");
    if (
      !response.ok ||
      bootstrap?.token !== state.authToken ||
      bootstrap.baseUrl !== "" ||
      !template ||
      template !== index
    ) {
      throw new Error(t("web"));
    }
  }

  let stopping = false;
  let ended = false;
  let expectedExit = false;
  function reportExit() {
    if (ended && !stopping)
      onExit?.(expectedExit ? undefined : new Error(t("exit")));
  }
  void (async () => {
    let tail = "";
    try {
      for (;;) {
        const { done, value } = await stream.read();
        if (done) break;
        tail = (tail + value).slice(-256);
        if (tail.includes('{"stopped":true}')) expectedExit = true;
      }
    } catch {
      /* the service ended without completing the response */
    }
    ended = true;
    reportExit();
  })();

  // Resolves to the reason the service keeps running, or to undefined once it
  // may be stopping.
  async function requestStop(confirmation) {
    let sent = false;
    try {
      await checkIdentity();
      const response = await post("status", { mode: "update" });
      if (!response.ok) throw new Error(t("active"));
      const usage = await response.json();
      if (
        usage.desktop !== true ||
        !Array.isArray(usage.reasons) ||
        !usage.confirmation
      )
        throw new Error(t("access"));
      if (usage.reasons.length) return { status: "busy" };
      if (
        (usage.foreground || usage.web || usage.tui) &&
        confirmation !== usage.confirmation
      )
        return { status: "confirm", confirmation: usage.confirmation };
      if (confirmation && confirmation !== usage.confirmation)
        return {
          status: "busy",
          notice: "connections",
        };
      await checkIdentity();
      stopping = true;
      sent = true;
      const result = await post("stop", { mode: "update", confirmation });
      const body = await result.json();
      if (result.status >= 400 && result.status < 500 && body.ok === false) {
        stopping = false;
        reportExit();
        return {
          status: "busy",
          notice: "activity",
        };
      }
    } catch (error) {
      if (!sent) return { status: "busy", message: error.message };
      // Losing the acknowledgement does not undo a shutdown. Keep the
      // expected-exit handler suppressed until the original PID has exited.
    }
  }

  async function stopForUpdate(confirmation) {
    // After a timeout the control stream has ended and nobody is left to ask.
    // A retry only keeps watching the same process.
    const refused = ended ? undefined : await requestStop(confirmation);
    if (refused) return refused;
    for (let i = 0; i < 250; i++) {
      // Windows can report a dead PID before Node delivers the child's exit code.
      const owned = child?.pid === state.pid;
      // Another program may take over the PID. Asking the system for its
      // identity is slow on macOS, so do that about once a second.
      if (
        owned
          ? child.exitCode !== null || child.signalCode !== null
          : !alive(state.pid) ||
            (i % 20 === 19 && (await records.matchProcess(state)) === "gone")
      ) {
        try {
          const report = await readRecord(
            join(home, "server", "daemon-shutdown.json"),
          );
          if (
            report?.pid === state.pid &&
            report.pidToken === state.pidToken &&
            report.cleanup?.status === "confirmed" &&
            (!owned || child.exitCode === 0)
          )
            return { status: "stopped", exited: true };
        } catch {
          /* unconfirmed cleanup after a verified exit */
        }
        return { status: "unclean", exited: true };
      }
      await delay(50);
    }
    return { status: "unclean", exited: false, notice: "timeout" };
  }

  let shutdown;
  function stop() {
    if (ended) return Promise.resolve(true);
    return (shutdown ??= (async () => {
      stopping = true;
      try {
        await checkIdentity();
        const result = await post("release", credentials);
        if (result.status === 409 && (await result.json()).busy === true) {
          stopping = false;
          shutdown = undefined;
          reportExit();
          return false;
        }
        if (!result.ok) throw new Error(t("release"));
        control.abort();
        // A successful last-client release starts shutdown after the HTTP
        // response. Do not let a quick relaunch attach to a retiring daemon.
        if ((await result.json()).stopping) {
          for (let i = 0; i < 250 && alive(state.pid); i++) await delay(50);
        }
        return true;
      } catch (error) {
        stopping = false;
        shutdown = undefined;
        if (ended) return true;
        throw error;
      }
    })());
  }

  return {
    url,
    origin,
    desktopKey,
    assertTrusted,
    stop,
    stopForUpdate,
    // Only for the launcher that started this service.
    ...(own && launched.cleanupUnconfirmed ? { cleanupUnconfirmed: true } : {}),
  };
}

module.exports = { startRuntime, checkInstallation };
