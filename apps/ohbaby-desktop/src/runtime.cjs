"use strict";

const { spawn } = require("node:child_process");
const { randomBytes } = require("node:crypto");
const { mkdir, readFile, realpath } = require("node:fs/promises");
const { homedir } = require("node:os");
const { isAbsolute, join, resolve } = require("node:path");
const { createInterface } = require("node:readline");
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
    throw new Error("Invalid ohbaby runtime metadata.");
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

async function readIdentity(home, version) {
  const serverDir = join(home, "server");
  const lock = await readRecord(join(serverDir, "daemon.pid"));
  if (!alive(lock?.pid)) return undefined;
  const state = await readRecord(join(serverDir, "daemon-state.json"));
  if (
    state?.status !== "running" ||
    state.pid !== lock.pid ||
    !lock.token ||
    state.pidToken !== lock.token ||
    typeof state.authToken !== "string" ||
    !state.authToken
  ) {
    throw new Error(
      "The ohbaby service is starting or stopping. Retry shortly.",
    );
  }
  if (state.packageVersion !== version) {
    throw new Error(
      `Running ohbaby ${state.packageVersion ?? "unknown"} is incompatible with desktop ${version}. The existing service was left running.`,
    );
  }
  if (
    state.host !== HOST ||
    !Number.isInteger(state.port) ||
    state.port < 1 ||
    state.port > 65535
  ) {
    throw new Error("Desktop requires an ohbaby service bound to 127.0.0.1.");
  }
  return state;
}

function launch(cliDir, home, cwd, desktopKey, packaged) {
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
  if (desktopKey) {
    env.OHBABY_DESKTOP = "1";
    env.OHBABY_DESKTOP_KEY = desktopKey;
  }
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
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  child.unref();
  let diagnostics = "";
  child.stderr.setEncoding("utf8").on("data", (chunk) => {
    diagnostics = (diagnostics + chunk).slice(-2048);
  });
  return new Promise((resolveReady, reject) => {
    const lines = createInterface({ input: child.stdout });
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error("Timed out starting the ohbaby service."));
    }, 45_000);
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("close", (code) => {
      clearTimeout(timer);
      reject(
        new Error(diagnostics.trim() || `ohbaby exited with code ${code}.`),
      );
    });
    lines.on("line", (line) => {
      if (!line.startsWith("ohbaby web ready: ")) return;
      clearTimeout(timer);
      // Never take a trusted URL from stdout. The daemon publishes its
      // selected port in the user-owned state file before announcing ready.
      resolveReady(child);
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
  const home = process.env.OHBABY_HOME?.trim() || join(homedir(), ".ohbaby");
  if (!isAbsolute(home)) throw new Error("OHBABY_HOME must be absolute.");
  const directory = workspace || join(home, "workspace", "default");
  if (!workspace) await mkdir(directory, { mode: 0o700, recursive: true });
  const cwd = await realpath(directory);
  const cli =
    cliDir ??
    (app.isPackaged
      ? join(process.resourcesPath, "runtime", "node_modules", "ohbaby-cli")
      : resolve(__dirname, "../../../packages/ohbaby-cli"));
  const version = (await readRecord(join(cli, "package.json")))?.version;
  if (!version) throw new Error("Missing bundled ohbaby CLI version.");
  const index = await readFile(join(cli, "dist", "web", "index.html"), "utf8");
  const existing = await readIdentity(home, version);
  if (existing) {
    throw new Error(
      existing.desktop
        ? "The ohbaby desktop service is already running. Close the desktop app before switching."
        : "Web is already running. Stop it with ohbaby serve stop before opening the desktop app.",
    );
  }
  const desktop = frontend === "desktop";
  const desktopKey = desktop ? randomBytes(32).toString("hex") : undefined;
  const child = await launch(cli, home, cwd, desktopKey, app.isPackaged);
  let state, origin;
  try {
    state = await readIdentity(home, version);
    if (!state || state.pid !== child.pid || !!state.desktop !== desktop) {
      throw new Error(
        "The ohbaby service did not start in the requested mode.",
      );
    }
    origin = `http://${HOST}:${state.port}`;
    await assertTrusted();
  } catch (error) {
    child.kill();
    throw error;
  }
  const url = `${origin}/#${new URLSearchParams({ directory: cwd })}`;

  async function checkIdentity() {
    const current = await readIdentity(home, version);
    if (
      current?.pid !== state.pid ||
      current.pidToken !== state.pidToken ||
      current.port !== state.port ||
      !!current.desktop !== desktop ||
      current.authToken !== state.authToken
    ) {
      throw new Error("The ohbaby service identity changed.");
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
      throw new Error("Cannot verify the local ohbaby Web UI and service.");
    }
  }

  let stopping = false;
  child.once("exit", () => {
    if (!stopping) onExit?.(new Error("The ohbaby service exited."));
  });

  async function stopOwnedService() {
    if (child.exitCode !== null || child.signalCode !== null) return true;
    await assertTrusted();
    // The server checks running prompts, terminals and other active work,
    // then closes admission atomically. Never stop an unrelated daemon.
    const result = await request(`${origin}/api/shutdown/idle`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${state.authToken}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ pidToken: state.pidToken }),
    });
    if (result.status === 409) return false;
    if (!result.ok || !(await result.json()).ok)
      throw new Error("Unable to stop the ohbaby service.");
    stopping = true;
    for (let i = 0; i < 200 && child.exitCode === null; ++i) await delay(50);
    return child.exitCode === 0;
  }

  let shutdown;
  function stop() {
    return (shutdown ??= stopOwnedService().finally(() => {
      shutdown = undefined;
    }));
  }

  return {
    url,
    origin,
    desktopKey,
    assertTrusted,
    stop,
  };
}

module.exports = { startRuntime };
