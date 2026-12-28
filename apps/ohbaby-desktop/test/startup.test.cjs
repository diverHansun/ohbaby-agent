"use strict";
// The startup prompts of the real main process and window code.
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter, once } = require("node:events");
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

const service = () => ({
  url: "http://127.0.0.1:1/",
  closed: new AbortController().signal,
  detached: 0,
  detach() {
    this.detached++;
  },
  stop: () => assert.fail("a launch never stops the service"),
});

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
  const { stop, afterStop, inspect } = app.seen.update;
  assert.equal((await stop("seen")).exited, true);
  afterStop();
  assert.equal(app.seen.window.destroyed, true);
  assert.deepEqual(await stop(), { status: "absent" });
  assert.deepEqual(asked, ["seen"]);
  assert.deepEqual(await inspect(12_000), { kind: "clear", waitMs: 12_000 });
});

test("an identity conflict prompts at once, adds details when it persists and starts after a retry", async (t) => {
  const error = () => conflict("identity", { pid: 4242 });
  const app = launch(t, [error(), error(), service()], { last: "retry" });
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
  // The record was consumed once, and its result is told once the App is open.
  assert.match((await app.next("prompt")).message, /update didn't finish/);
  assert.equal(app.seen.updateHandled, undefined);
  app.answer(1);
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
  assert.deepEqual({ ...slowAgain, signal: slow.signal }, slow);
  assert.match(stillSlow.detail, /Log location: /);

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
        return 1;
      },
    );
    assert.ok(shown.detail.endsWith("Log location: " + expected));
  }
});

const cancels = [
  ({ seen }) => seen.splash.close(),
  ({ app }) => app.quit(),
  ({ powerMonitor }) => powerMonitor.emit("shutdown"),
];

test("nothing comes back after a launch is cancelled, and the service is left alone", async (t) => {
  for (const platform of ["win32", "darwin", "linux"])
    for (const cancel of cancels) {
      const check = ({ seen, app }) => {
        app.emit("second-instance");
        assert.equal(seen.splash.destroyed, true);
        assert.deepEqual([seen.quits, seen.prompts.length], [1, 0]);
      };
      if (platform !== "win32") {
        const shell = Promise.withResolvers();
        let given;
        const early = launch(t, [service()], {
          platform,
          loginPath: (_path, { signal }) => ((given = signal), shell.promise),
        });
        await turn();
        cancel(early);
        assert.equal(given.aborted, true);
        shell.resolve("/bin");
        await turn();
        check(early);
        assert.equal(early.seen.starts, 0);
      }
      // A connection that arrives in spite of the signal is released.
      const connection = Promise.withResolvers();
      const late = service();
      let signal;
      const attempt = (given) => ((signal = given), connection.promise);
      const connecting = launch(t, [attempt], { platform });
      await turn();
      cancel(connecting);
      assert.equal(signal.aborted, true);
      connection.resolve(late);
      await turn();
      check(connecting);
      assert.deepEqual([late.detached, connecting.seen.windows], [1, 0]);

      const joined = service();
      const loading = launch(t, [joined], {
        platform,
        hold: true,
        last: "retry",
      });
      await loading.next("page");
      cancel(loading);
      const { window } = loading.seen;
      window.ready();
      loading.seen.onExit(new Error("late"));
      await turn();
      check(loading);
      assert.deepEqual([joined.detached, window.visible], [1, false]);
      assert.equal(window.destroyed, true);
    }
});

test("cancelling closes the open prompt and ignores its answer", async (t) => {
  for (const error of [conflict("timeout"), new Error("CLI")]) {
    const pending = Promise.withResolvers();
    const main = launch(t, [() => pending.promise, service()], {
      platform: "darwin",
    });
    await turn();
    if (!main.seen.splash.visible) await once(main.seen.splash, "show");
    main.seen.splash.hide();
    pending.reject(error);
    const { signal } = await main.next("prompt");
    const { seen } = main;
    // On macOS only an attached prompt can be closed.
    assert.equal(seen.owners[0], seen.splash);
    assert.equal(seen.splash.visible, true);
    main.app.quit();
    assert.equal(signal.aborted, true);
    main.answer(0);
    await turn();
    assert.deepEqual([seen.starts, seen.quits, seen.recover], [1, 1, 0]);
  }
});

test("no service starts before the last update is settled, or after cancelling meanwhile", async (t) => {
  for (const cancelled of [false, true]) {
    const last = Promise.withResolvers();
    const { app, seen } = launch(t, [service()], { last: last.promise });
    await turn();
    assert.deepEqual([seen.starts, seen.pending.signal.aborted], [0, false]);
    const { dir, current, inspect } = seen.pending;
    assert.deepEqual([dir, current], [app.getPath(), "1.0.0"]);
    // The previous App has already waited for its service to exit.
    assert.deepEqual(await inspect(), { kind: "clear", waitMs: 0 });
    if (cancelled) app.quit();
    assert.equal(seen.pending.signal.aborted, cancelled);
    last.resolve("retry");
    await turn();
    assert.equal(seen.starts, cancelled ? 0 : 1);
    if (cancelled)
      assert.deepEqual([seen.prompts, seen.panel], [[], undefined]);
  }
});

test("an older service in use offers a retry with its own text", async (t) => {
  const older = () => conflict("olderService", { pid: 4242 });
  const app = launch(t, [older(), older(), service()]);
  const first = await app.next("prompt");
  assert.match(first.message, /older ohbaby service/);
  assert.match(first.detail, /press Ctrl\+C/);
  assert.doesNotMatch(first.detail, /4242/);
  assert.deepEqual(first.buttons, ["Try again", "Quit"]);
  app.answer(0);
  const second = await app.next("prompt");
  assert.equal(second.message, first.message);
  assert.match(second.detail, /Process ID: 4242/);
  app.answer(0);
  await app.next("window");
  // Trying again only connects or starts a service.
  assert.deepEqual([app.seen.starts, app.seen.queries], [3, 1]);
});

test("the main window takes over from the startup window, even if that one failed to load", async (t) => {
  for (const splashFails of [false, true]) {
    const main = launch(t, [service()], {
      hold: true,
      splashFails,
      last: "retry",
    });
    await main.next("page");
    const { splash, window, owners } = main.seen;
    main.app.emit("second-instance");
    assert.deepEqual([splash.visible, window.visible], [!splashFails, false]);
    if (splashFails) assert.equal(splash.destroyed, true);
    // An error page is ready to show without having navigated.
    window.emit("ready-to-show");
    await turn();
    assert.deepEqual([window.visible, owners.length], [false, 0]);
    let covered;
    splash.once("closed", () => (covered = window.visible));
    window.ready();
    await main.next("prompt");
    if (!splashFails) assert.equal(covered, true);
    assert.equal(owners[0], window);
    assert.equal(main.seen.quits, 0);
  }
});

test("a page that cannot be shown leads to one error, then to the update window", async (t) => {
  for (const [fail, message] of [
    [({ window }) => window.fail(new Error("private address")), /Web UI/],
    [({ window }) => window.webContents.emit("render-process-gone"), /Web UI/],
    [
      ({ window, closed }) => {
        window.ready();
        closed.abort();
      },
      /service exited/,
    ],
    [({ closed }) => closed.abort(), /service exited/],
  ]) {
    const closed = new AbortController();
    const joined = { ...service(), closed: closed.signal };
    const main = launch(t, [joined], { hold: true });
    await main.next("page");
    const { seen } = main;
    fail({ window: seen.window, closed });
    seen.onExit(new Error("private"));
    assert.match((await main.next("prompt")).message, message);
    assert.deepEqual([joined.detached, seen.window.destroyed], [1, true]);
    main.answer(0);
    await turn();
    assert.deepEqual(
      [seen.prompts.length, seen.recover, seen.quits],
      [1, 1, 0],
    );
    // The App is never without a window.
    assert.equal(seen.splash.destroyed, undefined);
    seen.panel.emit("ready-to-show");
    assert.equal(seen.splash.destroyed, true);
  }
});

test("news about the last update gives way to quitting", async (t) => {
  const running = { ...service(), stop: () => new Promise(() => {}) };
  const main = launch(t, [running], { platform: "darwin", last: "retry" });
  const { signal } = await main.next("prompt");
  const { seen, app } = main;
  app.quit();
  assert.equal(signal.aborted, true);
  await turn();
  assert.equal(seen.panel, undefined);
});

test("the startup window is a static page without access to anything", async (t) => {
  const main = launch(t, [service()], { hold: true });
  await main.next("page");
  const { options, url, openHandler, webContents } = main.seen.splash;
  const { preload, partition, javascript, sandbox } = options.webPreferences;
  assert.deepEqual(
    [preload, partition, javascript, sandbox, options.show],
    [undefined, "ohbaby-startup", false, true, false],
  );
  assert.deepEqual(openHandler(), { action: "deny" });
  let prevented = false;
  webContents.emit("will-navigate", {
    preventDefault: () => (prevented = true),
  });
  assert.equal(prevented, true);
  assert.match(url, /^data:text\/html;charset=utf-8,/);
  const html = decodeURIComponent(url.slice(url.indexOf(",") + 1));
  assert.match(html, /default-src 'none'/);
  assert.match(html, /<p role="status">Starting ohbaby…<\/p>/);
  assert.doesNotMatch(html, /<script|<link|<a |https?:|url\(/);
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
    // The startup window's page takes this text as it is.
    assert.match(language.t("launching"), /^[^<>&{}]*ohbaby[^<>&{}]*…$/);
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
  reloaded.win.show();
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
  visible.win.show();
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
