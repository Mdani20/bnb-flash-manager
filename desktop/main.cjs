const { app, BrowserWindow, shell } = require("electron");
const path = require("node:path");

// Use the same packaged dashboard as Android/PWA. The old GitHub Pages URL
// could point at a stale deployment and caused the Windows app to show the
// original dashboard instead of the current responsive UI.
const DASHBOARD_FILE = path.join(__dirname, "..", "public", "index.html");
const REMOTE_OVERRIDE = process.env.BNB_DASHBOARD_URL;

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
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true
    }
  });

  win.once("ready-to-show", () => win.show());

  if (REMOTE_OVERRIDE) {
    win.loadURL(REMOTE_OVERRIDE);
  } else {
    win.loadFile(DASHBOARD_FILE);
  }

  win.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith("https://")) shell.openExternal(url);
    return { action: "deny" };
  });
}

app.whenReady().then(() => {
  createWindow();
  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
