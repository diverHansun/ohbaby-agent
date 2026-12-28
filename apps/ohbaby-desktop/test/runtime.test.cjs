"use strict";

const assert = require("node:assert/strict");
const { mkdir, mkdtemp, readFile, rm, writeFile } = require("node:fs/promises");
const { stripTypeScriptTypes } = require("node:module");
const { tmpdir } = require("node:os");
const { dirname, join } = require("node:path");
const { test } = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { startRuntime, checkInstallation } = require("../src/runtime.cjs");

const packages = join(__dirname, "../../../packages");
const { readProcessStart } = require(
  join(packages, "ohbaby-agent/src/shell/process-identity.ts"),
);

const installation = async () =>
  (await checkInstallation({ app: { isPackaged: false } })).kind;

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
    server: join(home, "server"),
    start: (onExit, options) =>
      startRuntime({
        app: { isPackaged: false, getPath: () => root },
        cliDir,
        onExit,
        ...options,
      }),
  };
}

// This test process stands in for a verified service.
async function runningDaemon(t) {
  const { home, start } = await fixture(t);
  const { startToken } = await readProcessStart(process.pid);
  assert.ok(startToken);
  const state = {
    status: "running",
    updatedAt: 1,
    startToken,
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
    JSON.stringify({
      pid: state.pid,
      startedAt: 1,
      startToken,
      token: state.pidToken,
    }),
  );
  const save = () =>
    writeFile(join(server, "daemon-state.json"), JSON.stringify(state));
  await save();
  return { start, save, state, server };
}

test("does not launch a second daemon when a live service lost its lock", async (t) => {
  const { start, server } = await runningDaemon(t);
  await rm(join(server, "daemon.pid"));
  await assert.rejects(start(), {
    startupReason: "identity",
    pid: process.pid,
  });
});

test("a legacy daemon without the shared service protocol cannot be reused", async (t) => {
  const { start, state, save } = await runningDaemon(t);
  await assert.rejects(start(), /cannot be shared/);
  state.desktop = true;
  await save();
  await assert.rejects(start(), /cannot be shared/);
});

test("rejects remote or mismatched services without contacting them", async (t) => {
  const { start, state, save } = await runningDaemon(t);
  state.host = "0.0.0.0";
  await save();
  await assert.rejects(start(), /127\.0\.0\.1/);
  state.host = "127.0.0.1";
  state.packageVersion = "2.0.0";
  await save();
  await assert.rejects(start(), { updateAvailable: true });
  assert.equal(await installation(), "blocked");
  state.packageVersion = "0.9.0";
  await save();
  await assert.rejects(
    start(),
    (error) => !error.updateAvailable && /incompatible/.test(error.message),
  );
});

// A real child PID and the one-time header are needed to pass the startup checks.
async function childDaemon(
  t,
  served = index,
  token = "fixture-api-secret",
  { lostReply = false, foreground = true, refuseStop = false } = {},
) {
  const { start, cliDir, home } = await fixture(t);
  await writeFile(
    join(cliDir, "dist", "bin.js"),
    `
    const fs = require("node:fs");
    const server = require("node:path").join(process.env.OHBABY_HOME, "server");
    let key,control;
    let busy=true;
    const listener = require("node:http").createServer(async(req, res) => {
      if (req.url.startsWith("/api/service/") && req.headers.authorization === "Bearer fixture-api-secret") {
        let text="";
        for await(const part of req)text+=part;
        const body=JSON.parse(text);
        if(body.pidToken!=="owner")return res.writeHead(409).end();
        if(req.url.endsWith("/attach")) {
          key=body.key;
          control=res;
          res.on("close",()=>setTimeout(()=>process.exit(0),50));
          return res.write(JSON.stringify({ok:true,packageVersion:"1.0.0",protocol:1})+"\\n");
        }
        if(req.url.endsWith("/status")){
          res.end(JSON.stringify({desktop:true,foreground:true,reasons:busy?["Open terminal"]:[],confirmation:"current"}));
          busy=false;
          return;
        }
        if(req.url.endsWith("/stop")&&body.mode==="update"&&body.confirmation==="current"){
          if(${JSON.stringify(refuseStop)}) {
            res.writeHead(409).end('{"ok":false,"reasons":["/private/project: Active prompt run-1"]}');
            return;
          }
          fs.writeFileSync(server+"/daemon-shutdown.json", JSON.stringify({pid:process.pid,pidToken:"owner",recordedAt:1,cleanup:{status:"confirmed",errors:[]}}));
          if(${JSON.stringify(lostReply)}) {res.destroy();control.end('{"stopped":true}');return;}
          res.end('{"ok":true}',()=>control.end('{"stopped":true}'));
          return;
        }
        if(req.url.endsWith("/release")&&body.key===key){
          if(!${JSON.stringify(foreground)} && busy) {
            busy=false;
            res.writeHead(409).end('{"ok":false,"busy":true,"reasons":["Open terminal"]}');
            return;
          }
          res.end('{"ok":true}',()=>control.end());
          return;
        }
        res.writeHead(409).end();
      } else if (req.headers["x-ohbaby-desktop-key"] === key && !req.headers.authorization) {
        res.end(${JSON.stringify(served.replace("</head>", "<script>window.__OHBABY__=" + JSON.stringify({ baseUrl: "", token }) + ";</script></head>"))});
      } else res.writeHead(403).end();
    });
    listener.listen(0, "127.0.0.1", () => {
      fs.mkdirSync(server, {recursive:true});
      fs.writeFileSync(server+"/daemon.pid", JSON.stringify({pid:process.pid,token:"owner",startedAt:1}));
      fs.writeFileSync(server+"/daemon-state.json", JSON.stringify({
        status:"running", updatedAt:1, pid:process.pid, pidToken:"owner", authToken:"fixture-api-secret",
        port:listener.address().port, host:"127.0.0.1", packageVersion:"1.0.0", shared:true,
      }));
      process.send({ready:true,pidToken:"owner"});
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
  const saved = await readFile(lock, "utf8");
  try {
    await writeFile(
      lock,
      JSON.stringify({ pid: process.pid, token: "another", startedAt: 1 }),
    );
    await assert.rejects(runtime.stop(), /process lock/);
  } finally {
    await writeFile(lock, saved);
  }
  assert.deepEqual(await runtime.stopForUpdate(), { status: "busy" });
  assert.equal((await runtime.stopForUpdate("stale")).status, "confirm");
  const check = await runtime.stopForUpdate();
  assert.equal(check.status, "confirm");
  await runtime.assertTrusted();
  assert.equal(
    (await runtime.stopForUpdate(check.confirmation)).status,
    "stopped",
  );
});

test("ordinary app exit does not stop a busy shared service", async (t) => {
  const { start } = await childDaemon(t);
  const runtime = await start();
  await runtime.assertTrusted();
  assert.equal(await runtime.stop(), true);
});

test("a busy desktop-only service blocks exit and allows a later retry", async (t) => {
  const { start } = await childDaemon(t, index, "fixture-api-secret", {
    foreground: false,
  });
  const exits = [];
  const runtime = await start((error) => exits.push(error));
  assert.equal(await runtime.stop(), false);
  await runtime.assertTrusted();
  assert.equal(await runtime.stop(), true);
  assert.deepEqual(exits, []);
});

test("desktop leaves database and storage defaults to the Web CLI", async (t) => {
  const { start, cliDir } = await fixture(t);
  await writeFile(
    join(cliDir, "dist", "bin.js"),
    `
    const assert = require("node:assert/strict");
    assert.equal(process.env.OHBABY_SHARED_DAEMON, "1");
    assert.equal(process.env.OHBABY_DESKTOP_KEY,undefined);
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

test("the launcher reports exit 78 independently of its diagnostic text", async (t) => {
  const { start, cliDir } = await fixture(t);
  await writeFile(join(cliDir, "dist", "bin.js"), "process.exitCode=78;");
  await assert.rejects(start(), { exitCode: 78 });
});

test("a refused update keeps local paths and task IDs out of the dialog", async (t) => {
  const { start } = await childDaemon(t, index, "fixture-api-secret", {
    refuseStop: true,
  });
  const runtime = await start();
  assert.deepEqual(await runtime.stopForUpdate(), { status: "busy" });
  const { confirmation } = await runtime.stopForUpdate();
  assert.deepEqual(await runtime.stopForUpdate(confirmation), {
    status: "busy",
    notice: "activity",
  });
  await runtime.assertTrusted();
  assert.equal(await runtime.stop(), true);
});

test("losing the shutdown response waits for daemon exit without exiting the App", async (t) => {
  const { start } = await childDaemon(t, index, "fixture-api-secret", {
    lostReply: true,
  });
  const exits = [];
  const runtime = await start((error) => exits.push(error));
  assert.equal((await runtime.stopForUpdate()).status, "busy");
  const { confirmation } = await runtime.stopForUpdate();
  assert.equal((await runtime.stopForUpdate(confirmation)).status, "stopped");
  assert.equal(await installation(), "clear");
  assert.deepEqual(exits, []);
});

// The cases below replace fetch, so they need no listening port. The child is
// real: it publishes its records and reports ready over IPC.
async function launchedDaemon(
  t,
  { before = "", ready = { pidToken: "owner" }, after = "" } = {},
) {
  const context = await fixture(t);
  const { cliDir, server } = context;
  const pidFile = join(cliDir, "child.pid");
  await writeFile(
    join(cliDir, "dist", "bin.js"),
    `
    const fs = require("node:fs");
    const server = ${JSON.stringify(server)};
    fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
    const keep = setTimeout(() => process.exit(1), 10000);
    const publish = () => {
      fs.mkdirSync(server, { recursive: true });
      const run = { pid: process.pid };
      fs.writeFileSync(server + "/daemon.pid", JSON.stringify({ ...run, token: "owner", startedAt: 1 }));
      fs.writeFileSync(server + "/daemon-state.json", JSON.stringify({
        ...run, status: "running", updatedAt: 1, pidToken: "owner", authToken: "fixture-api-secret",
        host: "127.0.0.1", port: 4096, packageVersion: "1.0.0", shared: true,
      }));
      if (process.connected) process.send(${JSON.stringify({ ready: true, ...ready })});
    };
    ${before || "publish();"}
    ${after}
  `,
  );
  const childPid = async () => Number(await readFile(pidFile, "utf8"));
  t.after(async () => {
    try {
      process.kill(await childPid(), "SIGKILL");
    } catch {
      // It was never launched or has already exited.
    }
  });
  return { ...context, childPid };
}

function fakeNetwork(t, { attach, service } = {}) {
  const seen = { urls: [], signals: [] };
  t.mock.method(globalThis, "fetch", async (url, options = {}) => {
    const { pathname } = new URL(url);
    seen.urls.push(pathname);
    if (pathname === "/api/service/attach") {
      seen.signals.push(options.signal);
      if (attach) return attach(options);
      const body = new ReadableStream({
        start(controller) {
          controller.enqueue(
            new TextEncoder().encode(
              '{"ok":true,"packageVersion":"1.0.0","protocol":1}\n',
            ),
          );
          options.signal.addEventListener("abort", () =>
            controller.error(options.signal.reason),
          );
        },
      });
      return new Response(body);
    }
    if (pathname.startsWith("/api/service/") && service)
      return service(pathname.slice(13), JSON.parse(options.body));
    if (pathname === "/api/service/release") return Response.json({ ok: true });
    const bootstrap = JSON.stringify({
      baseUrl: "",
      token: "fixture-api-secret",
    });
    return new Response(
      index.replace(
        "</head>",
        `<script>window.__OHBABY__=${bootstrap};</script></head>`,
      ),
    );
  });
  return seen;
}

test("an unverified or damaged record is reported without a launch, a request or a change", async (t) => {
  const { start, server, cliDir } = await fixture(t);
  const network = fakeNetwork(t);
  await writeFile(
    join(cliDir, "dist", "bin.js"),
    `require("node:fs").writeFileSync(${JSON.stringify(join(cliDir, "launched"))}, "")`,
  );
  await mkdir(server, { recursive: true });
  const lock = { pid: process.pid, startedAt: 1, token: "owner" };
  const state = {
    status: "running",
    updatedAt: 1,
    pid: process.pid,
    pidToken: "owner",
    authToken: "fixture-api-secret",
    host: "127.0.0.1",
    port: 4096,
    packageVersion: "2.0.0",
    shared: true,
  };
  for (const [records, expected] of [
    // A newer recorded version proves nothing, so there is no update hint.
    [
      { "daemon.pid": lock, "daemon-state.json": state },
      { startupReason: "identity", pid: process.pid },
    ],
    [
      { "daemon.pid": "", "daemon-state.json": state },
      { startupReason: "record", fileName: "daemon.pid" },
    ],
    [
      { "daemon.pid": lock, "daemon-state.json": '{"authToken":"fixture-api' },
      { startupReason: "record", fileName: "daemon-state.json" },
    ],
    [
      { "daemon-state.json": {} },
      { startupReason: "record", fileName: "daemon-state.json" },
    ],
  ]) {
    await rm(join(server, "daemon.pid"), { force: true });
    const files = Object.entries(records).map(([name, value]) => [
      join(server, name),
      typeof value === "string" ? value : JSON.stringify(value),
    ]);
    for (const [path, text] of files) await writeFile(path, text);
    await assert.rejects(start(), (error) => {
      for (const [key, value] of Object.entries(expected))
        assert.equal(error[key], value);
      assert.ok(!error.updateAvailable);
      assert.doesNotMatch(error.message, /fixture-api|daemon|\{/);
      return true;
    });
    for (const [path, text] of files)
      assert.equal(await readFile(path, "utf8"), text);
  }
  await assert.rejects(readFile(join(cliDir, "launched")), { code: "ENOENT" });
  assert.deepEqual(network.urls, []);
});

test("a reused PID leads to one new service and never to the recorded port", async (t) => {
  const { start, server, childPid } = await launchedDaemon(t);
  const network = fakeNetwork(t);
  const { startToken } = await readProcessStart(process.pid);
  await mkdir(server, { recursive: true });
  const old = {
    pid: process.pid,
    // Same source, another creation time.
    startToken: startToken.replace(/\d$/, (digit) => (Number(digit) + 1) % 10),
  };
  await writeFile(
    join(server, "daemon.pid"),
    JSON.stringify({ ...old, startedAt: 1, token: "old" }),
  );
  await writeFile(
    join(server, "daemon-state.json"),
    JSON.stringify({
      ...old,
      status: "running",
      updatedAt: 1,
      pidToken: "old",
      authToken: "old-secret",
      host: "127.0.0.1",
      port: 5555,
      packageVersion: "0.9.0",
    }),
  );
  const runtime = await start();
  assert.equal(new URL(runtime.origin).port, "4096");
  assert.notEqual(await childPid(), process.pid);
  assert.deepEqual(network.urls, ["/api/service/attach", "/"]);
  assert.equal(await runtime.stop(), true);
});

test("the launcher trusts its own child without a system marker and alone gets the cleanup notice", async (t) => {
  const { start } = await launchedDaemon(t, {
    ready: { pidToken: "owner", cleanupUnconfirmed: true },
  });
  fakeNetwork(t);
  const first = await start();
  assert.equal(first.cleanupUnconfirmed, true);
  // A second entry has no such proof, even though every record matches.
  await assert.rejects(start(), { startupReason: "identity" });
  await first.stop();
});

test("a verified service is reused without a cleanup notice, even if its lock was still empty", async (t) => {
  const { start, state, save, server } = await runningDaemon(t);
  fakeNetwork(t);
  state.shared = true;
  await save();
  const lock = await readFile(join(server, "daemon.pid"), "utf8");
  await writeFile(join(server, "daemon.pid"), "");
  const starting = start();
  await delay(10);
  await writeFile(join(server, "daemon.pid"), lock);
  const runtime = await starting;
  assert.ok(!("cleanupUnconfirmed" in runtime));
  await runtime.stop();
});

test("a child that reports ready and exits is not mistaken for a running service", async (t) => {
  const { start } = await launchedDaemon(t, {
    after: "setTimeout(() => process.exit(0), 5);",
  });
  const network = fakeNetwork(t, {
    attach: () => Promise.reject(new Error("connection refused")),
  });
  await assert.rejects(start(), (error) => !error.startupReason);
  assert.ok(!network.urls.includes("/"));
});

test("stopping for an update checks the owner first and waits for our own child", async (t) => {
  const { start, server, childPid } = await launchedDaemon(t);
  const actions = [];
  fakeNetwork(t, {
    async service(action, body) {
      assert.equal(body.pidToken, "owner");
      actions.push(action);
      if (action === "status")
        return Response.json({
          desktop: true,
          reasons: [],
          confirmation: "now",
        });
      const pid = await childPid();
      await writeFile(
        join(server, "daemon-shutdown.json"),
        JSON.stringify({
          pid,
          pidToken: "owner",
          cleanup: { status: "confirmed" },
        }),
      );
      process.kill(pid, "SIGKILL");
      return Response.json({ ok: true });
    },
  });
  const runtime = await start();
  const lock = join(server, "daemon.pid");
  const saved = await readFile(lock, "utf8");
  await writeFile(lock, saved.replace("owner", "another"));
  assert.equal((await runtime.stopForUpdate()).status, "busy");
  await assert.rejects(runtime.stop(), /process lock/);
  assert.deepEqual(actions, [], "a changed owner must not get a request");
  await writeFile(lock, saved);
  // Its report says confirmed, but our own child did not exit normally.
  assert.deepEqual(await runtime.stopForUpdate(), {
    status: "unclean",
    exited: true,
  });
  assert.deepEqual(actions, ["status", "stop"]);
});

test("a retry after the service accepted the stop only watches it exit", async (t) => {
  const { start, childPid } = await launchedDaemon(t);
  const actions = [];
  let control;
  fakeNetwork(t, {
    attach: () =>
      new Response(
        new ReadableStream({
          start(controller) {
            control = controller;
            controller.enqueue(
              new TextEncoder().encode(
                '{"ok":true,"packageVersion":"1.0.0","protocol":1}\n',
              ),
            );
          },
        }),
      ),
    service(action) {
      actions.push(action);
      if (action === "stop") control.close();
      return Response.json(
        action === "status"
          ? { desktop: true, reasons: [], confirmation: "now" }
          : { ok: true },
      );
    },
  });
  const exits = [];
  const runtime = await start((error) => exits.push(error));
  const first = runtime.stopForUpdate();
  while (actions.length < 2) await delay(5);
  await delay(20);
  const retry = runtime.stopForUpdate();
  // The app can still quit while the service takes its time.
  assert.equal(await runtime.stop(), true);
  process.kill(await childPid(), "SIGKILL");
  for (const result of [await first, await retry])
    assert.deepEqual(result, { status: "unclean", exited: true });
  assert.deepEqual(actions, ["status", "stop"]);
  assert.deepEqual(exits, []);
});

test("the child can report a refusal the user may retry", async (t) => {
  const { start } = await launchedDaemon(t, {
    before: `
      console.error("raw startup detail");
      process.send({ startupReason: "record", fileName: "/private/daemon.pid.recovery" });
      clearTimeout(keep);
    `,
  });
  await assert.rejects(start(), (error) => {
    assert.equal(error.startupReason, "record");
    assert.equal(error.fileName, "daemon.pid.recovery");
    assert.doesNotMatch(error.message, /raw|private/);
    return true;
  });
});

test("the deadline ends only this attempt, and a retry reuses the late service", async (t) => {
  const { start, childPid, cliDir, server } = await launchedDaemon(t, {
    before: `
      const wait = setInterval(() => {
        if (!fs.existsSync(server + "/go")) return;
        clearInterval(wait);
        publish();
      }, 20);
    `,
  });
  const network = fakeNetwork(t);
  await mkdir(server, { recursive: true });
  const started = performance.now();
  await assert.rejects(start(undefined, { timeoutMs: 700 }), {
    startupReason: "timeout",
  });
  assert.ok(performance.now() - started < 2_000);
  const pid = await childPid();
  process.kill(pid, 0);
  // The late service becomes ready with nobody attached to it.
  await writeFile(join(server, "go"), "");
  await delay(150);
  assert.deepEqual(network.urls, []);
  const { startToken } = await readProcessStart(pid);
  for (const name of ["daemon.pid", "daemon-state.json"]) {
    const path = join(server, name);
    const record = JSON.parse(await readFile(path, "utf8"));
    await writeFile(path, JSON.stringify({ ...record, startToken }));
  }
  const runtime = await start();
  assert.equal(await childPid(), pid, "must not launch " + cliDir + " again");
  await runtime.stop();
});

test("the deadline cancels a pending attach but not an established connection", async (t) => {
  await t.test("pending attach", async (t) => {
    const { start, state, save } = await runningDaemon(t);
    state.shared = true;
    await save();
    const network = fakeNetwork(t, {
      attach: ({ signal }) =>
        new Promise((_, reject) =>
          signal.addEventListener("abort", () => reject(signal.reason)),
        ),
    });
    await assert.rejects(start(undefined, { timeoutMs: 400 }), {
      startupReason: "timeout",
    });
    assert.equal(network.signals[0].aborted, true);
    assert.deepEqual(network.urls, ["/api/service/attach"]);
  });
  await t.test("established connection", async (t) => {
    const { start, state, save } = await runningDaemon(t);
    state.shared = true;
    await save();
    const network = fakeNetwork(t);
    const exits = [];
    const runtime = await start((error) => exits.push(error), {
      timeoutMs: 600,
    });
    await delay(800);
    assert.equal(network.signals[0].aborted, false);
    assert.deepEqual(exits, []);
    await runtime.assertTrusted();
    await runtime.stop();
  });
});

test("a packaged app loads the same checks from its bundled runtime", async (t) => {
  const { start, server, cliDir } = await fixture(t);
  const resources = join(cliDir, "resources");
  const previous = process.resourcesPath;
  process.resourcesPath = resources;
  t.after(() => (process.resourcesPath = previous));
  for (const [source, target] of [
    [
      "ohbaby-agent/src/shell/process-identity.ts",
      "ohbaby-agent/dist/process-identity.js",
    ],
    [
      "ohbaby-server/src/runtime/daemon/startup-records.ts",
      "ohbaby-server/dist/startup-records.js",
    ],
  ]) {
    const path = join(resources, "runtime", "node_modules", target);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(join(dirname(path), "package.json"), '{"type":"module"}');
    await writeFile(
      path,
      stripTypeScriptTypes(await readFile(join(packages, source), "utf8")),
    );
  }
  await mkdir(server, { recursive: true });
  await writeFile(join(server, "daemon-state.json"), "{");
  await assert.rejects(start(undefined, { app: { isPackaged: true } }), {
    startupReason: "record",
    fileName: "daemon-state.json",
  });
  // The update window tells a damaged record from a live service by this name.
  const found = await checkInstallation({ app: { isPackaged: true } });
  assert.equal(found.kind, "blocked");
  assert.match(found.reason, /\bdaemon-state\.json\b/);
  // The Linux package smoke test runs under Node, outside Electron.
  delete process.resourcesPath;
  const packagedCli = join(resources, "runtime", "node_modules", "ohbaby-cli");
  await require("node:fs/promises").cp(
    join(cliDir, "dist"),
    join(packagedCli, "dist"),
    { recursive: true },
  );
  await writeFile(join(packagedCli, "package.json"), '{"version":"1.0.0"}');
  await assert.rejects(
    start(undefined, { app: { isPackaged: true }, cliDir: packagedCli }),
    { startupReason: "record" },
  );
});
