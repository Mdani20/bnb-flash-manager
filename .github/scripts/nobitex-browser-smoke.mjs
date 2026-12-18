import { chromium } from "playwright";

const url = "http://127.0.0.1:4173/index.html";
const endpoints = {
  book: "https://api.wallex.ir/v1/depth?symbol=USDTTMN",
  trades: "https://api.wallex.ir/v1/trades?symbol=USDTTMN"
};
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  const pageErrors = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  const result = await page.evaluate(async urls => {
    const [bookResponse, tradesResponse] = await Promise.all([
      fetch(urls.book, { cache: "no-store", headers: { accept: "application/json" } }),
      fetch(urls.trades, { cache: "no-store", headers: { accept: "application/json" } })
    ]);
    const [book, trades] = await Promise.all([bookResponse.json(), tradesResponse.json()]);
    const validLevels = levels => Array.isArray(levels) && levels.length > 0 &&
      levels.every(level => Number.isFinite(Number(level?.price)) &&
        Number(level.price) > 0 && Number(level.quantity) > 0);
    const times = Array.isArray(trades.result?.latestTrades)
      ? trades.result.latestTrades.filter(x => x.symbol === "USDTTMN")
          .map(x => Date.parse(x.timestamp)).filter(Number.isFinite)
      : [];
    const updated = times.length ? Math.max(...times) : NaN;
    const ageMs = Date.now() - updated;
    const bids = book.result?.bid;
    const asks = book.result?.ask;
    const bidsValid = validLevels(bids);
    const asksValid = validLevels(asks);
    const bestBid = bidsValid ? Math.max(...bids.map(x => Number(x.price))) : NaN;
    const bestAsk = asksValid ? Math.min(...asks.map(x => Number(x.price))) : NaN;
    return {
      bookHttpStatus: bookResponse.status,
      tradesHttpStatus: tradesResponse.status,
      bookSuccess: book.success,
      tradesSuccess: trades.success,
      bidsValid, asksValid, bestBid, bestAsk,
      timestampValid: Number.isFinite(updated),
      ageMs,
      fresh: Number.isFinite(updated) && ageMs >= -30000 && ageMs <= 180000,
      spreadValid: Number.isFinite(bestBid) && Number.isFinite(bestAsk) && bestAsk >= bestBid
    };
  }, endpoints);
  console.log("Wallex browser smoke result:", JSON.stringify(result));
  if (result.bookHttpStatus !== 200 || result.tradesHttpStatus !== 200 ||
      result.bookSuccess !== true || result.tradesSuccess !== true ||
      !result.bidsValid || !result.asksValid || !result.timestampValid ||
      !result.fresh || !result.spreadValid) {
    throw new Error("Wallex live browser response failed validation");
  }
  if (pageErrors.length) {
    console.error("Dashboard page errors:", pageErrors);
    throw new Error("Dashboard emitted browser page errors");
  }
} finally {
  await browser.close();
}
