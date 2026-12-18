import { chromium } from "playwright";

const url = "http://127.0.0.1:4173/index.html";
const api = "https://apiv2.nobitex.ir/v3/orderbook/USDTIRT";
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  const pageErrors = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  const result = await page.evaluate(async endpoint => {
    const response = await fetch(endpoint, {
      cache: "no-store",
      headers: { accept: "application/json" }
    });
    const contentType = response.headers.get("content-type") || "";
    const body = await response.json();
    const validLevels = value => Array.isArray(value) &&
      value.length > 0 &&
      value.every(level => Array.isArray(level) &&
        Number.isFinite(Number(level[0])) && Number(level[0]) > 0);
    const updated = Number(body.lastUpdate);
    const ageMs = Date.now() - updated;
    return {
      httpStatus: response.status,
      contentType,
      apiStatus: body.status,
      bidsValid: validLevels(body.bids),
      asksValid: validLevels(body.asks),
      timestampValid: Number.isFinite(updated),
      ageMs,
      fresh: Number.isFinite(updated) && ageMs >= -30000 && ageMs <= 180000,
      crossed: validLevels(body.bids) && validLevels(body.asks) &&
        Math.max(...body.bids.map(x => Number(x[0]))) <=
        Math.min(...body.asks.map(x => Number(x[0])))
    };
  }, api);
  console.log("Nobitex browser smoke result:", JSON.stringify(result));
  if (result.httpStatus !== 200 || !result.contentType.includes("json") ||
      result.apiStatus !== "ok" || !result.bidsValid || !result.asksValid ||
      !result.timestampValid || !result.fresh || !result.crossed) {
    throw new Error("Nobitex live browser response failed validation");
  }
  if (pageErrors.length) {
    console.error("Dashboard page errors:", pageErrors);
    throw new Error("Dashboard emitted browser page errors");
  }
} finally {
  await browser.close();
}
