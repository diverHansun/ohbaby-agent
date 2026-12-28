"use strict";
const { t } = require("./language.cjs");
const { app, dialog, Menu, powerMonitor } = require("electron");
const { createWindow } = require("./window.cjs");
const { startRuntime, checkInstallation } = require("./runtime.cjs");
const { startWithRetry } = require("./startup.cjs");
const { quitService } = require("./quit.cjs");
const { browserSession } = require("./browser.cjs");
const { desktopUpdates } = require("./update-window.cjs");
const { previousUpdate } = require("./update.cjs");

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
  let window, service, updates, profile;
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
  }
  function reveal(win) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
  function activate() {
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
  // Resolves to the chosen action, or to undefined if the session is ending.
  async function ask({ choices, ...text }, signal) {
    if (sessionEnding()) return undefined;
    prompt = new AbortController();
    const options = {
      type: "warning",
      title: "ohbaby agent",
      ...text,
      buttons: choices.map(([, label]) => label),
      defaultId: 0,
      cancelId: 0,
      noLink: true,
      signal: AbortSignal.any([prompt.signal, ...(signal ? [signal] : [])]),
    };
    // Nobody can see a prompt attached to a hidden window. On macOS a signal
    // only closes an attached one.
    if (window) reveal(window);
    const { response } = await (window
      ? dialog.showMessageBox(window, options)
      : dialog.showMessageBox(options));
    return prompt.signal.aborted ? undefined : choices[response][0];
  }
  function closeWindows() {
    window?.destroy();
    window = undefined;
    updates.panel?.destroy();
  }
  app.on("second-instance", activate);
  app.on("activate", activate);
  app.on("window-all-closed", () => {
    if (!quitting && process.platform !== "darwin") app.quit();
  });
  app.on("before-quit", (event) => {
    const { blocking } = updates?.updates ?? {};
    leaving = !blocking && (!service || sessionEnding());
    if (leaving) return;
    event.preventDefault();
    if (blocking || quitting) return;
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
  require("./language.cjs").initialize(app);
  if (process.platform === "win32") app.setAppUserModelId("ai.ohbaby.desktop");
  Menu.setApplicationMenu(process.platform === "darwin" ? macMenu() : null);
  // macOS and Linux announce a shutdown here. Whether this covers logging out
  // is up to the system, and otherwise the App quits as usual. Windows tells
  // each window instead.
  powerMonitor.on("shutdown", endSession);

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
  const controller = updates.updates;
  require("electron").autoUpdater.on(
    "before-quit-for-update",
    controller.beforeQuitForUpdate,
  );
  function onExit(error) {
    // The quit in progress finds out by itself what happened.
    if (quitting || controller.blocking || sessionEnding()) return;
    service = undefined;
    if (error) dialog.showErrorBox("ohbaby agent", error.message);
    app.quit();
  }
  // Holds back only the cleanup notice, never the window itself.
  const updateHandled = Promise.withResolvers();
  function open() {
    const win = createWindow(service, profile, updates, updateHandled.promise);
    window = win;
    win.on("close", (event) => {
      if (leaving) return;
      event.preventDefault();
      if (controller.blocking || quitting) return;
      if (process.platform === "darwin") hide(win);
      else app.quit();
    });
    win.on("session-end", endSession);
    win.once("closed", () => {
      window = undefined;
    });
    void win.loadURL(service.url).catch((error) => {
      if (!win.isDestroyed() && !quitting) {
        dialog.showErrorBox("ohbaby agent", error.message);
        app.quit();
      }
    });
  }
  if (app.isPackaged && process.platform !== "win32") {
    const path = await require("./shell-path.cjs").loginPath(process.env.PATH);
    if (path) process.env.PATH = path;
  }
  // A Windows CLI version probe can take seconds on a cold machine. Let the
  // desktop open while we verify the result of the previous update.
  const previous = previousUpdate(
    app.getPath("userData"),
    app.getVersion(),
  ).catch(() => undefined);
  try {
    // Shown without waiting for the previous update's result, which stays
    // pending across retries and is handled once the service is up.
    service = await startWithRetry(
      () => startRuntime({ app, onExit }),
      (options) => dialog.showMessageBox(options),
    );
    if (!service) return app.quit();
    profile = browserSession(new URL(service.url));
    open();
  } catch (error) {
    const last = await previous;
    const database = error.exitCode === 78;
    if (!database && !error.updateAvailable && last !== "retry") {
      const result = await dialog.showMessageBox({
        type: "error",
        message: error.message,
        buttons: [t("check"), t("quit")],
        cancelId: 1,
      });
      if (result.response !== 0) return app.quit();
    }
    updates.open();
    const reason = database
      ? t("database")
      : error.updateAvailable
        ? error.message
        : t("startup");
    await controller.recover(
      last === "retry" ? t("incomplete") + " " + reason : reason,
    );
    return;
  }
  if (app.isPackaged && process.env.OHBABY_NO_UPDATE_CHECK !== "1") {
    const check = () => {
      if (!quitting) void controller.check(false);
    };
    setTimeout(check, 10000).unref();
    setInterval(check, 4 * 60 * 60 * 1000).unref();
  }
  const last = await previous;
  let retry = false;
  if (last === "cli") {
    await dialog.showMessageBox({
      message: t("cliFailed"),
    });
  } else if (last === "retry") {
    const result = await dialog.showMessageBox({
      message: t("incomplete"),
      buttons: [t("retry"), t("later")],
      cancelId: 1,
    });
    retry = result.response === 0;
  }
  updateHandled.resolve();
  if (retry) {
    updates.open();
    await controller.check();
  }
}
void run().catch((error) => {
  dialog.showErrorBox("ohbaby agent", error.message);
  app.quit();
});
