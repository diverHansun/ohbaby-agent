"use strict";
// The startup prompts of the real main process and window code.
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { mkdtempSync, readFileSync, rmSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { setImmediate: turn } = require("node:timers/promises");
const language = require("../src/language.cjs");
const { startWithRetry } = require("../src/startup.cjs");
const { launch, load, src } = require("./main-app.cjs");

const conflict = (startupReason, fields) =>
  Object.assign(new Error("raw daemon error, token=secret"), {
    startupReason,
    ...fields,
  });

const service = () => ({ url: "http://127.0.0.1:1/", stop: async () => true });

test("once its service has exited, the App only reads the records", async (t) => {
  const asked = [];
  const app = launch(t, [
    {
      ...service(),
      async stopForUpdate(confirmation) {
        asked.push(confirmation);
        return { status: "unclean", exited: true };
      },
    },
  ]);
  await app.next("window");
  app.lastUpdate.resolve();
  const { stop, afterStop, inspect } = app.seen.update;
  assert.equal((await stop("seen")).exited, true);
  afterStop();
  assert.equal(app.seen.destroyed, true);
  assert.deepEqual(await stop(), { status: "absent" });
  assert.deepEqual(asked, ["seen"]);
  assert.deepEqual(await inspect(12_000), { kind: "clear", waitMs: 12_000 });
});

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
  assert.equal(app.seen.updateHandled, undefined);
  app.answer(0);
  await turn();
  assert.equal(app.seen.updateHandled, true);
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

test("an empty rejection passes through and a blank log directory falls back to the default", async (t) => {
  await assert.rejects(
    startWithRetry(() => Promise.reject(null)),
    (error) => error === null,
  );
  const previous = process.env;
  t.after(() => (process.env = previous));
  for (const [value, expected] of [
    ["  ", join("/ohbaby-test", "logs", "serve")],
    [" /ohbaby-logs ", join("/ohbaby-logs", "serve")],
  ]) {
    process.env = {
      ...previous,
      OHBABY_HOME: "/ohbaby-test",
      OHBABY_LOG_DIR: value,
    };
    let shown;
    await startWithRetry(
      () => Promise.reject(conflict("record")),
      async (options) => {
        shown = options;
        return { response: 1 };
      },
    );
    assert.ok(shown.detail.endsWith("Log location: " + expected));
  }
});

test("the guidance names the retry button as it is labelled in every language", (t) => {
  // save() writes the preference, so point it at a disposable profile.
  const profile = mkdtempSync(join(tmpdir(), "ohbaby-language-"));
  language.initialize({
    getPath: () => profile,
    getPreferredSystemLanguages: () => ["en"],
  });
  t.after(() => {
    language.save("en");
    rmSync(profile, { recursive: true, force: true });
  });
  const { languageNames } = require("../../ohbaby-web/src/i18n/locale.ts");
  for (const locale of Object.keys(languageNames)) {
    language.save(locale);
    assert.equal(readFileSync(join(profile, "language.txt"), "utf8"), locale);
    assert.ok(
      language.t("startupConflictHelp").includes(language.t("retry")),
      locale,
    );
  }
});

test("the cleanup notice goes once to a trusted page in a visible window", async (t) => {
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
    show() {
      this.emit("show");
    }
    isDestroyed() {
      return !!this.destroyed;
    }
    close() {
      this.destroyed = true;
      this.emit("closed");
    }
  }
  const { createWindow } = load(t, src("window.cjs"), {
    [require.resolve("electron")]: { app: {}, BrowserWindow },
    [src("browser.cjs")]: { createBrowserHost: () => ({ dispose() {} }) },
  });
  const runtime = { ...service(), cleanupUnconfirmed: true };
  const open = (updateHandled) => {
    const win = createWindow(runtime, {}, undefined, updateHandled);
    const handler = handlers.get("cleanup-notice:take");
    const event = { senderFrame: win.webContents.mainFrame };
    return { win, event, take: (sent = event) => handler(sent) };
  };

  // Closed before it was ever shown, as when loading fails.
  const failed = open();
  const unseen = failed.take();
  await turn();
  assert.equal(runtime.cleanupUnconfirmed, true);
  failed.win.close();
  assert.equal(await unseen, false);

  // Electron clears senderFrame when its page navigates away.
  const reloaded = open();
  const stale = reloaded.take();
  reloaded.event.senderFrame = null;
  reloaded.win.emit("ready-to-show");
  assert.equal(await stale, false);
  const other = { senderFrame: { url: "http://127.0.0.1:1/" } };
  assert.equal(await reloaded.take(other), false);
  reloaded.win.webContents.mainFrame.url = "http://127.0.0.1:1/other";
  const { mainFrame } = reloaded.win.webContents;
  assert.equal(await reloaded.take({ senderFrame: mainFrame }), false);
  assert.equal(runtime.cleanupUnconfirmed, true);

  // Visible, but the last update's prompt is still open. StrictMode asks twice.
  const update = Promise.withResolvers();
  const visible = open(update.promise);
  const answers = Promise.all([visible.take(), visible.take()]);
  visible.win.emit("ready-to-show");
  await turn();
  assert.equal(runtime.cleanupUnconfirmed, true);
  update.resolve();
  assert.deepEqual(await answers, [true, false]);

  const next = open();
  next.win.show();
  assert.equal(await next.take(), false);
  // Joining a service someone else started leaves the field unset.
  delete runtime.cleanupUnconfirmed;
  assert.equal(await next.take(), false);
});
