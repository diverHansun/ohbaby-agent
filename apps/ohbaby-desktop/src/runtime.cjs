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
// How long to watch a service that agreed to stop.
const EXIT_WAIT_MS = 12_500;
const IMPACT = [
  "runs",
  "backgroundJobs",
  "terminals",
  "interactions",
  "queued",
];
const REASONS = {
  identity: "identity",
  record: "metadata",
  timeout: "startTimeout",
  olderService: "olderService",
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

// Electron reads the backend from an archive. The Linux package runs it with a
// standalone Node, which needs ordinary files.
function bundledModules() {
  return join(
    process.resourcesPath,
    process.platform === "linux" ? "runtime" : "runtime.asar",
    "node_modules",
  );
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
      ? bundledModules()
      : resolve(cli, "..");
  const { matchRecordedProcess: matchProcess } = require(join(root, agent));
  const {
    inspectInstallation,
    parseShutdownReport,
    readStartupRecords,
    waitForDaemon,
  } = require(join(root, server));
  return {
    inspectInstallation,
    matchProcess,
    parseShutdownReport,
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

// Only a complete answer may be shown to the user and confirmed.
function confirmable({ confirmation, impact }) {
  const counts = IMPACT.map((name) => impact?.[name]);
  return (
    typeof confirmation === "string" &&
    confirmation !== "" &&
    counts.every((count) => Number.isSafeInteger(count) && count >= 0) &&
    counts.some((count) => count > 0)
  );
}

function sameRun(left, right) {
  return left?.pid === right.pid && left.pidToken === right.pidToken;
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code !== "ESRCH";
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

// The lock of the CLI's install scripts, taken by the code bundled with this
// app. Resolves to a function that releases it.
function lockInstallation({ app, installDir }) {
  const { acquireInstallLock } = require(
    app.isPackaged
      ? join(bundledModules(), "ohbaby-cli/dist/install/install-lock.js")
      : resolve(
          __dirname,
          "../../../packages/ohbaby-cli/src/install/install-lock.ts",
        ),
  );
  return acquireInstallLock(installDir);
}

function assertCompatible(state, version) {
  const running = state.packageVersion;
  if (running !== version) {
    const comparable = semver.valid(running) && semver.valid(version);
    // An older CLI may have started it. The user can quit it there and retry.
    if (comparable && semver.lt(running, version))
      throw startupError({ startupReason: "olderService", pid: state.pid });
    const error = new Error(
      t("incompatible", { running: running ?? t("unknown"), version }),
    );
    if (comparable && semver.gt(running, version)) error.updateAvailable = true;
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
  // Inherited from a terminal, this would hide the archived backend.
  delete env.ELECTRON_NO_ASAR;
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
// and whatever still arrives late is dropped. The caller's signal ends the
// attempt the same way. Once this resolves, use detach() instead.
async function startRuntime({
  timeoutMs = STARTUP_TIMEOUT_MS,
  signal,
  ...options
}) {
  const attempt = new AbortController();
  const cancel = () => attempt.abort(signal.reason);
  signal?.addEventListener("abort", cancel);
  if (signal?.aborted) cancel();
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
    signal?.removeEventListener("abort", cancel);
  }
}

async function connect(
  {
    app,
    workspace,
    cliDir,
    onExit,
    frontend = "desktop",
    pathReady,
    exitWaitMs = EXIT_WAIT_MS,
  },
  signal,
) {
  const home = runtimeHome();
  const directory = workspace || join(home, "workspace", "default");
  if (!workspace) await mkdir(directory, { mode: 0o700, recursive: true });
  const cwd = await realpath(directory);
  const cli =
    cliDir ??
    (app.isPackaged
      ? join(bundledModules(), "ohbaby-cli")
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
  let launched, failure;
  let launching = false;
  // Finds the running service, or launches one. At most one launch per attempt.
  async function locate() {
    let found = await find(launched?.daemon);
    signal.throwIfAborted();
    if (!found && !launching) {
      launching = true;
      try {
        await pathReady;
        signal.throwIfAborted();
        launched = await launch(cli, home, cwd, app.isPackaged, signal);
      } catch (error) {
        signal.throwIfAborted();
        if (error.exitCode === 78) throw error;
        failure = error;
      }
      // Another launcher may have won. Look for its service instead.
      found = await find(launched?.daemon);
    }
    if (!found) throw failure ?? new Error(t("newService"));
    assertCompatible(found, version);
    if (!found.shared) throw new Error(t("inUse"));
    return found;
  }

  const desktop = frontend === "desktop";
  const key = randomBytes(32).toString("hex");
  const desktopKey = desktop ? key : undefined;
  const credentials = { role: desktop ? "desktop" : "foreground", key };
  // The service this App talks to, and its process if this App launched it.
  let state, child, origin;
  const post = (action, body = {}, signal = AbortSignal.timeout(8_000)) =>
    fetch(`${origin}/api/service/${action}`, {
      method: "POST",
      redirect: "error",
      signal,
      headers: {
        authorization: `Bearer ${state.authToken}`,
        "content-type": "application/json",
        ...(desktopKey ? { "x-ohbaby-desktop-key": desktopKey } : {}),
      },
      body: JSON.stringify({ pidToken: state.pidToken, ...body }),
    });

  // Opens the control connection that keeps the service running for this App.
  async function attach() {
    signal.throwIfAborted();
    const control = new AbortController();
    const expire = () => control.abort(signal.reason);
    signal.addEventListener("abort", expire);
    const timeout = setTimeout(
      () => control.abort(new Error(t("attach"))),
      8000,
    );
    try {
      const result = await post(
        "attach",
        { ...credentials, protocol: 1, packageVersion: version },
        control.signal,
      );
      if (result.status === 409)
        return { refusal: Object(await result.json().catch(() => ({}))) };
      if (!result.ok || !result.body) throw new Error(t("attach"));
      const stream = result.body
        .pipeThrough(new TextDecoderStream())
        .getReader();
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
      return { control, stream, rest: line.slice(line.indexOf("\n") + 1) };
    } catch (error) {
      control.abort();
      throw error;
    } finally {
      clearTimeout(timeout);
      signal.removeEventListener("abort", expire);
    }
  }

  // Where to connect after a refusal. A 409 alone is no reason to try again.
  async function afterRefusal({ checking, alreadyRunning }) {
    if (alreadyRunning === true) throw new Error(t("attach"));
    // The service says that it is only checking whether it may stop.
    if (checking === true) {
      await delay(250);
      return locate();
    }
    // It may have begun to stop, which its records show a moment later.
    const until = performance.now() + 1_000;
    while (performance.now() < until) {
      await delay(50);
      const found = await locate();
      if (!sameRun(found, state)) return found;
    }
    throw new Error(t("attach"));
  }

  let control, stream, rest;
  for (let found = await locate(); !control; ) {
    state = found;
    origin = `http://${HOST}:${state.port}`;
    child =
      launched?.daemon.pid === state.pid &&
      launched.daemon.token === state.pidToken
        ? launched.child
        : undefined;
    const connection = await attach();
    ({ control, stream, rest } = connection);
    if (!control) found = await afterRefusal(connection.refusal);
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
      (child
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

  // Aborted once the control connection has ended or announced a stop.
  const closed = new AbortController();
  // Resolves with the first reliable sign that the service is stopping. Losing
  // the connection is not one.
  const accepted = Promise.withResolvers();
  let acceptedAt;
  // A stop requested here may take effect, so its end is no surprise.
  let requested = false;
  let detached = false;
  function accept() {
    acceptedAt ??= performance.now();
    accepted.resolve({ status: "stopping" });
    return { status: "stopping" };
  }
  function reportExit() {
    if (closed.signal.aborted && !requested && !detached)
      onExit?.(acceptedAt === undefined ? new Error(t("exit")) : undefined);
  }
  function refused() {
    requested = false;
    reportExit();
  }
  void (async () => {
    // The hello and stop notice can arrive in one read.
    let tail = rest;
    try {
      while (!tail.includes('{"stopped":true}')) {
        const { done, value } = await stream.read();
        if (done) return;
        tail = (tail + value).slice(-256);
      }
      accept();
    } catch {
      /* the service ended without completing the response */
    } finally {
      closed.abort();
      reportExit();
    }
  })();

  async function hasExited(signal) {
    // Windows can report a dead PID before Node delivers the child's exit code.
    if (child) return child.exitCode !== null || child.signalCode !== null;
    return (await records.matchProcess(state, { signal })) === "gone";
  }

  async function readCleanup() {
    const report = await readFile(
      join(home, "server", "daemon-shutdown.json"),
      "utf8",
    )
      .then(records.parseShutdownReport)
      .catch(() => undefined);
    if (!sameRun(report, state)) return "unknown";
    const status = report.cleanup?.status;
    if (status === "unconfirmed") return status;
    return status === "confirmed" && (!child || child.exitCode === 0)
      ? status
      : "unknown";
  }

  // The one look at the original process, shared by quitting and updating.
  // Waiting, system queries and reading the report all count against the limit.
  async function watchExit(ms) {
    const signal = AbortSignal.timeout(Math.ceil(ms));
    const seen = { exited: false, cleanup: "unknown" };
    async function look() {
      let recheckAt = performance.now() + 1_000;
      while (!signal.aborted) {
        // Another program may take over the PID. Asking the system for its
        // identity is slow on macOS, so do that about once a second.
        if (child || !alive(state.pid) || performance.now() >= recheckAt) {
          recheckAt = performance.now() + 1_000;
          if (await hasExited(signal)) {
            seen.exited = true;
            seen.cleanup = await readCleanup();
            return;
          }
        }
        await delay(50);
      }
    }
    const expired = new Promise((resolve) =>
      signal.addEventListener("abort", resolve, { once: true }),
    );
    await Promise.race([look().catch(() => expired), expired]);
    // A copy, so that nothing arriving later can change the answer.
    return { ...seen };
  }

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
      // Quitting ends a terminal nobody can find, unless ohbaby serve runs too.
      if (usage.reasons.length)
        return {
          status: "busy",
          hint: usage.foreground ? "waitShared" : "waitAlone",
        };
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
      requested = true;
      sent = true;
      const result = await post("stop", { mode: "update", confirmation });
      const body = await result.json();
      if (result.status >= 400 && result.status < 500 && body.ok === false) {
        refused();
        return {
          status: "busy",
          notice: "activity",
        };
      }
    } catch {
      if (!sent) return { status: "busy", notice: "verify" };
      // Losing the acknowledgement does not undo a shutdown. Keep the
      // expected-exit handler suppressed until the original PID has exited.
    }
  }

  async function stopForUpdate(confirmation) {
    // After a timeout the control stream has ended and nobody is left to ask.
    // A retry only keeps watching the same process.
    const refusal =
      acceptedAt !== undefined || closed.signal.aborted
        ? undefined
        : await requestStop(confirmation);
    if (refusal && !closed.signal.aborted) return refusal;
    const { exited, cleanup } = await watchExit(exitWaitMs);
    if (!exited) return { status: "unclean", exited, notice: "timeout" };
    return { status: cleanup === "confirmed" ? "stopped" : "unclean", exited };
  }

  // Asks the service to let this App quit. The answer is one of:
  // - detached: only this App was disconnected, the service keeps running.
  // - stopping: the service is ending. This cannot be taken back.
  // - confirm: quitting would end or keep the work counted in `impact`.
  // - failed: the check did not succeed and nothing was stopped.
  // - unknown: a stop may or may not take effect. Only recheck() may follow.
  async function stop(confirmation) {
    if (detached || closed.signal.aborted) return recheck();
    try {
      await checkIdentity(limit());
    } catch {
      return recheck();
    }
    requested = true;
    const reply = post("release", { ...credentials, confirmation }).then(
      async (response) => {
        const body = await response.json();
        if (response.ok && body.stopping === true) return accept();
        if (response.ok && body.detached === true) return detach();
        if (response.ok || response.status >= 500 || body.ok !== false)
          throw new Error("Unclear reply");
        refused();
        if (response.status !== 409 || !confirmable(body))
          return { status: "failed" };
        const { impact, changed } = body;
        return {
          status: "confirm",
          confirmation: body.confirmation,
          changed: changed === true,
          impact,
        };
      },
    );
    // The control connection may announce the stop before the reply arrives.
    return Promise.race([reply, accepted.promise]).catch(recheck);
  }

  // Finds out what became of the original service. Read-only: it never repeats
  // a request and never contacts a service that replaced this one.
  async function recheck() {
    if (detached) return { status: "detached" };
    const signal = limit();
    try {
      if (acceptedAt !== undefined || (await hasExited(signal)))
        return accept();
      const current = await records.readStartupRecords({ ...paths, signal });
      if (sameRun(current.state, state) && current.state.status !== "running")
        return accept();
      await checkIdentity(signal);
      const response = await post(
        "status",
        { mode: "desktop-exit", key },
        signal,
      );
      const usage = await response.json();
      if (usage.desktopAttached === true && !closed.signal.aborted) {
        refused();
        return { status: "failed" };
      }
      if (usage.desktopAttached === false) {
        // Our connection ends either way, and says so first if it is a stop.
        await delay(1_000, undefined, { signal: closed.signal }).catch(
          () => undefined,
        );
        if (acceptedAt === undefined && usage.foreground === true)
          return detach();
      }
    } catch {
      /* nothing was proven */
    }
    if (acceptedAt !== undefined) return accept();
    return {
      status: requested || closed.signal.aborted ? "unknown" : "failed",
    };
  }

  // Only after "stopping". Counts from the first sign of it, not from the call.
  function waitForExit() {
    return watchExit(Math.max(1, acceptedAt + exitWaitMs - performance.now()));
  }

  // Ends only this App's connection, without asking for a stop. The service
  // decides on its own what happens when nobody is connected.
  function detach() {
    detached = true;
    control.abort();
    return { status: "detached" };
  }

  return {
    url,
    origin,
    desktopKey,
    assertTrusted,
    closed: closed.signal,
    stop,
    recheck,
    waitForExit,
    detach,
    stopForUpdate,
    // Only for the launcher that started this service.
    ...(child && launched.cleanupUnconfirmed
      ? { cleanupUnconfirmed: true }
      : {}),
  };
}

module.exports = {
  startRuntime,
  checkInstallation,
  lockInstallation,
  runtimeHome,
};
