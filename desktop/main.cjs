const { app, BrowserWindow, shell, ipcMain } = require("electron");
const path = require("node:path");
const { autoUpdater } = require("electron-updater");

const DASHBOARD_FILE = path.join(__dirname, "..", "public", "index.html");
const PRELOAD_FILE = path.join(__dirname, "preload.cjs");
let mainWindow = null;

function sendUpdateStatus(status) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send("app-update:status", status);
  }
}

function configureUpdater() {
  autoUpdater.autoDownload = false;
  autoUpdater.autoInstallOnAppQuit = true;
  autoUpdater.allowDowngrade = false;

  autoUpdater.on("checking-for-update", () => sendUpdateStatus({ state: "checking" }));
  autoUpdater.on("update-available", info => sendUpdateStatus({ state: "available", version: info.version }));
  autoUpdater.on("update-not-available", info => sendUpdateStatus({ state: "not-available", version: info.version }));
  autoUpdater.on("download-progress", progress => sendUpdateStatus({
    state: "downloading",
    percent: Math.max(0, Math.min(100, Math.round(progress.percent || 0)))
  }));
  autoUpdater.on("update-downloaded", info => sendUpdateStatus({ state: "downloaded", version: info.version }));
  autoUpdater.on("error", error => sendUpdateStatus({
    state: "error",
    message: String(error && error.message || "Update failed").slice(0, 300)
  }));

  ipcMain.handle("app-update:check", async () => {
    if (!app.isPackaged) return { state: "unavailable", reason: "not-packaged" };
    try {
      const result = await autoUpdater.checkForUpdates();
      if (!result || !result.updateInfo) return { state: "not-available" };
      const currentVersion = app.getVersion();
      const latestVersion = result.updateInfo.version;
      return {
        state: latestVersion !== currentVersion ? "available" : "not-available",
        currentVersion,
        version: latestVersion
      };
    } catch (error) {
      return { state: "error", message: String(error && error.message || "Update check failed").slice(0, 300) };
    }
  });

  ipcMain.handle("app-update:download", async () => {
    if (!app.isPackaged) return { state: "unavailable", reason: "not-packaged" };
    try {
      await autoUpdater.downloadUpdate();
      return { state: "download-started" };
    } catch (error) {
      return { state: "error", message: String(error && error.message || "Update download failed").slice(0, 300) };
    }
  });

  ipcMain.handle("app-update:install", () => {
    if (!app.isPackaged) return { state: "unavailable", reason: "not-packaged" };
    autoUpdater.quitAndInstall(false, true);
    return { state: "installing" };
  });
}

function createWindow() {
  const win = new BrowserWindow({
    width: 1440,
    height: 920,
    minWidth: 960,
    minHeight: 640,
    show: false,
    autoHideMenuBar: true,
    backgroundColor: "#08111f",
    title: "BNB Flash Manager",
    webPreferences: {
      preload: PRELOAD_FILE,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });
  mainWindow = win;
  win.on("closed", () => { if (mainWindow === win) mainWindow = null; });

  win.once("ready-to-show", () => win.show());
  // Always load the dashboard bundled with this installer. Loading GitHub Pages
  // first can silently show an older dashboard and hide features shipped in the app.
  win.loadFile(DASHBOARD_FILE);

  if (process.platform === "win32") {
    win.webContents.on("did-finish-load", () => {
      win.webContents.executeJavaScript(
        "document.documentElement.classList.add('electron-windows')"
      ).catch(() => {});
    });
  }

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) shell.openExternal(url);
    return { action: "deny" };
  });
}

app.whenReady().then(() => {
  configureUpdater();
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
