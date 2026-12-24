const { app, BrowserWindow, shell } = require("electron");
const path = require("node:path");

const DASHBOARD_FILE = path.join(__dirname, "..", "public", "index.html");
const DASHBOARD_URL = process.env.BNB_DASHBOARD_URL || "";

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

  let usedLocalFallback = false;
  win.once("ready-to-show", () => win.show());
  win.webContents.on("did-fail-load", (_event, errorCode, _description, _validatedURL, isMainFrame) => {
    if (isMainFrame && !usedLocalFallback && errorCode !== -3) {
      usedLocalFallback = true;
      win.loadFile(DASHBOARD_FILE);
    }
  });
  if (DASHBOARD_URL) win.loadURL(DASHBOARD_URL);
  else win.loadFile(DASHBOARD_FILE);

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
