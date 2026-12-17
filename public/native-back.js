import { App } from "@capacitor/app";
import { Capacitor } from "@capacitor/core";

const EXIT_CONFIRM_WINDOW_MS = 3000;
let lastHomeBackAt = 0;
let toastTimer = null;

function showExitToast() {
  let toast = document.getElementById("bnb-exit-toast");
  if (!toast) {
    toast = document.createElement("div");
    toast.id = "bnb-exit-toast";
    toast.setAttribute("role", "status");
    toast.setAttribute("aria-live", "polite");
    Object.assign(toast.style, {
      position: "fixed",
      zIndex: "2147483647",
      left: "50%",
      bottom: "calc(24px + env(safe-area-inset-bottom, 0px))",
      transform: "translateX(-50%)",
      maxWidth: "calc(100vw - 32px)",
      padding: "13px 20px",
      borderRadius: "14px",
      background: "#18263b",
      color: "#ffffff",
      border: "1px solid #3b526f",
      boxShadow: "0 8px 30px rgba(0,0,0,.4)",
      font: "14px Tahoma,Arial,sans-serif",
      textAlign: "center",
      direction: "rtl",
      opacity: "0",
      transition: "opacity .18s ease"
    });
    document.body.appendChild(toast);
  }
  toast.textContent = "برای خروج، یک بار دیگر دکمهٔ بازگشت را بزنید";
  toast.style.opacity = "1";
  if (toastTimer) clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    toast.style.opacity = "0";
    lastHomeBackAt = 0;
  }, EXIT_CONFIRM_WINDOW_MS);
}

function isDashboardHome() {
  const path = window.location.pathname.replace(/\/+$/, "");
  const isMainDocument = !/(?:^|\/)(?:admin|scanner)\.html$/i.test(path)
    && (!/\.html$/i.test(path) || path.endsWith("/index.html"));
  return isMainDocument && !window.location.hash;
}

async function handleAndroidBack() {
  if (!isDashboardHome()) {
    lastHomeBackAt = 0;
    if (toastTimer) clearTimeout(toastTimer);
    if (window.history.length > 1) window.history.back();
    else window.location.assign("./index.html");
    return;
  }

  const now = Date.now();
  if (lastHomeBackAt && now - lastHomeBackAt <= EXIT_CONFIRM_WINDOW_MS) {
    lastHomeBackAt = 0;
    if (toastTimer) clearTimeout(toastTimer);
    await App.exitApp();
    return;
  }

  lastHomeBackAt = now;
  showExitToast();
}

if (Capacitor.isNativePlatform()) {
  App.addListener("backButton", () => {
    void handleAndroidBack();
  }).catch(error => console.error("Android Back listener registration failed", error));
}
