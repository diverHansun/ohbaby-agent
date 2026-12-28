"use strict";
const { t } = require("./language.cjs");
const { app, dialog, Menu } = require("electron");
const { createWindow } = require("./window.cjs");
const { startRuntime, hasLiveDaemon } = require("./runtime.cjs");
const { startWithRetry } = require("./startup.cjs");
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
  let quitting = false;
  function activate() {
    if (quitting) return;
    const active = updates?.panel ?? window;
    if (active) {
      if (active.isMinimized()) active.restore();
      active.show();
      active.focus();
    } else if (service) open();
    else if (updates?.updates.getState().reopen) updates.open();
  }
  app.on("second-instance", activate);
  app.on("activate", activate);
  app.on("window-all-closed", () => {
    if (!quitting && process.platform !== "darwin") app.quit();
  });
  app.on("before-quit", (event) => {
    if (updates?.updates.blocking) {
      event.preventDefault();
      return;
    }
    if (!service) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    service
      .stop()
      .then((stopped) => {
        if (!stopped) {
          quitting = false;
          dialog.showErrorBox("ohbaby agent", t("busy"));
          return;
        }
        service = undefined;
        window?.destroy();
        app.quit();
      })
      .catch((error) => {
        quitting = false;
        dialog.showErrorBox("ohbaby agent", error.message);
      });
  });
  await app.whenReady();
  require("./language.cjs").initialize(app);
  if (process.platform === "win32") app.setAppUserModelId("ai.ohbaby.desktop");
  Menu.setApplicationMenu(process.platform === "darwin" ? macMenu() : null);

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
      // Startup recovery has no service handle. Never assume the daemon that
      // refused our version has exited, nor try to stop it from this app.
      if (await hasLiveDaemon())
        return {
          status: "busy",
          notice: "other",
        };
      return { status: "stopped" };
    },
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
    if (quitting) return;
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
      if (controller.blocking) {
        event.preventDefault();
        return;
      }
      if (process.platform === "darwin" || !service) return;
      event.preventDefault();
      app.quit();
    });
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
