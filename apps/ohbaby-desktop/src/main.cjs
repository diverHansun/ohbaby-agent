"use strict";
const { app, dialog, Menu } = require("electron");
const { createWindow } = require("./window.cjs");
const { startRuntime } = require("./runtime.cjs");
const { browserSession } = require("./browser.cjs");

async function run() {
  // Exit before Chromium touches caches already owned by the first process.
  if (!app.requestSingleInstanceLock()) return app.exit(0);
  let window;
  let service;
  let quitting = false;
  app.on("second-instance", () => {
    if (window?.isMinimized()) window.restore();
    window?.show();
    window?.focus();
  });
  app.on("window-all-closed", () => {
    if (!quitting && process.platform !== "darwin") app.quit();
  });
  app.on("before-quit", (event) => {
    if (!service) return;
    event.preventDefault();
    if (quitting) return;
    quitting = true;
    // Keep the UI available if the daemon has a running prompt or terminal.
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
  const reportError = (error) => {
    if (quitting) return;
    dialog.showErrorBox("ohbaby", error.message);
    app.quit();
  };
  try {
    if (app.isPackaged && process.platform !== "win32") {
      const path = await require("./shell-path.cjs").loginPath(
        process.env.PATH,
      );
      if (path) process.env.PATH = path;
    }
    service = await startRuntime({ app, onExit: reportError });
    const profile = browserSession(new URL(service.url));
    const open = () => {
      if (window || quitting) return;
      window = createWindow(service, profile);
      window.on("close", (event) => {
        if (process.platform === "darwin" || !service) return;
        event.preventDefault();
        app.quit();
      });
      window.once("closed", () => {
        window = undefined;
      });
      void window.loadURL(service.url).catch(reportError);
    };
    app.on("activate", open);
    open();
  } catch (error) {
    reportError(error);
  }
}

void run();
