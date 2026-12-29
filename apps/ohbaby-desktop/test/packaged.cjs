"use strict";
// Run this test with the installed app's backend executable.
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const { createRequire } = require("node:module");
const { once } = require("node:events");
const { stripVTControlCharacters } = require("node:util");
const { existsSync, mkdtempSync, readFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { resolve, dirname, join, sep } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { pathToFileURL } = require("node:url");
const {
  checkInstallation,
  lockInstallation,
  startRuntime,
} = require("../src/runtime.cjs");

const app = { isPackaged: true };

// Exercises the helper program and workers that node-pty starts by itself.
async function checkTerminal(runtime, { WebSocket }, sdk) {
  const { authToken } = JSON.parse(
    readFileSync(
      join(process.env.OHBABY_HOME, "server", "daemon-state.json"),
      "utf8",
    ),
  );
  const url = `${runtime.origin}/v1/terminals`;
  const headers = {
    authorization: `Bearer ${authToken}`,
    "x-ohbaby-desktop-key": runtime.desktopKey,
    "content-type": "application/json",
  };
  const created = await fetch(url, {
    method: "POST",
    headers,
    body: JSON.stringify({ cols: 80, rows: 24 }),
  });
  assert.equal(created.status, 201, await created.clone().text());
  const { id } = (await created.json()).terminal;
  try {
    const socket = new WebSocket(
      `${url.replace("http", "ws")}/${id}/attach`,
      [
        sdk.TERMINAL_PROTOCOL,
        sdk.TERMINAL_TOKEN_PREFIX +
          Buffer.from(authToken).toString("base64url"),
      ],
      { headers: { "x-ohbaby-desktop-key": runtime.desktopKey } },
    );
    let output = "";
    socket.on("message", (message) => {
      output += JSON.parse(message.toString()).data ?? "";
    });
    await once(socket, "open", { signal: AbortSignal.timeout(30_000) });
    socket.send(JSON.stringify({ type: "input", data: "echo packaged-pty\r" }));
    const until = performance.now() + 30_000;
    // The shell echoes our input too. Only a separate line proves it ran.
    // Windows may end that line by moving the cursor to the start of another.
    while (
      !/(?:^|[\r\n])packaged-pty[\r\n]/.test(
        stripVTControlCharacters(
          output.replace(/(?<=packaged-pty)\x1b\[\d+;1H/g, "\n"),
        ),
      )
    ) {
      assert(
        performance.now() < until,
        "Shell did not print the expected line",
      );
      await delay(50);
    }
  } finally {
    // An open terminal would block the stop below and hide the first failure.
    await fetch(`${url}/${id}?force=1`, { method: "DELETE", headers });
  }
}

// What the next App needs from its own bundle to switch the CLI: a clear answer
// about the service that just stopped, and the lock of the install scripts.
// Without either, the CLI would silently stay at its old version. The switch
// itself is covered by pending.test.cjs.
async function checkHandOver(installDir) {
  const stopped = await checkInstallation({ app });
  assert.equal(stopped.kind, "clear", stopped.reason);
  const release = await lockInstallation({ app, installDir });
  try {
    assert.equal(
      readFileSync(join(`${installDir}.lock`, "pid"), "utf8"),
      `${process.pid}\n`,
    );
    await assert.rejects(
      lockInstallation({ app, installDir }),
      /Another installation/,
    );
    assert.deepEqual(await checkInstallation({ app }), stopped);
  } finally {
    await release();
  }
  assert.equal(existsSync(`${installDir}.lock`), false);
}

async function test() {
  if (process.platform !== "linux")
    assert(
      process.versions.electron,
      "Use ELECTRON_RUN_AS_NODE=1 and the packaged executable",
    );
  const resources = resolve(
    dirname(process.execPath),
    process.platform === "darwin"
      ? "../Resources"
      : process.platform === "linux"
        ? ".."
        : "resources",
  );
  if (process.platform === "linux")
    assert.equal(process.execPath, join(resources, "runtime", "node"));
  // Electron sets this. The Linux backend is plain Node, but the App is not.
  process.resourcesPath ??= resources;
  const modules = join(
    resources,
    process.platform === "linux" ? "runtime" : "runtime.asar",
    "node_modules",
  );
  const cliDir = join(modules, "ohbaby-cli");
  const fromAgent = createRequire(join(modules, "ohbaby-agent/package.json"));
  const fromServer = createRequire(join(modules, "ohbaby-server/package.json"));
  for (const name of [
    "sharp",
    "@vscode/ripgrep",
    "@napi-rs/keyring",
    "koffi",
    "ohbaby-exec/package.json",
  ]) {
    assert(fromAgent.resolve(name).startsWith(modules + sep), name);
  }
  assert(fromServer.resolve("@lydell/node-pty").startsWith(modules));
  fromServer("@lydell/node-pty");
  fromAgent("koffi");
  assert.equal(typeof fromAgent("@napi-rs/keyring").AsyncEntry, "function");
  const image = await fromAgent("sharp")(join(resources, "lychee-logo.png"))
    .png()
    .toBuffer();
  assert(image.length);
  const temp = mkdtempSync(join(tmpdir(), "ohbaby-packaged-"));
  Object.assign(process.env, {
    OHBABY_HOME: join(temp, "home"),
    OHBABY_DB_PATH: join(temp, "db", "test.db"),
    OHBABY_STORAGE_ROOT: join(temp, "storage"),
    OHBABY_LOG_DIR: join(temp, "logs"),
  });
  try {
    const load = (path) => import(pathToFileURL(join(modules, path)).href);
    const agent = await load("ohbaby-agent/dist/index.js");
    // Electron redirects execFile out of archives. The app uses spawn, so do that.
    const rg = spawnSync(agent.resolveBundledRipgrepPath(), ["--version"]);
    assert.equal(rg.status, 0, String(rg.error ?? rg.stderr));
    const runtime = await startRuntime({ app, cliDir });
    try {
      await runtime.assertTrusted();
      assert.equal((await fetch(runtime.origin)).status, 403);
      await checkTerminal(
        runtime,
        fromServer("ws"),
        await load("ohbaby-sdk/dist/index.js"),
      );
      // Without any records the answer is "clear" too. This shows that the
      // check below reads the records of this very service.
      assert.equal((await checkInstallation({ app })).kind, "blocked");
    } finally {
      assert.deepEqual(await runtime.stopForUpdate(), {
        status: "stopped",
        exited: true,
      });
    }
    await checkHandOver(join(temp, "install"));
  } finally {
    // On Windows the service log can remain open briefly after it exits.
    rmSync(temp, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 150,
    });
  }
  console.log(
    "PASS packaged runtime",
    process.platform,
    process.arch,
    fromAgent("ohbaby-exec/package.json").version,
  );
}
test().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
