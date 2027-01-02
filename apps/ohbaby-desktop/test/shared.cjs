"use strict";
const { app, BrowserWindow, Menu } = require("electron");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const assert = require("node:assert/strict");
const { createServer } = require("node:http");
const { mkdtempSync, mkdirSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const { tmpdir } = require("node:os");
const { setTimeout: delay } = require("node:timers/promises");
const { DatabaseSync } = require("node:sqlite");
const { startRuntime } = require("../src/runtime.cjs");
const { browserSession } = require("../src/browser.cjs");
const { createWindow } = require("../src/window.cjs");
const {
  testDesktopChat,
  testWebChat,
  checkResumedChat,
} = require("./chat.cjs");
const { testDesktopPanels, testWebPanels } = require("./panels.cjs");
const { leave } = require("./leave.cjs");

const temp = mkdtempSync(join(tmpdir(), "ohbaby-shared-e2e-"));
const home = join(temp, "home");
const workspace = join(temp, "project");
const database = join(temp, "data", "test.db");
mkdirSync(home, { recursive: true });
mkdirSync(workspace);
writeFileSync(join(workspace, "fixture.txt"), "OHBABY_FILE_OK\n");
app.setPath("userData", temp);
// The plain Web client follows Chromium's language. Its fixtures use English labels.
app.commandLine.appendSwitch("lang", "en-US");
app.on("window-all-closed", () => {});
Object.assign(process.env, {
  OHBABY_HOME: home,
  OHBABY_DB_PATH: database,
  OHBABY_STORAGE_ROOT: join(temp, "files"),
  OHBABY_LOG_DIR: join(temp, "logs"),
  OHBABY_E2E_API_KEY: "local-fixture-only",
});
let prompts = 0;
const secondTurn = Promise.withResolvers();
const provider = createServer(async (req, res) => {
  if (
    req.url !== "/v1/chat/completions" ||
    req.method !== "POST" ||
    req.headers.authorization !== "Bearer local-fixture-only"
  ) {
    res.writeHead(404).end();
    return;
  }
  let raw = "";
  for await (const chunk of req) raw += chunk;
  const title = raw.includes("Write a short conversation title");
  const n = title ? 0 : ++prompts;
  const text = title
    ? "Desktop shared chat"
    : n === 1
      ? "OHBABY_REPLY_ONE"
      : "OHBABY_REPLY_TWO";
  const base = {
    id: "chatcmpl-demo-" + n,
    object: "chat.completion.chunk",
    created: 1,
    model: "test-model",
  };
  console.log("Local provider:", title ? "title" : "turn " + n);
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache",
  });
  const send = (content, finish_reason = null) =>
    res.write(
      "data: " +
        JSON.stringify({
          ...base,
          choices: [{ index: 0, delta: { content }, finish_reason }],
        }) +
        "\n\n",
    );
  send(text.slice(0, 7));
  if (n === 2) await secondTurn.promise;
  await delay(title ? 5 : 850);
  send(text.slice(7));
  send("", "stop");
  res.write(
    "data: " +
      JSON.stringify({
        ...base,
        choices: [],
        usage: {
          prompt_tokens: 1200,
          completion_tokens: 10,
          total_tokens: 1210,
        },
      }) +
      "\n\n",
  );
  res.end("data: [DONE]\n\n");
});

async function load(win, url) {
  await win.loadURL(url);
  const wc = win.webContents;
  for (let i = 0; i < 150; i++) {
    if (
      await wc.executeJavaScript(
        "!!document.querySelector('.ohb-composer') && window.__OHBABY_WEB__?.store.getSnapshot().connectionState === 'live'",
      )
    )
      return;
    await delay(80);
  }
  throw new Error(
    "Missing live connection: " +
      (await wc.executeJavaScript("document.body.innerText.slice(0,250)")),
  );
}

// Use the Web runtime's actual API clients to check operations that have
// native dialogs or would otherwise require writing a download to disk.
function call(win, fn, ...args) {
  return win.webContents.executeJavaScript(
    `(${fn})(window.__OHBABY_WEB__, ...${JSON.stringify(args)})`,
  );
}

async function inspect(win, sessionId) {
  const { messages, page, ...state } = await call(
    win,
    async (r, id) => {
      const search = await r.searchSessions({ query: "Renamed shared" });
      const json = await r.exportSession(id, "jsonl");
      const html = await r.exportSession(id, "html");
      const encoded =
        /<script id="session-data" type="application\/json">\s*([A-Za-z0-9+/=]+)\s*<\/script>/.exec(
          html.content,
        );
      const exported = JSON.parse(
        new TextDecoder().decode(
          Uint8Array.from(atob(encoded[1]), (c) => c.charCodeAt(0)),
        ),
      );
      const messages = json.content
        .trim()
        .split("\n")
        .slice(1)
        .map((line) => JSON.parse(line));
      const keys = ["history", "models", "search", "mcpServers", "about"];
      await Promise.all(
        keys.map((key) => r.settings.load(key, { force: true })),
      );
      const resources = r.settings.cache.getSnapshot().resources;
      return {
        found: search.results.some((row) => row.session.id === id),
        messages,
        page: exported.messages,
        ready: keys.every((key) => resources.get(key)?.status === "ready"),
        history: resources.get("history")?.data?.enabled,
      };
    },
    sessionId,
  );
  // Only the HTML reader groups replies by turn.
  assert.equal(messages.length, 4);
  assert.match(JSON.stringify(messages[3]), /OHBABY_REPLY_TWO/);
  assert.deepEqual(
    page.map(({ segment }) => segment),
    [undefined, 1, undefined, 2],
  );
  assert.deepEqual(
    page.map(({ segment, ...message }) => message),
    messages,
  );
  assert.ok(
    state.found && state.ready && typeof state.history === "boolean",
    JSON.stringify(state),
  );
  return state;
}

async function updateHistory(win, enabled) {
  await call(
    win,
    (r, value) => r.settings.updateHistory({ enabled: value }),
    enabled,
  );
}

// Side chats are scoped to one running daemon. Exercise both clients
// independently and close their own side chats before shutting down.
async function checkSideChat(win, sessionId) {
  const side = await call(win, (r, id) => r.openSideChat(id), sessionId);
  const list = () => call(win, (r, id) => r.listSideChats(id), sessionId);
  try {
    assert.ok((await list()).some((row) => row.sideChatId === side.sideChatId));
  } finally {
    await call(win, (r, id) => r.closeSideChat(id), side);
  }
  assert.equal((await list()).length, 0);
}

async function checkArchivedPanel(desktop, panelId) {
  const archived = () =>
    call(
      desktop,
      async (r, id) =>
        (await r.listArchivedSessions()).sessions.some((row) => row.id === id),
      panelId,
    );
  assert.ok(await archived(), "Web archive must persist after the switch");
  await call(desktop, (r, id) => r.unarchiveSession(id), panelId);
  assert.ok(
    await call(
      desktop,
      async (r, id) => {
        await r.refreshCatalog();
        return r.catalog.getSnapshot().sessions.some((s) => s.id === id);
      },
      panelId,
    ),
  );
  await call(desktop, (r, id) => r.archiveSession(id), panelId);
  assert.ok(await archived());
}

async function checkPrivatePages(desktop, origin) {
  // Probe an actual hashed bundle as well as both HTML paths and SPA fallback.
  const asset = await desktop.webContents.executeJavaScript(
    'document.querySelector("script[type=module][src]").getAttribute("src")',
  );
  for (const path of ["/", "/index.html", "/example-route", asset]) {
    const url = new URL(path, origin);
    assert.equal(url.origin, new URL(origin).origin);
    const response = await fetch(url, {
      headers: { accept: "text/html" },
      redirect: "error",
      signal: AbortSignal.timeout(4000),
    });
    assert.equal(
      response.status,
      403,
      "Unexpected public access to " + url.pathname,
    );
    assert.doesNotMatch(await response.text(), /window\.__OHBABY__/);
  }
}

const detached = { status: "detached" };

function openTerminal(win) {
  return call(
    win,
    async (r, directory) =>
      (await r.terminals.create({ directory, cols: 80, rows: 24 })).id,
    workspace,
  );
}

// Asks, then ends the service together with the terminal the user was shown.
async function checkConfirmedQuit(desktop, service) {
  await openTerminal(desktop);
  const { status, confirmation, impact } = await service.stop();
  assert.deepEqual([status, impact.terminals], ["confirm", 1]);
  assert.deepEqual(await service.stop(confirmation), { status: "stopping" });
  assert.deepEqual(await service.waitForExit(), {
    exited: true,
    cleanup: "confirmed",
  });
  console.log("PASS: a confirmed quit ends the terminal and the service.");
}

async function checkDesktopOwnership(desktop, service) {
  // Use the actual CLI entry point, without the launcher's preflight.
  const cli = join(__dirname, "../../../packages/ohbaby-cli/dist/bin.js");
  const web = await startRuntime({
    app,
    workspace,
    frontend: "web",
    cliDir: process.env.OHBABY_TEST_WEB_CLI,
  });
  try {
    assert.equal(web.origin, service.origin);
    await web.assertTrusted();
    const duplicate = await promisify(execFile)(
      process.env.npm_node_execpath || "node",
      [cli, "serve", "--no-open"],
      {
        cwd: workspace,
        env: { ...process.env, OHBABY_NO_UPDATE_CHECK: "1" },
        timeout: 15000,
        windowsHide: true,
      },
    );
    assert.match(duplicate.stdout, /ohbaby serve is already running at/);
    assert.equal((await service.stopForUpdate()).status, "confirm");
  } finally {
    // Quitting beside ohbaby serve asks nothing. Here the App stays instead.
    assert.deepEqual(await web.stop(), detached);
  }
  await checkPrivatePages(desktop, service.origin);
  const ids = [await openTerminal(desktop)];
  try {
    assert.equal(
      (await service.stopForUpdate()).status,
      "busy",
      "an open terminal must block shutdown",
    );
    const first = await service.stop();
    assert.deepEqual([first.status, first.impact.terminals], ["confirm", 1]);
    // Not answering it leaves the terminal usable.
    await service.assertTrusted();
    assert.ok(
      await call(
        desktop,
        async (r, id) => (await r.terminals.list()).some((t) => t.id === id),
        ids[0],
      ),
    );
    // Another terminal is more than the user agreed to.
    ids.push(await openTerminal(desktop));
    const second = await service.stop(first.confirmation);
    assert.deepEqual(
      [second.status, second.changed, second.impact.terminals],
      ["confirm", true, 2],
    );
  } finally {
    for (const id of ids)
      await call(desktop, (r, id) => r.terminals.close(id, true), id);
  }
  console.log(
    "PASS: Web and desktop share one service. Desktop still usable after busy shutdown.",
  );
}

async function runPhase(frontend, exercise) {
  const isDesktop = frontend === "desktop";
  const service = await startRuntime({
    app,
    workspace,
    ...(!isDesktop
      ? { frontend: "web", cliDir: process.env.OHBABY_TEST_WEB_CLI }
      : {}),
  });
  let win;
  try {
    win = isDesktop
      ? createWindow(service, browserSession(new URL(service.origin)))
      : new BrowserWindow({
          width: 1320,
          height: 850,
          show: false,
          webPreferences: {
            partition: "plain-web",
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            backgroundThrottling: false,
          },
        });
    if (isDesktop) win.once("ready-to-show", () => win.show());
    await load(win, service.url);
    if (isDesktop) {
      assert.ok(
        await win.webContents.executeJavaScript(
          "!!window.ohbabyDesktop?.browser",
        ),
      );
      await checkPrivatePages(win, service.origin);
    } else {
      assert.equal(
        await win.webContents.executeJavaScript("typeof window.ohbabyDesktop"),
        "undefined",
      );
      const desktop = await startRuntime({ app, workspace });
      assert.equal(desktop.origin, service.origin);
      assert.deepEqual(await desktop.stop(), detached);
      await service.assertTrusted();
    }
    return await exercise(win, service);
  } finally {
    if (win && !win.isDestroyed()) win.destroy();
    await leave(service);
  }
}

async function test() {
  await app.whenReady();
  Menu.setApplicationMenu(null);
  await new Promise((resolve) => provider.listen(0, "127.0.0.1", resolve));
  writeFileSync(
    join(home, "model.json"),
    JSON.stringify({
      apiConfig: {
        apiKeyEnv: "OHBABY_E2E_API_KEY",
        baseUrl: "http://127.0.0.1:" + provider.address().port + "/v1",
        interfaceProvider: "openai-compatible",
      },
      defaultModel: "test-model",
      provider: "test-openai",
      llmParams: { contextWindowTokens: 32768, maxTokens: 256, temperature: 0 },
    }),
  );
  const { sessionId, panels } = await runPhase(
    "desktop",
    async (desktop, service) => {
      await checkDesktopOwnership(desktop, service);
      const sessionId = await testDesktopChat(desktop);
      assert.equal(prompts, 1);
      const panels = await testDesktopPanels({ desktop, workspace });
      assert.notEqual(sessionId, panels.sessionId);
      return { sessionId, panels };
    },
  );

  const webState = await runPhase("web", async (web) => {
    const runtime = await startRuntime({ app, workspace });
    const observer = createWindow(
      runtime,
      browserSession(new URL(runtime.origin)),
    );
    observer.once("ready-to-show", () => observer.show());
    try {
      await load(observer, runtime.url);
      await testWebChat(web, sessionId, observer, async () => {
        assert.equal((await runtime.stopForUpdate()).status, "busy");
        if (process.env.OHBABY_CAPTURE_DIR) {
          await delay(450);
          const image = await observer.webContents.capturePage();
          writeFileSync(
            join(process.env.OHBABY_CAPTURE_DIR, "occupied.png"),
            image.toPNG(),
          );
        }
        secondTurn.resolve();
      });
    } finally {
      secondTurn.resolve();
      observer.destroy();
      assert.deepEqual(await runtime.stop(), detached);
    }
    assert.equal(prompts, 2);
    const state = await inspect(web, sessionId);
    assert.equal(String(state.history), panels.recall);
    await checkSideChat(web, sessionId);
    await testWebPanels({ web, previous: panels });
    await updateHistory(web, !state.history);
    return state;
  });

  await runPhase("desktop", async (desktop, service) => {
    await checkResumedChat(desktop, sessionId);
    assert.deepEqual(await inspect(desktop, sessionId), {
      ...webState,
      history: !webState.history,
    });
    await updateHistory(desktop, webState.history);
    assert.deepEqual(await inspect(desktop, sessionId), webState);
    await checkSideChat(desktop, sessionId);
    await checkArchivedPanel(desktop, panels.sessionId);
    await checkConfirmedQuit(desktop, service);
  });
  console.log(
    "PASS: simultaneous clients and draft protection, search, HTML/JSONL export, settings, side chat, archive and restore.",
  );
  assert.equal(prompts, 2);
  const db = new DatabaseSync(database, { readOnly: true });
  try {
    const row = db
      .prepare("SELECT title, status FROM session WHERE id=?")
      .get(sessionId);
    assert.equal(row.title, "Renamed shared test chat");
    assert.equal(row.status, "active");
  } finally {
    db.close();
  }
  console.log(
    "PASS: desktop → Web → desktop retained the original SQLite session.",
  );
}
test()
  .then(
    () => app.exit(0),
    (error) => {
      console.error(error);
      app.exit(1);
    },
  )
  .finally(() => provider.close());
