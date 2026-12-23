"use strict";

const assert = require("node:assert/strict");
const { mkdir, mkdtemp, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { startRuntime } = require("../src/runtime.cjs");

const index =
  '<html><head><script type="module" src="/assets/index-desktop.js"></script></head><body>ohbaby</body></html>';

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), "ohbaby-desktop-"));
  const home = join(root, "runtime-dev");
  const cliDir = join(root, "cli");
  const previous = process.env;
  process.env = { ...previous, OHBABY_HOME: home };
  delete process.env.OHBABY_DB_PATH;
  delete process.env.OHBABY_STORAGE_ROOT;
  t.after(async () => {
    process.env = previous;
    // Windows can hold the fixture cwd briefly after rejecting a child daemon.
    await rm(root, { recursive: true, force: true, maxRetries: 5 });
  });
  await mkdir(join(cliDir, "dist", "web"), { recursive: true });
  await writeFile(join(cliDir, "package.json"), '{"version":"1.0.0"}');
  await writeFile(join(cliDir, "dist", "web", "index.html"), index);
  return {
    home,
    cliDir,
    start: () =>
      startRuntime({ app: { isPackaged: false, getPath: () => root }, cliDir }),
  };
}

async function runningDaemon(t) {
  const { home, start } = await fixture(t);
  const state = {
    status: "running",
    host: "127.0.0.1",
    port: 4096,
    pid: process.pid,
    pidToken: "owner",
    authToken: "fixture-api-secret",
    packageVersion: "1.0.0",
  };
  const server = join(home, "server");
  await mkdir(server, { recursive: true });
  await writeFile(
    join(server, "daemon.pid"),
    JSON.stringify({ pid: state.pid, token: state.pidToken }),
  );
  const save = () =>
    writeFile(join(server, "daemon-state.json"), JSON.stringify(state));
  await save();
  return { start, save, state };
}

test("an existing Web or desktop daemon cannot be reused, even at the same version", async (t) => {
  const { start, state, save } = await runningDaemon(t);
  await assert.rejects(start(), /Web is already running.*ohbaby serve stop/);
  state.desktop = true;
  await save();
  await assert.rejects(start(), /desktop service is already running/);
  state.pidToken = "unrelated";
  await save();
  await assert.rejects(start(), /starting or stopping/);
});

test("rejects remote or mismatched services without contacting them", async (t) => {
  const { start, state, save } = await runningDaemon(t);
  state.host = "0.0.0.0";
  await save();
  await assert.rejects(start(), /127\.0\.0\.1/);
  state.host = "127.0.0.1";
  state.packageVersion = "2.0.0";
  await save();
  await assert.rejects(start(), /incompatible/);
});

// A real child PID and the one-time header are needed to pass the startup checks.
async function childDaemon(t, served = index, token = "fixture-api-secret") {
  const { start, cliDir, home } = await fixture(t);
  await writeFile(
    join(cliDir, "dist", "bin.js"),
    `
    const fs = require("node:fs");
    const server = require("node:path").join(process.env.OHBABY_HOME, "server");
    const key = process.env.OHBABY_DESKTOP_KEY;
    let busy = true;
    const listener = require("node:http").createServer((req, res) => {
      if (req.url === "/api/shutdown/idle" && req.headers.authorization === "Bearer fixture-api-secret") {
        if (busy) {
          busy = false;
          res.writeHead(409).end('{"ok":false}');
          return;
        }
        res.end('{"ok":true}', () => process.exit(0));
      } else if (req.headers["x-ohbaby-desktop-key"] === key && !req.headers.authorization) {
        res.end(${JSON.stringify(served.replace("</head>", "<script>window.__OHBABY__=" + JSON.stringify({ baseUrl: "", token }) + ";</script></head>"))});
      } else res.writeHead(403).end();
    });
    listener.listen(0, "127.0.0.1", () => {
      fs.mkdirSync(server, {recursive:true});
      fs.writeFileSync(server+"/daemon.pid", JSON.stringify({pid:process.pid,token:"owner"}));
      fs.writeFileSync(server+"/daemon-state.json", JSON.stringify({
        status:"running", pid:process.pid, pidToken:"owner", authToken:"fixture-api-secret",
        port:listener.address().port, host:"127.0.0.1", packageVersion:"1.0.0", desktop:true,
      }));
      console.log("ohbaby web ready: local");
    });
    setTimeout(() => process.exit(1), 15000);
  `,
  );
  return { start, home };
}

test("desktop checks its exact bundled document and the daemon token", async (t) => {
  await t.test("different Web assets", async (t) => {
    const { start } = await childDaemon(
      t,
      index.replace("index-desktop", "index-other"),
    );
    await assert.rejects(start(), /Cannot verify/);
  });
  await t.test("unexpected API token", async (t) => {
    const { start } = await childDaemon(t, index, "wrong");
    await assert.rejects(start(), /Cannot verify/);
  });
});

test("does not expose credentials in URLs, retries idle shutdown and detects an owner change", async (t) => {
  const { start, home } = await childDaemon(t);
  const runtime = await start();
  assert.ok(!runtime.url.includes("fixture-api-secret"));
  assert.ok(!runtime.url.includes(runtime.desktopKey));
  const lock = join(home, "server", "daemon.pid");
  const saved = await require("node:fs/promises").readFile(lock, "utf8");
  try {
    await writeFile(
      lock,
      JSON.stringify({ pid: process.pid, token: "another" }),
    );
    await assert.rejects(runtime.stop(), /starting or stopping/);
  } finally {
    await writeFile(lock, saved);
  }
  assert.equal(await runtime.stop(), false);
  await runtime.assertTrusted();
  assert.equal(await runtime.stop(), true);
});

test("desktop leaves database and storage defaults to the Web CLI", async (t) => {
  const { start, cliDir } = await fixture(t);
  await writeFile(
    join(cliDir, "dist", "bin.js"),
    `
    const assert = require("node:assert/strict");
    assert.equal(process.env.OHBABY_DESKTOP, "1");
    assert.match(process.env.OHBABY_DESKTOP_KEY, /^[a-f0-9]{64}$/);
    assert.equal(process.env.OHBABY_DB_PATH, undefined);
    assert.equal(process.env.OHBABY_STORAGE_ROOT, undefined);
    console.error("CLI defaults inherited");
    process.exitCode = 1;
  `,
  );
  await assert.rejects(start(), /CLI defaults inherited/);
});

test("desktop preserves explicit Web overrides and surfaces startup errors", async (t) => {
  const { start, cliDir, home } = await fixture(t);
  process.env.OHBABY_DB_PATH = join(home, "custom.db");
  process.env.OHBABY_STORAGE_ROOT = join(home, "custom-storage");
  await writeFile(
    join(cliDir, "dist", "bin.js"),
    `
    const assert = require("node:assert/strict");
    const {join} = require("node:path");
    const home = ${JSON.stringify(home)};
    assert.equal(process.env.OHBABY_HOME, home);
    assert.equal(process.env.OHBABY_DB_PATH, join(home, "custom.db"));
    assert.equal(process.env.OHBABY_STORAGE_ROOT, join(home, "custom-storage"));
    assert.equal(process.cwd(), require("node:fs").realpathSync.native(join(home, "workspace", "default")));
    assert.ok(process.argv.includes("--no-open"));
    console.error("Simulated CLI failure");
    process.exitCode = 1;
  `,
  );
  await assert.rejects(start(), /Simulated CLI failure/);
});
