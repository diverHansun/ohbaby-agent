"use strict";

const assert = require("node:assert/strict");
const { mkdir, mkdtemp, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { startRuntime, hasLiveDaemon } = require("../src/runtime.cjs");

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
    start: (onExit) =>
      startRuntime({
        app: { isPackaged: false, getPath: () => root },
        cliDir,
        onExit,
      }),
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
  return { start, save, state, server };
}

test("does not launch a second daemon when a live service lost its lock", async (t) => {
  const { start, server } = await runningDaemon(t);
  await rm(join(server, "daemon.pid"));
  await assert.rejects(start(), /process lock/);
});

test("a legacy daemon without the shared service protocol cannot be reused", async (t) => {
  const { start, state, save } = await runningDaemon(t);
  await assert.rejects(start(), /cannot be shared/);
  state.desktop = true;
  await save();
  await assert.rejects(start(), /cannot be shared/);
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
  await assert.rejects(start(), { updateAvailable: true });
  assert.equal(await hasLiveDaemon(), true);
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
          fs.writeFileSync(server+"/daemon-shutdown.json", JSON.stringify({pid:process.pid,pidToken:"owner",cleanup:{status:"confirmed"}}));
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
      fs.writeFileSync(server+"/daemon.pid", JSON.stringify({pid:process.pid,token:"owner"}));
      fs.writeFileSync(server+"/daemon-state.json", JSON.stringify({
        status:"running", pid:process.pid, pidToken:"owner", authToken:"fixture-api-secret",
        port:listener.address().port, host:"127.0.0.1", packageVersion:"1.0.0", shared:true,
      }));
      process.send({ready:true});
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
    message: "Service activity changed. Try again.",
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
  assert.equal(await hasLiveDaemon(), false);
  assert.deepEqual(exits, []);
});
