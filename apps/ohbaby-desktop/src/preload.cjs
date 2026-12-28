"use strict";
const { contextBridge, ipcRenderer } = require("electron");

// This preload is installed only on the application window. Never expose
// ipcRenderer, WebContents or an arbitrary command channel to page scripts.
const prefix = "--ohbaby-origin=";
const origin = process.argv
  .find((arg) => arg.startsWith(prefix))
  ?.slice(prefix.length);
if (
  process.isMainFrame &&
  location.origin === origin &&
  location.pathname === "/"
) {
  const send = (op, ...args) =>
    ipcRenderer.send("browser:request", op, ...args);
  contextBridge.exposeInMainWorld("ohbabyDesktop", {
    language: {
      ...ipcRenderer.sendSync("language:read"),
      save: (value) => ipcRenderer.send("language:save", value),
    },
    takeCleanupNotice: () => ipcRenderer.invoke("cleanup-notice:take"),
    update: process.argv.includes("--ohbaby-updates")
      ? {
          getState: () => ipcRenderer.invoke("update:request", "state"),
          getCliVersion: () => ipcRenderer.invoke("update:request", "cli"),
          check: () => ipcRenderer.invoke("update:request", "check"),
          open: () => ipcRenderer.invoke("update:request", "open"),
          subscribe(listener) {
            const receive = (_event, state) => listener(state);
            ipcRenderer.on("update:state", receive);
            return () => {
              ipcRenderer.removeListener("update:state", receive);
            };
          },
        }
      : undefined,
    browser: {
      syncTabs: (ids) => send("syncTabs", ids),
      show: (id, rect) => send("show", id, rect),
      hide: (id) => send("hide", id),
      capture: (id) => ipcRenderer.invoke("browser:capture", id),
      navigate: (id, value) => send("navigate", id, value),
      action: (id, action) => send("action", id, action),
      onState(listener) {
        const receive = (_event, state) => listener(state);
        ipcRenderer.on("browser:state", receive);
        return () => {
          ipcRenderer.removeListener("browser:state", receive);
        };
      },
    },
  });
}
