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

function stubWindow(seen) {
  const win = new EventEmitter();
  return Object.assign(win, {
    visible: true,
    minimized: false,
    fullScreen: false,
    loadURL: async () => {},
    isMinimized: () => win.minimized,
    isFullScreen: () => win.fullScreen,
    // The real change ends later, with a leave-full-screen event.
    setFullScreen: (value) => (win.leavingFullScreen = !value),
    restore: () => (win.minimized = false),
    show: () => (win.visible = true),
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
      win.destroyed = seen.destroyed = true;
      win.emit("closed");
    },
  });
}

// Each attempt either throws or becomes the service. Prompts wait for answer().
function launch(t, attempts, { platform } = {}) {
  const previous = process.env;
  process.env = { ...previous, OHBABY_HOME: "/ohbaby-test" };
  delete process.env.OHBABY_LOG_DIR;
  t.after(() => (process.env = previous));
  if (platform) {
    const actual = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { ...actual, value: platform });
    t.after(() => Object.defineProperty(process, "platform", actual));
  }
  const events = new EventEmitter();
  const lastUpdate = Promise.withResolvers();
  const seen = {
    prompts: [],
    owners: [],
    windows: 0,
    starts: 0,
    queries: 0,
    recover: 0,
    quits: 0,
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
    isPackaged: false,
    requestSingleInstanceLock: () => true,
    whenReady: async () => {},
    setAppUserModelId() {},
    getPath: () => join(__dirname, "missing-profile"),
    getVersion: () => "1.0.0",
    getPreferredSystemLanguages: () => ["en"],
    quit() {
      const event = cancelable();
      app.emit("before-quit", event);
      if (event.defaultPrevented) return;
      seen.quits++;
      events.emit("quit");
    },
  });
  load(t, src("main.cjs"), {
    [require.resolve("electron")]: {
      app,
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
      async startRuntime({ onExit }) {
        const result = attempts[seen.starts++];
        if (result instanceof Error) throw result;
        seen.onExit = onExit;
        return result;
      },
    },
    [src("browser.cjs")]: { browserSession: () => ({}) },
    [src("window.cjs")]: {
      createWindow(_service, _profile, _updates, updateHandled) {
        seen.windows++;
        void updateHandled.then(() => (seen.updateHandled = true));
        setImmediate(() => events.emit("window"));
        return (seen.window = stubWindow(seen));
      },
    },
    [src("update.cjs")]: {
      previousUpdate() {
        seen.queries++;
        return lastUpdate.promise;
      },
    },
    [src("update-window.cjs")]: {
      desktopUpdates(options) {
        seen.update = options;
        return { open() {}, updates };
      },
    },
  });
  return {
    app,
    seen,
    updates,
    lastUpdate,
    powerMonitor,
    next: async (name) => (await once(events, name))[0],
    answer: (response) => answer(response),
  };
}

module.exports = { launch, load, src };
