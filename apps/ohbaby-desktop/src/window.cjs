"use strict";
const { app, BrowserWindow, shell } = require("electron");
const { join } = require("node:path");
const language = require("./language.cjs");
const { createBrowserHost } = require("./browser.cjs");
const { allowedUrl } = require("./browser-policy.cjs");

// The window stays hidden until the caller shows it.
function createWindow(runtime, profile, updates, updateHandled) {
  const root = new URL(runtime.url);
  const win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 780,
    minHeight: 520,
    title: "ohbaby agent",
    // macOS: the page draws the top row and the window buttons sit in it.
    // The overlay gives the page their size as CSS env(titlebar-area-*).
    ...(process.platform === "darwin" && {
      titleBarStyle: "hidden",
      titleBarOverlay: { height: 44 },
      trafficLightPosition: { x: 16, y: 15 },
    }),
    icon: app.isPackaged
      ? join(process.resourcesPath, "lychee-logo.png")
      : join(__dirname, "../../../assets/images/lychee-logo.png"),
    backgroundColor: "#fafafa",
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: join(__dirname, "preload.cjs"),
      additionalArguments: [
        "--ohbaby-origin=" + root.origin,
        ...(updates ? ["--ohbaby-updates"] : []),
      ],
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webviewTag: false,
      navigateOnDragDrop: false,
    },
  });
  updates?.attachMain(win, root.origin);
  const wc = win.webContents;
  // Only the trusted shell can bootstrap a desktop daemon. The browser
  // views use a different session and never receive this per-launch key.
  const requests = wc.session.webRequest;
  requests.onBeforeSendHeaders(
    { urls: ["http://*/*", "ws://*/*"] },
    (details, reply) => {
      const { requestHeaders, webContentsId, url } = details;
      const target = new URL(url);
      if (
        webContentsId === wc.id &&
        (target.origin === root.origin ||
          (target.protocol === "ws:" && target.host === root.host))
      ) {
        requestHeaders["x-ohbaby-desktop-key"] = runtime.desktopKey;
      }
      reply({ requestHeaders });
    },
  );
  win.once("closed", () => {
    requests.onBeforeRequest(null);
    requests.onBeforeSendHeaders(null);
  });
  const host = createBrowserHost(win, profile, root);
  const isHome = (url) => {
    const target = URL.parse(url);
    return target?.origin === root.origin && target.pathname === "/";
  };
  const openExternal = (value) => {
    const url = allowedUrl(value, root);
    if (url)
      void shell
        .openExternal(url)
        .catch(() => console.warn("Unable to open external link."));
  };
  wc.setWindowOpenHandler(({ url }) => {
    openExternal(url);
    return { action: "deny" };
  });
  wc.on("will-navigate", (event) => {
    if (isHome(event.url)) return;
    event.preventDefault();
    openExternal(event.url);
  });
  wc.on("will-redirect", (event) => {
    if (event.isMainFrame && !isHome(event.url)) event.preventDefault();
  });
  requests.onBeforeRequest(
    { urls: ["<all_urls>"], types: ["mainFrame"] },
    ({ url }, reply) => {
      if (!isHome(url)) return reply({ cancel: true });
      runtime.assertTrusted().then(
        () => reply({}),
        () => reply({ cancel: true }),
      );
    },
  );
  wc.ipc.on("language:read", (event) => {
    event.returnValue =
      event.senderFrame === wc.mainFrame && isHome(event.senderFrame.url)
        ? language.current()
        : null;
  });
  wc.ipc.on("language:save", (event, value) => {
    if (event.senderFrame !== wc.mainFrame || !isHome(wc.getURL())) return;
    language.save(value);
    updates?.refreshLanguage();
  });
  // The page asks as soon as it mounts, while the window is still hidden, and
  // the notice fades after a few seconds. Answer once the user can see it.
  const shown = new Promise((resolve) => {
    win.once("show", resolve);
    win.once("closed", resolve);
  });
  wc.ipc.handle("cleanup-notice:take", async (event) => {
    await shown;
    await updateHandled;
    // A window or page that went away while waiting leaves the notice for the
    // next one. Clearing the flag keeps reloads and new windows from repeating it.
    if (
      win.isDestroyed() ||
      event.senderFrame !== wc.mainFrame ||
      !isHome(wc.getURL())
    )
      return false;
    const pending = runtime.cleanupUnconfirmed === true;
    runtime.cleanupUnconfirmed = false;
    return pending;
  });
  wc.ipc.on("browser:request", (event, ...args) => {
    if (event.senderFrame !== wc.mainFrame || !isHome(wc.getURL())) return;
    host.handle(...args);
  });
  wc.ipc.handle("browser:capture", (event, id) => {
    if (event.senderFrame !== wc.mainFrame || !isHome(wc.getURL())) return null;
    return host.capture(id);
  });
  wc.on("did-start-navigation", (event) => {
    if (event.isMainFrame && !event.isSameDocument) host.dispose();
  });
  wc.on("render-process-gone", () => host.dispose());
  win.on("closed", () => host.dispose());
  return win;
}

module.exports = { createWindow };
