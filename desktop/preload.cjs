const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("bnbAppUpdater", Object.freeze({
  check: () => ipcRenderer.invoke("app-update:check"),
  download: () => ipcRenderer.invoke("app-update:download"),
  install: () => ipcRenderer.invoke("app-update:install"),
  onStatus: callback => {
    if (typeof callback !== "function") return () => {};
    const listener = (_event, status) => callback(status);
    ipcRenderer.on("app-update:status", listener);
    return () => ipcRenderer.removeListener("app-update:status", listener);
  }
}));
