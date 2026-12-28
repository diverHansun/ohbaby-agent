"use strict";
const { app, dialog, Menu, powerMonitor } = require("electron");
const { t, initialize } = require("./language.cjs");
const { createStartupWindow } = require("./startup-window.cjs");
const { quitService } = require("./quit.cjs");
// Whatever the startup window does not need is loaded after it, in run().

// The default menu takes its labels from app.name, which has to stay "ohbaby":
// the user data directory depends on it.
function macMenu() {
  const name = "ohbaby agent";
  return Menu.buildFromTemplate([
    {
      label: name,
      submenu: [
        { role: "about", label: "About " + name },
        { type: "separator" },
        { role: "services" },
        { type: "separator" },
        { role: "hide", label: "Hide " + name },
        { role: "hideOthers" },
        { role: "unhide" },
        { type: "separator" },
        { role: "quit", label: "Quit " + name },
      ],
    },
    { role: "fileMenu" },
    { role: "editMenu" },
    { role: "viewMenu" },
    { role: "windowMenu" },
  ]);
}

async function run() {
  if (!app.requestSingleInstanceLock()) return app.exit(0);
  // The main window, hidden until its page is ready, and its stand-in.
  let window, splash;
  let service, updates;
  // Lasts until the main window is on screen or the update window has to help.
  // Up to then quitting only gives up this launch.
  let starting = true;
  const launch = new AbortController();
  const splashReady = Promise.withResolvers();
  // The user asked to quit. Ends again only if they cancel.
  let quitting = false;
  // Nothing holds back the quit any more, so closing a window means closing it.
  let leaving = false;
  let prompt;
  let sessionEndedAt = -Infinity;
  // Another app can still cancel a shutdown, and nothing reports that. Forget
  // the announcement after a minute, so that a later quit asks again.
  const sessionEnding = () => performance.now() - sessionEndedAt < 60_000;
  function endSession() {
    sessionEndedAt = performance.now();
    prompt?.abort();
    if (starting) app.quit();
  }
  function reveal(win) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
  function activate() {
    if (leaving) return;
    if (starting || splash) {
      if (splash?.isVisible()) reveal(splash);
      return;
    }
    const active = quitting ? window : (updates?.panel ?? window);
    if (active) reveal(active);
    else if (!quitting && updates?.updates.getState().reopen) updates.open();
  }
  // macOS keeps the page with its unsent text and draft terminals.
  function hide(win) {
    if (!win.isFullScreen()) return win.hide();
    // Hiding a full-screen window would leave an empty space behind.
    win.once("leave-full-screen", () => {
      if (!quitting) win.hide();
    });
    win.setFullScreen(false);
  }
  // Every native prompt, one at a time. Resolves to the index of the chosen
  // button, or to undefined once nobody should answer it any more.
  async function showPrompt({ signal, ...text }) {
    if (starting && splash) await splashReady.promise;
    if (sessionEnding() || leaving || launch.signal.aborted) return undefined;
    const current = (prompt = new AbortController());
    const options = {
      title: "ohbaby agent",
      ...text,
      signal: AbortSignal.any([current.signal, ...(signal ? [signal] : [])]),
    };
    // Nobody can see a prompt attached to a hidden window. On macOS a signal
    // only closes an attached one.
    const owner = starting
      ? splash?.isVisible()
        ? splash
        : undefined
      : window;
    if (owner && !owner.isVisible()) owner.show();
    const { response } = await (owner
      ? dialog.showMessageBox(owner, options)
      : dialog.showMessageBox(options));
    return current.signal.aborted ? undefined : response;
  }
  // Asks about quitting. Resolves to the chosen action.
  async function ask({ choices, ...text }, signal) {
    if (window && !sessionEnding()) reveal(window);
    const choice = await showPrompt({
      type: "warning",
      ...text,
      buttons: choices.map(([, label]) => label),
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      signal,
    });
    return choices[choice]?.[0];
  }
  // News about the last update can arrive late. It neither brings back a window
  // the user has hidden nor gets in the way of quitting.
  async function notify(options) {
    if (window && !window.isVisible())
      await new Promise((resolve) => window.once("show", resolve));
    if (!window || quitting || leaving) return undefined;
    return showPrompt(options);
  }
  // Only this App lets go. The service may be in use, and otherwise retires by
  // itself. Whatever still arrives for this launch is dropped.
  function cancelLaunch() {
    starting = false;
    launch.abort();
    dropService();
  }
  function dropService() {
    window?.destroy();
    service?.detach();
    service = undefined;
  }
  function closeWindows() {
    window?.destroy();
    window = undefined;
    updates.panel?.destroy();
  }
  app.on("second-instance", activate);
  app.on("activate", activate);
  app.on("window-all-closed", () => {
    if (!starting && !quitting && process.platform !== "darwin") app.quit();
  });
  app.on("before-quit", (event) => {
    if (starting) cancelLaunch();
    const { blocking } = updates?.updates ?? {};
    leaving = !blocking && (!service || sessionEnding());
    if (!leaving) event.preventDefault();
    if (!leaving && (blocking || quitting)) return;
    // From here on the only thing to ask about is quitting itself.
    prompt?.abort();
    if (leaving) return;
    quitting = true;
    quitService({ service, ask, closeWindows })
      .catch((error) => {
        // Never trap the user in the App. Raw errors stay out of the log.
        console.warn("Unexpected failure while quitting.", error?.code);
        service.detach();
        return true;
      })
      .then((quit) => {
        quitting = quit;
        if (!quit) return;
        service = undefined;
        closeWindows();
        app.quit();
      });
  });
  await app.whenReady();
  if (launch.signal.aborted) return;
  initialize(app);
  if (process.platform === "win32") app.setAppUserModelId("ai.ohbaby.desktop");
  Menu.setApplicationMenu(process.platform === "darwin" ? macMenu() : null);
  // macOS and Linux announce a shutdown here. Whether this covers logging out
  // is up to the system, and otherwise the App quits as usual. Windows tells
  // each window instead.
  powerMonitor.on("shutdown", endSession);

  splash = createStartupWindow();
  const shellPath =
    app.isPackaged && process.platform !== "win32"
      ? require("./shell-path.cjs").loginPath(process.env.PATH, {
          signal: launch.signal,
        })
      : undefined;
  splash.on("close", (event) => {
    if (leaving) return;
    event.preventDefault();
    // On macOS a nested quit can be cancelled by this same close event.
    if (starting) launch.abort();
    setImmediate(() => app.quit());
  });
  splash.on("session-end", endSession);
  splash.once("closed", () => {
    splash = undefined;
    splashReady.resolve();
  });
  splash.once("ready-to-show", () => {
    if (!starting || launch.signal.aborted || !splash) return;
    splash.show();
    splashReady.resolve();
    // Slow to load on Windows, so use the time the service takes to start.
    setImmediate(() => {
      if (starting) loadUpdates();
    });
  });

  const { createWindow } = require("./window.cjs");
  const { startRuntime, checkInstallation } = require("./runtime.cjs");
  const { startWithRetry } = require("./startup.cjs");
  const { browserSession } = require("./browser.cjs");
  const { previousUpdate } = require("./update.cjs");

  function loadUpdates() {
    if (updates) return;
    const { desktopUpdates } = require("./update-window.cjs");
    updates = desktopUpdates({
      updater: require("electron-updater").autoUpdater,
      isQuitting: () => quitting,
      requiresMove: () =>
        process.platform === "darwin" &&
        app.isPackaged &&
        !app.isInApplicationsFolder(),
      stop: async (confirmation) => {
        // Finish reading the last attempt before this one can replace its marker.
        await previous;
        if (service) return service.stopForUpdate(confirmation);
        // Startup recovery, or a retry after our service has exited. Never stop
        // another one from this app: inspect decides from the records alone.
        return { status: "absent" };
      },
      inspect: (waitMs) => checkInstallation({ app, waitMs }),
      afterStop() {
        service = undefined;
        window?.destroy();
      },
    });
    require("electron").autoUpdater.on(
      "before-quit-for-update",
      updates.updates.beforeQuitForUpdate,
    );
  }
  function onExit(error) {
    // A launch or quit in progress finds out by itself what happened.
    if (starting || quitting || !service) return;
    if (updates.updates.blocking || sessionEnding()) return;
    service = undefined;
    if (error) dialog.showErrorBox("ohbaby agent", error.message);
    app.quit();
  }
  // Holds back only the cleanup notice, never the window itself.
  const updateHandled = Promise.withResolvers();
  // Resolves once the verified page can be shown.
  function open() {
    loadUpdates();
    const win = createWindow(
      service,
      browserSession(new URL(service.url)),
      updates,
      updateHandled.promise,
    );
    window = win;
    win.on("close", (event) => {
      if (leaving) return;
      event.preventDefault();
      if (updates.updates.blocking || quitting) return;
      if (process.platform === "darwin") hide(win);
      else app.quit();
    });
    win.on("session-end", endSession);
    win.once("closed", () => {
      window = undefined;
    });
    const { closed } = service;
    return new Promise((resolve, reject) => {
      const failed = () => reject(new Error(t("web")));
      const lost = () => reject(new Error(t("exit")));
      const done = () => {
        closed.removeEventListener("abort", lost);
        win.webContents.removeListener("render-process-gone", failed);
        resolve();
      };
      win.webContents.once("render-process-gone", failed);
      // An error page can be ready to show as well, but never navigates.
      win.webContents.once("did-navigate", () =>
        win.once("ready-to-show", done),
      );
      // The raw error contains the address and the workspace path.
      win.loadURL(service.url).catch(failed);
      closed.addEventListener("abort", lost, { once: true });
      if (closed.aborted) lost();
    });
  }
  // Reading the service records needs no PATH. Launching a process does.
  const pathReady = Promise.resolve(shellPath).then((path) => {
    if (path && !launch.signal.aborted) process.env.PATH = path;
  });
  const previous = pathReady
    .then(() => {
      if (!launch.signal.aborted)
        return previousUpdate(app.getPath("userData"), app.getVersion());
    })
    .catch(() => undefined);
  try {
    // Shown without waiting for the previous update's result, which stays
    // pending across retries and is handled once the service is up.
    const connected = await startWithRetry(
      () => startRuntime({ app, onExit, pathReady, signal: launch.signal }),
      showPrompt,
    );
    if (launch.signal.aborted) return connected?.detach();
    if (!connected) return app.quit();
    service = connected;
    await open();
    launch.signal.throwIfAborted();
    if (service.closed.aborted) throw new Error(t("exit"));
    // In this order, so that the App never runs out of windows.
    window.show();
    starting = false;
    splash?.destroy();
  } catch (error) {
    if (launch.signal.aborted) return;
    dropService();
    const last = await previous;
    if (launch.signal.aborted) return;
    const database = error.exitCode === 78;
    if (!database && !error.updateAvailable && last !== "retry") {
      const choice = await showPrompt({
        type: "error",
        message: error.message,
        buttons: [t("check"), t("quit")],
        cancelId: 1,
      });
      if (choice !== 0) return app.quit();
    }
    if (launch.signal.aborted) return;
    loadUpdates();
    updates.open();
    starting = false;
    // This is when the update window shows itself.
    updates.panel.once("ready-to-show", () => splash?.destroy());
    const reason = database
      ? t("database")
      : error.updateAvailable
        ? error.message
        : t("startup");
    await updates.updates.recover(
      last === "retry" ? t("incomplete") + " " + reason : reason,
    );
    return;
  }
  if (app.isPackaged && process.env.OHBABY_NO_UPDATE_CHECK !== "1") {
    const check = () => {
      if (!quitting) void updates.updates.check(false);
    };
    setTimeout(check, 10000).unref();
    setInterval(check, 4 * 60 * 60 * 1000).unref();
  }
  const last = await previous;
  let retry = false;
  if (last === "cli") {
    await notify({ message: t("cliFailed") });
  } else if (last === "retry") {
    const choice = await notify({
      message: t("incomplete"),
      buttons: [t("retry"), t("later")],
      cancelId: 1,
    });
    retry = choice === 0;
  }
  updateHandled.resolve();
  if (retry) {
    updates.open();
    await updates.updates.check();
  }
}
void run().catch((error) => {
  dialog.showErrorBox("ohbaby agent", error.message);
  app.quit();
});
