"use strict";
// Runs the real main process and window code with Electron replaced, so the
// startup prompts are covered without a display, a daemon or a network.
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter, once } = require("node:events");
const { join } = require("node:path");
const { setImmediate: turn } = require("node:timers/promises");
const language = require("../src/language.cjs");

const src = (name) => require.resolve("../src/" + name);

function load(t, target, stubs) {
  const saved = new Map();
  for (const [path, exports] of [[target], ...Object.entries(stubs)]) {
    saved.set(path, require.cache[path]);
    if (exports) require.cache[path] = { id: path, loaded: true, exports };
    else delete require.cache[path];
  }
  t.after(() => {
    for (const [path, module] of saved)
      if (module) require.cache[path] = module;
      else delete require.cache[path];
  });
  return require(target);
}

const conflict = (startupReason, fields) =>
  Object.assign(new Error("raw daemon error, token=secret"), {
    startupReason,
    ...fields,
  });

// Each attempt either throws or becomes the service. Prompts wait for answer().
function launch(t, attempts) {
  const previous = process.env;
  process.env = { ...previous, OHBABY_HOME: "/ohbaby-test" };
  delete process.env.OHBABY_LOG_DIR;
  t.after(() => (process.env = previous));
  const events = new EventEmitter();
  const lastUpdate = Promise.withResolvers();
  const seen = { prompts: [], windows: 0, starts: 0, queries: 0, recover: 0 };
  let answer;
  const app = Object.assign(new EventEmitter(), {
    isPackaged: false,
    requestSingleInstanceLock: () => true,
    whenReady: async () => {},
    setAppUserModelId() {},
    getPath: () => join(__dirname, "missing-profile"),
    getVersion: () => "1.0.0",
    getPreferredSystemLanguages: () => ["en"],
    quit: () => events.emit("quit"),
  });
  load(t, src("main.cjs"), {
    [require.resolve("electron")]: {
      app,
      autoUpdater: new EventEmitter(),
      Menu: { buildFromTemplate() {}, setApplicationMenu() {} },
      dialog: {
        showErrorBox: (_title, message) => events.emit("error", message),
        showMessageBox(options) {
          seen.prompts.push(options);
          const reply = Promise.withResolvers();
          answer = (response) => reply.resolve({ response });
          setImmediate(() => events.emit("prompt", options));
          return reply.promise;
        },
      },
    },
    [require.resolve("electron-updater")]: { autoUpdater: {} },
    [src("runtime.cjs")]: {
      hasLiveDaemon: async () => false,
      async startRuntime() {
        const result = attempts[seen.starts++];
        if (result instanceof Error) throw result;
        return result;
      },
    },
    [src("browser.cjs")]: { browserSession: () => ({}) },
    [src("window.cjs")]: {
      createWindow() {
        seen.windows++;
        setImmediate(() => events.emit("window"));
        return Object.assign(new EventEmitter(), { loadURL: async () => {} });
      },
    },
    [src("update.cjs")]: {
      previousUpdate() {
        seen.queries++;
        return lastUpdate.promise;
      },
    },
    [src("update-window.cjs")]: {
      desktopUpdates: () => ({
        open() {},
        updates: {
          beforeQuitForUpdate() {},
          getState: () => ({}),
          recover: async () => void seen.recover++,
        },
      }),
    },
  });
  return {
    seen,
    lastUpdate,
    next: async (name) => (await once(events, name))[0],
    answer: (response) => answer(response),
  };
}

const service = () => ({ url: "http://127.0.0.1:1/", stop: async () => true });

test("an identity conflict prompts at once, adds details when it persists and starts after a retry", async (t) => {
  const error = () => conflict("identity", { pid: 4242 });
  const app = launch(t, [error(), error(), service()]);
  // The previous update is still being checked throughout.
  const first = await app.next("prompt");
  assert.match(first.message, /previous ohbaby service has stopped/);
  assert.match(first.detail, /press Ctrl\+C there/);
  assert.doesNotMatch(first.detail, /4242|Log location/);
  assert.deepEqual(first.buttons, ["Try again", "Quit"]);
  assert.deepEqual(
    [first.type, first.defaultId, first.cancelId],
    ["warning", 0, 1],
  );
  app.answer(0);
  const second = await app.next("prompt");
  assert.match(second.message, /Still couldn’t confirm/);
  assert.match(second.detail, /Process ID: 4242/);
  assert.ok(second.detail.includes(join("/ohbaby-test", "logs", "serve")));
  app.answer(0);
  await app.next("window");
  assert.deepEqual(
    [app.seen.starts, app.seen.windows, app.seen.queries],
    [3, 1, 1],
  );
  // The same update result is still handled once the service is up.
  app.lastUpdate.resolve("cli");
  assert.match((await app.next("prompt")).message, /ohbaby update/);
  app.answer(0);
  assert.doesNotMatch(JSON.stringify(app.seen.prompts), /secret/);
});

test("quitting or dismissing the prompt ends this launch without another attempt", async (t) => {
  const app = launch(t, [conflict("timeout"), service()]);
  await app.next("prompt");
  const quit = app.next("quit");
  app.answer(1);
  await quit;
  await turn();
  assert.deepEqual([app.seen.starts, app.seen.windows], [1, 0]);
});

test("record and timeout failures keep their own text, then other errors use the existing dialog", async (t) => {
  const app = launch(t, [
    conflict("timeout"),
    conflict("record", { fileName: "daemon-state.json" }),
    conflict("timeout"),
    conflict("timeout"),
    new Error("Simulated CLI failure"),
  ]);
  const prompts = [];
  for (let i = 0; i < 4; i++) {
    prompts.push(await app.next("prompt"));
    app.answer(0);
  }
  const [slow, record, slowAgain, stillSlow] = prompts;
  assert.match(slow.message, /too long to start/);
  assert.match(record.detail, /File: daemon-state\.json/);
  assert.match(record.detail, /Log location: /);
  // Only the same failure twice in a row counts as persisting.
  assert.deepEqual(slowAgain, slow);
  assert.match(stillSlow.detail, /Log location: /);

  app.lastUpdate.resolve(undefined);
  const plain = await app.next("prompt");
  assert.equal(plain.message, "Simulated CLI failure");
  assert.deepEqual(plain.buttons, ["Check for updates", "Quit"]);
  app.answer(0);
  await turn();
  assert.deepEqual([app.seen.recover, app.seen.windows], [1, 0]);
});

test("the guidance names the retry button as it is labelled in every language", async (t) => {
  t.after(() => language.save("en"));
  const { languageNames } = require("../../ohbaby-web/src/i18n/locale.ts");
  for (const locale of Object.keys(languageNames)) {
    language.save(locale);
    assert.ok(
      language.t("startupConflictHelp").includes(language.t("retry")),
      locale,
    );
  }
});

test("only the first trusted page to ask gets the cleanup notice", (t) => {
  const handlers = new Map();
  class BrowserWindow extends EventEmitter {
    constructor() {
      super();
      const frame = { url: "http://127.0.0.1:1/" };
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: frame,
        getURL: () => frame.url,
        setWindowOpenHandler() {},
        session: {
          webRequest: { onBeforeRequest() {}, onBeforeSendHeaders() {} },
        },
        ipc: { on() {}, handle: (name, fn) => handlers.set(name, fn) },
      });
    }
  }
  const { createWindow } = load(t, src("window.cjs"), {
    [require.resolve("electron")]: { app: {}, BrowserWindow },
    [src("browser.cjs")]: { createBrowserHost: () => ({}) },
  });
  const runtime = { ...service(), cleanupUnconfirmed: true };
  const open = () => {
    const { mainFrame } = createWindow(runtime, {}).webContents;
    const take = handlers.get("cleanup-notice:take");
    return (senderFrame = mainFrame) => take({ senderFrame });
  };
  const take = open();
  assert.equal(take({ url: "http://127.0.0.1:1/" }), false);
  assert.equal(take(), true);
  assert.equal(take(), false);
  assert.equal(open()(), false);
  // Joining a service someone else started leaves the field unset.
  delete runtime.cleanupUnconfirmed;
  assert.equal(open()(), false);
});
