const { app, BrowserWindow, shell } = require("electron");
const APP_URL = process.env.BNB_DASHBOARD_URL || "https://mdani20.github.io/bnb-flash-manager/";
function createWindow(){
 const win = new BrowserWindow({width:1440,height:920,minWidth:960,minHeight:640,autoHideMenuBar:true,backgroundColor:"#08111f",webPreferences:{contextIsolation:true,nodeIntegration:false,sandbox:true}});
 win.loadURL(APP_URL);
 win.webContents.setWindowOpenHandler(({url})=>{ if(url.startsWith("https://")) shell.openExternal(url); return {action:"deny"}; });
}
app.whenReady().then(()=>{createWindow();app.on("activate",()=>{if(BrowserWindow.getAllWindows().length===0)createWindow();});});
app.on("window-all-closed",()=>{if(process.platform!=="darwin")app.quit();});
