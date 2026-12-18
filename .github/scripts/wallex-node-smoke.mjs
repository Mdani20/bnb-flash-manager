const endpoints = {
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

const [book, trades] = await Promise.all([
  getJson(endpoints.book),
  getJson(endpoints.trades)
]);
const validLevels = levels => Array.isArray(levels) && levels.length > 0 &&
  levels.every(level => Number.isFinite(Number(level?.price)) &&
    Number(level.price) > 0 && Number(level.quantity) > 0);
const bids = book.result?.bid;
const asks = book.result?.ask;
const bidsValid = validLevels(bids);
const asksValid = validLevels(asks);
const bestBid = bidsValid ? Math.max(...bids.map(x => Number(x.price))) : NaN;
const bestAsk = asksValid ? Math.min(...asks.map(x => Number(x.price))) : NaN;
const latest = Array.isArray(trades.result?.latestTrades)
  ? trades.result.latestTrades.filter(x => x.symbol === "USDTTMN")
      .map(x => Date.parse(x.timestamp)).filter(Number.isFinite)
  : [];
const updated = latest.length ? Math.max(...latest) : NaN;
const ageMs = Date.now() - updated;
const result = {
  source: "Wallex",
  bookSuccess: book.success,
  tradesSuccess: trades.success,
  bidsValid, asksValid, bestBid, bestAsk,
  timestampValid: Number.isFinite(updated),
  ageMs,
  fresh: Number.isFinite(updated) && ageMs >= -30000 && ageMs <= 180000,
  spreadValid: Number.isFinite(bestBid) && Number.isFinite(bestAsk) && bestAsk >= bestBid
};
console.log("Wallex Node/server-side smoke result:", JSON.stringify(result));
if (book.success !== true || trades.success !== true ||
    !result.bidsValid || !result.asksValid || !result.timestampValid ||
    !result.fresh || !result.spreadValid) {
  throw new Error("Wallex server-side response failed validation");
}
