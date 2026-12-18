import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

const root = dirname(fileURLToPath(import.meta.url));
const html = readFileSync(resolve(root, "index.html"), "utf8");

test("central dashboard exposes all requested operational sections", () => {
  for (const id of [
    "overview", "opportunities", "profit", "indexer", "rpc",
    "dex", "alerts", "membership", "security"
  ]) assert.match(html, new RegExp('id="' + id + '"'));
});

test("dashboard links to existing scanner and membership admin pages", () => {
  assert.ok(existsSync(resolve(root, "scanner.html")));
  assert.ok(existsSync(resolve(root, "admin.html")));
  assert.match(html, /href="scanner\.html"/);
  assert.match(html, /href="admin\.html"/);
});

test("live status reads only existing health, database and markets endpoints", () => {
  assert.match(html, /getJson\("\/health"\)/);
  assert.match(html, /getJson\("\/db-status"\)/);
  assert.match(html, /getJson\("\/markets\?limit=100&page=0"\)/);
});

test("profit calculator requires explicit inputs for every modeled cost", () => {
  for (const id of ["seized", "repay", "flash", "gas", "dexfee", "slippage"]) {
    assert.match(html, new RegExp('id="' + id + '"'));
  }
  assert.match(html, /val\("seized"\)-val\("repay"\)-val\("flash"\)-val\("gas"\)-val\("dexfee"\)-val\("slippage"\)/);
});

test("dashboard does not expose wallet signing or transaction submission controls", () => {
  assert.doesNotMatch(html, /eth_sendRawTransaction|window\.ethereum|privateKey|signTransaction/i);
  assert.match(html, /اجرای خودکار/);
  assert.match(html, /غیرفعال/);
});

test("dashboard is responsive and marks disconnected telemetry rather than inventing metrics", () => {
  assert.match(html, /@media\(max-width:760px\)/);
  assert.match(html, /اتصال گزارش workflow و artifact/);
  assert.match(html, /هیچ quote زنده‌ای/);
});


test("dashboard navigation keeps an in-app history stack for system Back", () => {
  assert.match(html, /history\.pushState\(\{dashboardPage:page\}/);
  assert.match(html, /window\.addEventListener\("popstate",\(\)=>showDashboardPage\(location\.hash\.slice\(1\)\|\|"overview",false\)\)/);
  assert.doesNotMatch(html, /history\.replaceState\(null,"", "#"/);
});


test("Android builds include the Capacitor App plugin for system Back handling", () => {
  const packageJson = JSON.parse(readFileSync(resolve(root, "..", "package.json"), "utf8"));
  assert.ok(packageJson.devDependencies["@capacitor/app"]);
});


test("Android back button returns from internal pages and requires a second press to exit", () => {
  const handler = readFileSync(resolve(root, "native-back.js"), "utf8");
  assert.match(handler, /App\.addListener\("backButton"/);
  assert.match(handler, /window\.history\.back\(\)/);
  assert.match(handler, /window\.location\.assign\("\.\/index\.html"\)/);
  assert.match(handler, /EXIT_CONFIRM_WINDOW_MS = 3000/);
  assert.match(handler, /برای خروج، یک بار دیگر دکمهٔ بازگشت را بزنید/);
  assert.match(handler, /await App\.exitApp\(\)/);
});

test("Android back handler is bundled before Capacitor creates the APK", () => {
  const handler = readFileSync(resolve(root, "native-back.js"), "utf8");
  const workflow = readFileSync(resolve(root, "..", ".github", "workflows", "native-app-builds.yml"), "utf8");
  assert.match(workflow, /npm run build:native-back/);
  assert.match(html, /import\("\.\/native-back\.bundle\.js"\)/);
  assert.doesNotMatch(html, /window\.Capacitor\?\.isNativePlatform/);
  assert.match(handler, /Capacitor\.isNativePlatform\(\)/);
});

test("Binance price feed tries the primary and alternate official API hosts", () => {
  assert.match(html, /https:\/\/api\.binance\.com\/api\/v3\/ticker\/24hr/);
  assert.match(html, /https:\/\/data-api\.binance\.vision\/api\/v3\/ticker\/24hr/);
  assert.match(html, /https:\/\/api\.coingecko\.com\/api\/v3\/coins\/markets/);
  assert.match(html, /for\(const endpoint of MARKET_PRICE_APIS\)/);
});

test("dashboard has persistent controls to enlarge and reduce small text", () => {
  assert.match(html, /id="fontDecrease"/);
  assert.match(html, /id="fontIncrease"/);
  assert.match(html, /id="fontReset"/);
  assert.match(html, /FONT_SCALE_STEPS=\[0\.85,0\.95,1,1\.1,1\.2,1\.3,1\.4\]/);
  assert.match(html, /localStorage\.setItem\(FONT_SCALE_KEY/);
  assert.match(html, /setupFontScale\(\)/);
});

test("Iranian market conversion uses Wallex public USDTTMN order book and fresh trade timestamps", () => {
  assert.match(html, /https:\/\/api\.wallex\.ir\/v1\/depth\?symbol=USDTTMN/);
  assert.match(html, /https:\/\/api\.wallex\.ir\/v1\/trades\?symbol=USDTTMN/);
  assert.match(html, /book\.result\?\.bid/);
  assert.match(html, /book\.result\?\.ask/);
  assert.match(html, /trade\.timestamp/);
  assert.match(html, /bidToman,askToman,lastUpdate:updated/);
  assert.match(html, /Date\.now\(\)-updated>180000/);
  assert.doesNotMatch(html, /bidRial\/10|askRial\/10/);
  assert.match(html, /id="iranUsdtBid"/);
  assert.match(html, /id="iranUsdtAsk"/);
  assert.match(html, /خرید تقریبی \(تومان\)/);
  assert.match(html, /فروش تقریبی \(تومان\)/);
  assert.match(html, /id="netProfitToman"/);
  assert.match(html, /localNet=iranUsdtOrderBook\?net\*iranUsdtOrderBook\.bidToman:null/);
});

test("dashboard supports persistent light and dark themes with sun and moon controls", () => {
  assert.match(html, /id="themeToggle"/);
  assert.match(html, /id="themeIcon"/);
  assert.match(html, /selected==="dark"\?"☀":"☾"/);
  assert.match(html, /class="btn theme-icon-button" id="themeToggle"/);
  assert.doesNotMatch(html, /id="themeLabel"/);
  assert.match(html, /High-contrast light theme/);
  assert.match(html, /body\[data-theme="light"\] \.top\{/);
  assert.match(html, /body\[data-theme="light"\]/);
  assert.match(html, /const THEME_KEY="bnbfm_dashboard_theme_v1"/);
  assert.match(html, /localStorage\.setItem\(THEME_KEY/);
  assert.match(html, /setupTheme\(\)/);
});

test("market watchlist supports at least ten saved assets and renders multiple favorites", () => {
  assert.match(html, /const MAX_FAVORITES=20/);
  assert.match(html, /new Set\(value\.filter/);
  assert.match(html, /favorites\.length>=MAX_FAVORITES/);
  assert.match(html, /favorites\.map\(x=>bySymbol\.get\(x\)\)/);
  assert.match(html, /data-favorite=/);
  assert.match(html, /data-unfavorite=/);
  assert.match(html, /تا ۲۰ ارز قابل انتخاب/);
});

test("all dashboard surfaces use the shared responsive design system", () => {
  for (const page of ["index.html", "admin.html", "scanner.html"]) {
    const source = readFileSync(resolve(root, page), "utf8");
    assert.match(source, /href="\.\/ui\.css"/, page + " must load shared UI styles");
  }
  const styles = readFileSync(resolve(root, "ui.css"), "utf8");
  assert.match(styles, /@media\(max-width:760px\)/);
  assert.match(styles, /:focus-visible/);
  assert.match(styles, /prefers-reduced-motion/);
});

test("PWA refreshes its shell cache, uses network-first assets, and includes shared styles", () => {
  const worker = readFileSync(resolve(root, "sw.js"), "utf8");
  assert.ok(worker.includes("bnb-dashboard-live-v3"));
  assert.ok(worker.includes('"./ui.css"'));
  assert.ok(worker.includes("fetch(request).then(response"));
  assert.ok(worker.includes("self.clients.claim()"));
  assert.ok(worker.includes("self.skipWaiting()"));
});

test("dashboard navigation updates the active module state", () => {
  assert.match(html, /link\.classList\.toggle\("active",active\)/);
  assert.match(html, /setAttribute\("aria-current","page"\)/);
});



test("admin avatar is an add-first image control with change and remove actions after upload", () => {
  assert.ok(html.includes('<header class="top" id="overview">\n <div class="admin-profile"'));
  assert.match(html, /id="adminAvatarFallback">＋/);
  assert.match(html, /id="adminAvatarMenu" hidden/);
  assert.match(html, /id="chooseAdminAvatar"/);
  assert.match(html, /id="removeAdminAvatar"/);
  assert.match(html, /if\(!hasImage\)\{openAdminAvatarPicker\(\);return;\}/);
  assert.match(html, /menu\.hidden=!menu\.hidden/);
  assert.ok(html.includes('<span class="admin-profile-label">مدیر سیستم</span>'));
  assert.match(html, /\.admin-profile\{position:relative;min-width:0;width:76px/);
});

test("homepage keeps live prices, charts and module cards visible while hiding module detail pages", () => {
  assert.match(html, /id="market-prices"/);
  assert.match(html, /id="charts"/);
  assert.match(html, /id="modules"/);
  assert.ok(html.includes('section.hidden=!["market-prices","modules"].includes(section.id)'));
});

test("dashboard page navigation has a real back control and isolates the selected module", () => {
  assert.match(html, /id="viewBack"/);
  assert.match(html, /id="currentPageLabel"/);
  assert.match(html, /section.hidden=true/);
  assert.match(html, /panel.hidden=panel!==target/);
  assert.match(html, /href="#market-prices"/);
  assert.match(html, /href="#charts"/);
});

test("opportunity radar is wired to a read-only backend bridge and labels candidates conservatively", () => {
  assert.match(html, /API_BASE\+"\/opportunity-radar"/);
  assert.match(html, /opportunityCandidateCount/);
  assert.match(html, /Shortfall به‌تنهایی فرصت سودآور نیست/);
  assert.match(html, /موتور تاریخی هنوز به Worker اصلی متصل نشده است/);
  const worker = readFileSync(resolve(root, "..", "cloudflare-worker.js"), "utf8");
  assert.match(worker, /url\.pathname === "\/opportunity-radar"/);
  assert.match(worker, /VENUS_INDEXER_URL/);
  assert.match(worker, /status: "not_configured"/);
  assert.match(worker, /status: "connected"/);
  assert.match(worker, /profitable opportunities/);
});


test("Android and Windows apps load the bundled dashboard", () => {
  const capacitor = JSON.parse(readFileSync(resolve(root, "..", "capacitor.config.json"), "utf8"));
  assert.equal(capacitor.appName, "BNB Flash Manager");
  assert.equal(capacitor.webDir, "public");
  const desktop = readFileSync(resolve(root, "..", "desktop", "main.cjs"), "utf8");
  assert.match(desktop, /DASHBOARD_FILE = path\.join\(__dirname, "\.\.", "public", "index\.html"\)/);
  assert.match(desktop, /win\.loadFile\(DASHBOARD_FILE\)/);
});

test("in-app updater checks the hosted service worker on native and desktop web origins", () => {
  assert.match(html, /async function checkAppUpdate\(\)/);
  assert.doesNotMatch(html, /نسخهٔ نصب‌شدهٔ اندروید هنوز کانال/);
  assert.match(html, /registration\.update\(\)/);
  assert.match(html, /controllerchange/);
});
