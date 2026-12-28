"use strict";
// Runs the real main process with Electron replaced, so prompts and window
// handling are covered without a display, a daemon or a network.
const { EventEmitter, once } = require("node:events");
const { join } = require("node:path");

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

function cancelable() {
  return {
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
  };
}

function stubWindow() {
  const win = new EventEmitter();
  return Object.assign(win, {
    webContents: Object.assign(new EventEmitter(), {
      setWindowOpenHandler: (handler) => (win.openHandler = handler),
    }),
    visible: false,
    minimized: false,
    fullScreen: false,
    loadURL: async (url) => void (win.url = url),
    isDestroyed: () => !!win.destroyed,
    isVisible: () => win.visible,
    isMinimized: () => win.minimized,
    isFullScreen: () => win.fullScreen,
    // The real change ends later, with a leave-full-screen event.
    setFullScreen: (value) => (win.leavingFullScreen = !value),
    restore: () => (win.minimized = false),
    show() {
      win.visible = true;
      win.emit("show");
    },
    hide: () => (win.visible = false),
    focus() {},
    // Like the red button or the ×.
    close() {
      const event = cancelable();
      win.emit("close", event);
      if (!event.defaultPrevented) win.destroy();
    },
    destroy() {
      if (win.destroyed) return;
      win.destroyed = true;
      win.visible = false;
      win.emit("closed");
    },
  });
}

// Each attempt throws, becomes the service, or is called for its result. Prompts
// wait for answer(). With `hold`, the page is not ready until seen.window.ready().
// "page" and "window" announce that the main window was created and shown. `last`
// is what became of the previous update, or a promise for it.
function launch(
  t,
  attempts,
  { platform, hold, loginPath, splashFails, last } = {},
) {
  const previous = process.env;
  process.env = {
    ...previous,
    OHBABY_HOME: "/ohbaby-test",
    OHBABY_NO_UPDATE_CHECK: "1",
  };
  delete process.env.OHBABY_LOG_DIR;
  t.after(() => (process.env = previous));
  if (platform) {
    const actual = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { ...actual, value: platform });
    t.after(() => Object.defineProperty(process, "platform", actual));
  }
  const events = new EventEmitter();
  const seen = {
    prompts: [],
    owners: [],
    windows: 0,
    starts: 0,
    queries: 0,
    recover: 0,
    quits: 0,
  };
  const windows = [];
  const openWindow = () => {
    const win = stubWindow();
    windows.push(win);
    return win;
  };
  const updates = {
    blocking: false,
    beforeQuitForUpdate() {},
    getState: () => ({}),
    recover: async () => void seen.recover++,
  };
  const powerMonitor = new EventEmitter();
  let answer;
  const app = Object.assign(new EventEmitter(), {
    isPackaged: !!loginPath,
    requestSingleInstanceLock: () => true,
    whenReady: async () => {},
    setAppUserModelId() {},
    getPath: () => join(__dirname, "missing-profile"),
    getVersion: () => "1.0.0",
    getPreferredSystemLanguages: () => ["en"],
    // Once nothing prevents it, Electron closes every window and quits.
    quit() {
      if (seen.quits) return;
      const event = cancelable();
      app.emit("before-quit", event);
      if (event.defaultPrevented) return;
      seen.quits++;
      for (const win of windows) if (!win.destroyed) win.close();
      events.emit("quit");
    },
  });
  load(t, src("main.cjs"), {
    [require.resolve("electron")]: {
      app,
      // Used by the startup window. The other windows are stubbed below.
      BrowserWindow: function BrowserWindow(options) {
        const win = (seen.splash = Object.assign(openWindow(), { options }));
        if (splashFails) win.loadURL = () => Promise.reject(new Error("load"));
        else setImmediate(() => win.destroyed || win.emit("ready-to-show"));
        return win;
      },
      autoUpdater: new EventEmitter(),
      powerMonitor,
      Menu: { buildFromTemplate() {}, setApplicationMenu() {} },
      dialog: {
        showErrorBox: (_title, message) => events.emit("error", message),
        showMessageBox(...args) {
          const options = args.pop();
          seen.prompts.push(options);
          seen.owners.push(args[0]);
          const reply = Promise.withResolvers();
          answer = (response) => reply.resolve({ response });
          // Electron answers an aborted prompt with its cancelId.
          const cancel = () => reply.resolve({ response: options.cancelId });
          options.signal?.addEventListener("abort", cancel);
          if (options.signal?.aborted) cancel();
          setImmediate(() => events.emit("prompt", options));
          return reply.promise;
        },
      },
    },
    [require.resolve("electron-updater")]: { autoUpdater: {} },
    [src("runtime.cjs")]: {
      checkInstallation: async ({ waitMs }) => ({ kind: "clear", waitMs }),
      async startRuntime({ onExit, signal, pathReady }) {
        await pathReady;
        signal.throwIfAborted();
        const result = attempts[seen.starts++];
        if (result instanceof Error) throw result;
        seen.onExit = onExit;
        return typeof result === "function" ? result(signal) : result;
      },
    },
    [src("startup-window.cjs")]: undefined,
    [src("shell-path.cjs")]: { loginPath },
    [src("browser.cjs")]: { browserSession: () => ({}) },
    [src("window.cjs")]: {
      createWindow(_service, _profile, _updates, updateHandled) {
        seen.windows++;
        void updateHandled.then(() => (seen.updateHandled = true));
        const win = (seen.window = openWindow());
        const loaded = Promise.withResolvers();
        win.loadURL = () => loaded.promise;
        win.fail = loaded.reject;
        win.ready = () => {
          win.webContents.emit("did-navigate");
          win.emit("ready-to-show");
        };
        win.once("show", () => setImmediate(() => events.emit("window")));
        setImmediate(() => {
          events.emit("page");
          if (!hold && !win.destroyed) win.ready();
        });
        return win;
      },
    },
    [src("pending.cjs")]: {
      async consumePending(dir, current, deps) {
        seen.queries++;
        seen.pending = { dir, current, ...deps };
        return last;
      },
    },
    [src("update-window.cjs")]: {
      desktopUpdates(options) {
        seen.update = options;
        return {
          open() {
            this.panel = seen.panel = openWindow();
          },
          updates,
        };
      },
    },
  });
  return {
    app,
    seen,
    updates,
    powerMonitor,
    next: async (name) => (await once(events, name))[0],
    answer: (response) => answer(response),
  };
}

module.exports = { launch, load, src };
