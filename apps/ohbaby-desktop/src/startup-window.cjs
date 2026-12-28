"use strict";
const { BrowserWindow } = require("electron");
const { t, forPanel } = require("./language.cjs");

// The Lychee mark and colours are those of update-window.html.
const page = () => `<!doctype html>
<html lang="${forPanel().locale}">
  <head>
    <meta charset="utf-8" />
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'none'; style-src 'unsafe-inline'"
    />
    <title>ohbaby agent</title>
    <style>
      body {
        align-items: center;
        background: #ffffff;
        color: #52525b;
        cursor: default;
        display: flex;
        flex-direction: column;
        font: 13.5px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto,
          "PingFang SC", "Microsoft YaHei", sans-serif;
        gap: 16px;
        height: 100vh;
        justify-content: center;
        margin: 0;
        user-select: none;
      }
      p {
        margin: 0;
      }
    </style>
  </head>
  <body>
    <svg width="72" height="72" viewBox="0 0 48 48" fill="none" stroke="#c0444f" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
      <path d="M24 12c0-3 1-5 2.5-6.5" stroke-width="2" />
      <path d="M26 7c4-4 10-3.5 12-1-4 3.5-9 3.5-12 1Z" fill="#639922" stroke="#3b6d11" stroke-width="1.4" />
      <path d="M39 27A4.2 4.2 0 0 1 36.99 34.5A4.2 4.2 0 0 1 31.5 39.99A4.2 4.2 0 0 1 24 42A4.2 4.2 0 0 1 16.5 39.99A4.2 4.2 0 0 1 11.01 34.5A4.2 4.2 0 0 1 9 27A4.2 4.2 0 0 1 11.01 19.5A4.2 4.2 0 0 1 16.5 14.01A4.2 4.2 0 0 1 24 12A4.2 4.2 0 0 1 31.5 14.01A4.2 4.2 0 0 1 36.99 19.5A4.2 4.2 0 0 1 39 27Z" stroke-width="2.2" />
      <path d="M19 24l1.5 1.5M27 22l1.5 1.5M23 30l1.5 1.5M30 30l1.5 1.5M17 32l1.5 1.5" stroke-width="1.6" />
    </svg>
    <p role="status">${t("launching")}</p>
  </body>
</html>`;

// Stands in for the main window while the service starts. The page is static
// and has a session of its own: no script, preload, IPC, files or network.
// main.cjs decides when it is shown and what closing it means.
function createStartupWindow() {
  const win = new BrowserWindow({
    title: "ohbaby agent",
    width: 320,
    height: 200,
    useContentSize: true,
    show: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    autoHideMenuBar: true,
    backgroundColor: "#ffffff",
    webPreferences: {
      partition: "ohbaby-startup",
      javascript: false,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: false,
      navigateOnDragDrop: false,
    },
  });
  const wc = win.webContents;
  wc.setWindowOpenHandler(() => ({ action: "deny" }));
  wc.on("will-navigate", (event) => event.preventDefault());
  function discard() {
    if (!win.isDestroyed()) win.destroy();
  }
  wc.once("render-process-gone", discard);
  void win
    .loadURL("data:text/html;charset=utf-8," + encodeURIComponent(page()))
    // The launch goes on without it.
    .catch(discard);
  return win;
}

module.exports = { createStartupWindow };
