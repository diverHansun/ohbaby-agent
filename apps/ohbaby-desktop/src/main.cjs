"use strict";
const { app, dialog, Menu } = require("electron");
const { createWindow } = require("./window.cjs");
const { startRuntime, hasLiveDaemon } = require("./runtime.cjs");
const { browserSession } = require("./browser.cjs");
const { desktopUpdates } = require("./update-window.cjs");
const { previousUpdate } = require("./update.cjs");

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
          dialog.showErrorBox(
            "ohbaby",
            "The service is still busy. Wait for tasks to finish and close any open terminals before quitting.",
          );
          return;
        }
        service = undefined;
        window?.destroy();
        app.quit();
      })
      .catch((error) => {
        quitting = false;
        dialog.showErrorBox("ohbaby", error.message);
      });
  });
  await app.whenReady();
  if (process.platform === "win32") app.setAppUserModelId("ai.ohbaby.desktop");
  if (process.platform !== "darwin") Menu.setApplicationMenu(null);

  updates = desktopUpdates({
    updater: require("electron-updater").autoUpdater,
    isQuitting: () => quitting,
    requiresMove: () =>
      process.platform === "darwin" &&
      app.isPackaged &&
      !app.isInApplicationsFolder(),
    stop: async (confirmation) => {
      if (service) return service.stopForUpdate(confirmation);
      // Startup recovery has no service handle. Never assume the daemon that
      // refused our version has exited, nor try to stop it from this app.
      if (await hasLiveDaemon())
        return {
          status: "busy",
          message:
            "Quit other ohbaby apps or run ohbaby serve stop, then retry.",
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
    if (error) dialog.showErrorBox("ohbaby", error.message);
    app.quit();
  }
  function open() {
    const win = createWindow(service, profile, updates);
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
        dialog.showErrorBox("ohbaby", error.message);
        app.quit();
      }
    });
  }
  if (app.isPackaged && process.platform !== "win32") {
    const path = await require("./shell-path.cjs").loginPath(process.env.PATH);
    if (path) process.env.PATH = path;
  }
  const last = await previousUpdate(
    app.getPath("userData"),
    app.getVersion(),
  ).catch(() => undefined);
  try {
    service = await startRuntime({ app, onExit });
    profile = browserSession(new URL(service.url));
    open();
  } catch (error) {
    const database = error.exitCode === 78;
    if (!database && !error.updateAvailable && last !== "retry") {
      const result = await dialog.showMessageBox({
        type: "error",
        message: error.message,
        buttons: ["Check for updates", "Quit"],
        cancelId: 1,
      });
      if (result.response !== 0) return app.quit();
    }
    updates.open();
    const reason = database
      ? "A newer version of ohbaby has already updated your data. Update the app to continue."
      : error.updateAvailable
        ? error.message
        : "ohbaby couldn't start. Check for an update or try opening the app again.";
    await controller.recover(
      last === "retry" ? "The update didn't finish. " + reason : reason,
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
  if (last === "cli") {
    await dialog.showMessageBox({
      message:
        "The terminal version wasn't updated. Quit ohbaby, then run ohbaby update.",
    });
  } else if (last === "retry") {
    const result = await dialog.showMessageBox({
      message: "The update didn't finish.",
      buttons: ["Try again", "Later"],
      cancelId: 1,
    });
    if (result.response === 0) {
      updates.open();
      await controller.check();
    }
  }
}
void run().catch((error) => {
  dialog.showErrorBox("ohbaby", error.message);
  app.quit();
});
