"use strict";
const { t } = require("./language.cjs");

const semver = require("semver");
const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { mkdir, readFile, realpath } = require("node:fs/promises");
const { homedir } = require("node:os");
const { isAbsolute, join, resolve } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");

const HOST = "127.0.0.1";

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

async function hasLiveDaemon() {
  const base = join(runtimeHome(), "server");
  const lock = await readRecord(join(base, "daemon.pid"));
  if (
    lock !== undefined &&
    (!Number.isSafeInteger(lock?.pid) || lock.pid <= 0 || !lock.token)
  )
    throw new Error(t("identity"));
  if (alive(lock?.pid)) return true;
  const state = await readRecord(join(base, "daemon-state.json"));
  if (
    state === undefined ||
    state?.status === "stopped" ||
    state?.status === "crashed"
  )
    return false;
  if (!Number.isSafeInteger(state?.pid) || state.pid <= 0)
    throw new Error(t("process"));
  return alive(state.pid);
}

async function readIdentity(home, version, waitForStartup = false) {
  const serverDir = join(home, "server");
  let state = await readRecord(join(serverDir, "daemon-state.json"));
  const lock = await readRecord(join(serverDir, "daemon.pid"));
  if (
    (state?.status === "running" || state?.status === "stopping") &&
    state.pid !== lock?.pid &&
    alive(state.pid)
  )
    throw new Error(t("lock"));
  if (!alive(lock?.pid)) return undefined;
  if (waitForStartup) {
    for (let i = 0; i < 450 && state?.pid !== lock.pid; i++) {
      if (!alive(lock.pid)) return undefined;
      await delay(100);
      state = await readRecord(join(serverDir, "daemon-state.json"));
    }
  }
  if (
    state?.status !== "running" ||
    state.pid !== lock.pid ||
    !lock.token ||
    state.pidToken !== lock.token ||
    typeof state.authToken !== "string" ||
    !state.authToken
  ) {
    throw new Error(t("startStop"));
  }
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
  return state;
}

function launch(cliDir, home, cwd, packaged) {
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
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    diagnostics = (diagnostics + chunk).slice(-2048);
  });
  return new Promise((resolveReady, reject) => {
    const timer = setTimeout(
      () => finish(new Error(t("startTimeout"))),
      45_000,
    );
    let settled = false;
    function finish(error) {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stderr.destroy();
      if (child.connected) child.disconnect();
      child.unref();
      if (error) reject(error);
      else resolveReady(child);
    }
    child.once("error", finish);
    child.once("close", (code) =>
      finish(
        Object.assign(
          new Error(diagnostics.trim() || t("exitCode", { code })),
          { exitCode: code },
        ),
      ),
    );
    child.on("message", (message) => {
      if (message?.ready) finish();
    });
  });
}

function request(url, options) {
  return fetch(url, {
    ...options,
    redirect: "error",
    signal: AbortSignal.timeout(8_000),
  });
}

async function startRuntime({
  app,
  workspace,
  cliDir,
  onExit,
  frontend = "desktop",
}) {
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
  let state = await readIdentity(home, version, true);
  let child;
  if (!state) {
    let failure;
    try {
      child = await launch(cli, home, cwd, app.isPackaged);
    } catch (error) {
      if (error.exitCode === 78) throw error;
      failure = error;
    }
    state = await readIdentity(home, version, true);
    if (!state) throw failure ?? new Error(t("newService"));
  }
  if (!state.shared) throw new Error(t("inUse"));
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
  const control = new AbortController();
  const timeout = setTimeout(() => control.abort(), 8000);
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
    await assertTrusted();
  } catch (error) {
    control.abort();
    throw error;
  } finally {
    clearTimeout(timeout);
  }
  const url = `${origin}/#${new URLSearchParams({ directory: cwd })}`;

  async function checkIdentity() {
    const current = await readIdentity(home, version);
    if (
      current?.pid !== state.pid ||
      current.pidToken !== state.pidToken ||
      current.port !== state.port ||
      !current.shared ||
      current.authToken !== state.authToken
    ) {
      throw new Error(t("changed"));
    }
  }

  async function assertTrusted() {
    await checkIdentity();
    // A successful response must contain the daemon's independent API token.
    const response = await request(origin, {
      headers: desktopKey ? { "x-ohbaby-desktop-key": desktopKey } : {},
    });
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

  async function stopForUpdate(confirmation) {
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
    for (let i = 0; i < 250; i++) {
      // Windows can report a dead PID before Node delivers the child's exit code.
      const owned = child?.pid === state.pid;
      if (
        owned
          ? child.exitCode !== null || child.signalCode !== null
          : !alive(state.pid)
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
    return {
      status: "unclean",
      exited: false,
      message: t("timeout"),
    };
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

  return { url, origin, desktopKey, assertTrusted, stop, stopForUpdate };
}

module.exports = { startRuntime, hasLiveDaemon };
