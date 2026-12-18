const endpoints = {
  markets: "https://api.wallex.ir/v1/markets",
  book: "https://api.wallex.ir/v1/depth?symbol=USDTTMN",
  trades: "https://api.wallex.ir/v1/trades?symbol=USDTTMN"
};

async function getJson(url) {
  const response = await fetch(url, {
    headers: { accept: "application/json", "user-agent": "BNB-Flash-Manager-Wallex-Smoke/1.0" },
    signal: AbortSignal.timeout(15000)
  });
  const text = await response.text();
  let body;
  try { body = JSON.parse(text); }
  catch { throw new Error(`Non-JSON response from ${url}: HTTP ${response.status}`); }
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`);
  return body;
}

const [markets, book, trades] = await Promise.all([
  getJson(endpoints.markets),
  getJson(endpoints.book),
  getJson(endpoints.trades)
]);
const market = markets.result?.symbols?.USDTTMN;
const stats = market?.stats;
const number = value => {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : NaN;
};
const validLevels = levels => Array.isArray(levels) && levels.length > 0 &&
  levels.every(level => number(level?.price) > 0 && number(level?.quantity) > 0);
const bids = book.result?.bid;
const asks = book.result?.ask;
const bidsValid = validLevels(bids);
const asksValid = validLevels(asks);
const bookBid = bidsValid ? Math.max(...bids.map(x => number(x.price))) : NaN;
const bookAsk = asksValid ? Math.min(...asks.map(x => number(x.price))) : NaN;
const marketBid = number(stats?.bidPrice);
const marketAsk = number(stats?.askPrice);
const lastPrice = number(stats?.lastPrice);
const relativeDifference = (a, b) => Math.abs(a - b) / Math.max(a, b);
const marketValid = markets.success === true && market?.symbol === "USDTTMN" &&
  market?.quoteAsset === "TMN" && Number.isFinite(marketBid) &&
  Number.isFinite(marketAsk) && Number.isFinite(lastPrice) && marketAsk >= marketBid;
const bookValid = book.success === true && bidsValid && asksValid &&
  Number.isFinite(bookBid) && Number.isFinite(bookAsk) && bookAsk >= bookBid;
const consistent = marketValid && bookValid &&
  relativeDifference(marketBid, bookBid) <= 0.01 &&
  relativeDifference(marketAsk, bookAsk) <= 0.01;
const latest = Array.isArray(trades.result?.latestTrades)
  ? trades.result.latestTrades.filter(x => x.symbol === "USDTTMN")
      .map(x => Date.parse(x.timestamp)).filter(Number.isFinite)
  : [];
const lastTradeAt = latest.length ? Math.max(...latest) : NaN;
const lastTradeAgeMs = Number.isFinite(lastTradeAt) ? Date.now() - lastTradeAt : null;
const result = {
  source: "Wallex",
  marketSuccess: markets.success,
  marketQuoteAsset: market?.quoteAsset,
  marketBid, marketAsk, lastPrice,
  bookSuccess: book.success,
  bookBid, bookAsk,
  marketValid, bookValid, consistent,
  lastTradeAt: Number.isFinite(lastTradeAt) ? new Date(lastTradeAt).toISOString() : null,
  lastTradeAgeMs,
  lastTradeFresh: Number.isFinite(lastTradeAgeMs) &&
    lastTradeAgeMs >= -30000 && lastTradeAgeMs <= 180000
};
console.log("Wallex Node/server-side smoke result:", JSON.stringify(result));
if (!marketValid || !bookValid || !consistent) {
  throw new Error("Wallex market statistics and order book failed validation");
}
