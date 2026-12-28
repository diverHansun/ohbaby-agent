"use strict";
const { app, BrowserWindow, shell } = require("electron");
const { join } = require("node:path");
const { pathToFileURL } = require("node:url");
const language = require("./language.cjs");
const { logDirectory } = require("./startup.cjs");
const { createUpdates } = require("./update.cjs");
const { detectCli } = require("./cli-sync.cjs");

function desktopUpdates({
  updater,
  stop,
  inspect,
  afterStop,
  isQuitting,
  requiresMove,
  prepareCli,
  detect = detectCli,
  currentVersion = app.getVersion(),
}) {
  const localPage = pathToFileURL(join(__dirname, "update-window.html")).href;
  let panel, main;
  function present(win, state) {
    const message = state.notice
      ? [language.t(state.notice), state.hint && language.t(state.hint)]
          .filter(Boolean)
          .join(" ")
      : state.message;
    if (win === panel)
      return { ...state, logs: logDirectory(), ...language.forPanel() };
    return { ...state, message };
  }
  function broadcast(state) {
    for (const win of [main, panel]) {
      if (win && !win.isDestroyed())
        win.webContents.send("update:state", present(win, state));
    }
  }
  const updates = createUpdates({
    updater,
    stop,
    inspect,
    afterStop,
    prepareCli,
    detect,
    currentVersion,
    requiresMove,
    dir: app.getPath("userData"),
    canInstall: () => !!panel && !isQuitting(),
    changed: broadcast,
  });

  // The About page only compares versions. Where the CLI is stays in here.
  async function cliInfo() {
    const cli = await detect();
    return cli?.version ? { version: cli.version, kind: cli.kind } : null;
  }

  function attach(win, valid, operations) {
    const wc = win.webContents;
    wc.ipc.handle("update:request", (event, op) => {
      if (event.senderFrame !== wc.mainFrame || !valid(wc.getURL()))
        throw new Error("Unexpected update request.");
      if (op === "state") return present(win, updates.getState());
      if (typeof op !== "string" || !Object.hasOwn(operations, op))
        throw new Error("Unexpected update action.");
      return operations[op]();
    });
  }

  function open() {
    if (panel) {
      if (panel.isMinimized()) panel.restore();
      panel.show();
      panel.focus();
      return;
    }
    const win = new BrowserWindow({
      title: "ohbaby agent",
      width: 440,
      height: 426,
      useContentSize: true,
      show: false,
      resizable: false,
      autoHideMenuBar: true,
      minimizable: false,
      fullscreenable: false,
      maximizable: false,
      webPreferences: {
        preload: join(__dirname, "update-preload.cjs"),
        partition: "ohbaby-update",
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webviewTag: false,
        navigateOnDragDrop: false,
      },
    });
    panel = win;
    const wc = win.webContents;
    wc.setWindowOpenHandler(() => ({ action: "deny" }));
    wc.on("will-navigate", (e) => e.preventDefault());
    wc.on("will-redirect", (e) => e.preventDefault());
    wc.session.setPermissionRequestHandler((_wc, _permission, reply) =>
      reply(false),
    );
    attach(win, (url) => url === localPage, {
      install: () => updates.install(),
      confirm: () => updates.install(true),
      appOnly: () => updates.appOnly(),
      retryCli: () => updates.retryCli(),
      check: () => updates.check(),
      cancel: () => win.close(),
      quit: () => {
        const { recovery, detached } = updates.getState();
        if (recovery || detached) app.quit();
      },
      reopen: () => {
        if (!updates.getState().reopen) return;
        app.relaunch();
        app.exit(0);
      },
      releaseNotes: async () => {
        const { version } = updates.getState();
        if (version)
          await shell.openExternal(
            "https://github.com/diverHansun/ohbaby-agent/releases/tag/v" +
              version,
          );
      },
    });
    win.on("close", (e) => {
      if (updates.blocking) e.preventDefault();
    });
    win.once("closed", () => {
      panel = undefined;
      updates.cancel();
      // Without a main window there is nothing left to go back to.
      const { recovery, reopen, detached, status } = updates.getState();
      if ((recovery || reopen || detached) && status !== "installing")
        app.quit();
    });
    win.once("ready-to-show", () => win.show());
    void win.loadURL(localPage).catch(() => {
      if (!win.isDestroyed()) win.destroy();
    });
  }

  return {
    updates,
    open,
    refreshLanguage: () => broadcast(updates.getState()),
    get panel() {
      return panel;
    },
    attachMain(win, origin) {
      main = win;
      attach(
        win,
        (url) => {
          const page = URL.parse(url);
          return page?.origin === origin && page.pathname === "/";
        },
        {
          open,
          check: () => updates.check(),
          cli: cliInfo,
        },
      );
    },
  };
}
module.exports = { desktopUpdates };
