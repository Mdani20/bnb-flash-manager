import { chromium } from "playwright";

const url = "http://127.0.0.1:4173/index.html";
const endpoints = {
  markets: "https://api.wallex.ir/v1/markets",
  book: "https://api.wallex.ir/v1/depth?symbol=USDTTMN",
  trades: "https://api.wallex.ir/v1/trades?symbol=USDTTMN"
};
const browser = await chromium.launch({ headless: true });
try {
  const page = await browser.newPage();
  const pageErrors = [];
  const requestFailures = [];
  page.on("pageerror", error => pageErrors.push(error.message));
  page.on("requestfailed", request => requestFailures.push({ url: request.url(), error: request.failure()?.errorText }));
  await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30000 });
  const result = await page.evaluate(async urls => {
    async function checkedFetch(name, target) {
      try {
        const response = await fetch(target, { cache: "no-store", headers: { accept: "application/json" } });
        return { response, error: null };
      } catch (error) {
        return { response: null, error: { name, message: error?.message || String(error), target } };
      }
    }
    const [marketsFetch, bookFetch, tradesFetch] = await Promise.all([
      checkedFetch("markets", urls.markets),
      checkedFetch("book", urls.book),
      checkedFetch("trades", urls.trades)
    ]);
    const fetchErrors = [marketsFetch.error, bookFetch.error, tradesFetch.error].filter(Boolean);
    if (fetchErrors.length) return { fetchErrors }; 
    const marketsResponse = marketsFetch.response;
    const bookResponse = bookFetch.response;
    const tradesResponse = tradesFetch.response;
    const [markets, book, trades] = await Promise.all([
      marketsResponse.json(), bookResponse.json(),
      tradesResponse.ok ? tradesResponse.json() : Promise.resolve(null)
    ]);
    const market = markets.result?.symbols?.USDTTMN;
    const stats = market?.stats;
    const positive = value => Number.isFinite(Number(value)) && Number(value) > 0;
    const validLevels = levels => Array.isArray(levels) && levels.length > 0 &&
      levels.every(level => positive(level?.price) && positive(level?.quantity));
    const bids = book.result?.bid;
    const asks = book.result?.ask;
    const bidsValid = validLevels(bids);
    const asksValid = validLevels(asks);
    const bookBid = bidsValid ? Math.max(...bids.map(x => Number(x.price))) : NaN;
    const bookAsk = asksValid ? Math.min(...asks.map(x => Number(x.price))) : NaN;
    const marketBid = Number(stats?.bidPrice);
    const marketAsk = Number(stats?.askPrice);
    const marketValid = markets.success === true && market?.symbol === "USDTTMN" &&
      market?.quoteAsset === "TMN" && positive(marketBid) && positive(marketAsk) &&
      marketAsk >= marketBid;
    const bookValid = bookResponse.ok && book.success === true && bidsValid && asksValid &&
      bookAsk >= bookBid;
    const closeEnough = (a, b) => Math.abs(a - b) / Math.max(a, b) <= 0.01;
    const consistent = marketValid && bookValid &&
      closeEnough(marketBid, bookBid) && closeEnough(marketAsk, bookAsk);
    const times = Array.isArray(trades?.result?.latestTrades)
      ? trades.result.latestTrades.filter(x => x.symbol === "USDTTMN")
          .map(x => Date.parse(x.timestamp)).filter(Number.isFinite)
      : [];
    const lastTradeAt = times.length ? Math.max(...times) : NaN;
    const lastTradeAgeMs = Number.isFinite(lastTradeAt) ? Date.now() - lastTradeAt : null;
    return {
      marketsHttpStatus: marketsResponse.status,
      bookHttpStatus: bookResponse.status,
      tradesHttpStatus: tradesResponse.status,
      marketValid, bookValid, consistent,
      marketBid, marketAsk, bookBid, bookAsk,
      lastTradeAt: Number.isFinite(lastTradeAt) ? new Date(lastTradeAt).toISOString() : null,
      lastTradeAgeMs,
      lastTradeFresh: Number.isFinite(lastTradeAgeMs) &&
        lastTradeAgeMs >= -30000 && lastTradeAgeMs <= 180000
    };
  }, endpoints);
  console.log("Wallex browser smoke result:", JSON.stringify(result));
  if (result.fetchErrors?.length) {
    console.error("Browser fetch failures:", JSON.stringify(result.fetchErrors));
    console.error("Failed requests:", JSON.stringify(requestFailures));
    throw new Error("Browser could not fetch one or more Wallex endpoints; see per-endpoint diagnostics");
  }
  if (requestFailures.length) console.warn("Browser request failures:", JSON.stringify(requestFailures));
  if (result.marketsHttpStatus !== 200 || result.bookHttpStatus !== 200 ||
      !result.marketValid || !result.bookValid || !result.consistent) {
    throw new Error("Wallex market statistics and order book failed browser validation");
  }
  if (pageErrors.length) {
    console.error("Dashboard page errors:", pageErrors);
    throw new Error("Dashboard emitted browser page errors");
  }
} finally {
  await browser.close();
}
