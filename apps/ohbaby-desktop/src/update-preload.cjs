"use strict";
const { contextBridge, ipcRenderer } = require("electron");
if (process.isMainFrame && location.protocol === "file:") {
  contextBridge.exposeInMainWorld("ohbabyUpdate", {
    getState: () => ipcRenderer.invoke("update:request", "state"),
    subscribe(listener) {
      const receive = (_event, state) => listener(state);
      ipcRenderer.on("update:state", receive);
      return () => {
        ipcRenderer.removeListener("update:state", receive);
      };
    },
    perform: (action) => ipcRenderer.invoke("update:request", action),
  });
}
