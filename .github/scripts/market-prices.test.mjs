import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../../cloudflare-worker.js", import.meta.url), "utf8");
const module = await import(`data:text/javascript;base64,${Buffer.from(source).toString("base64")}`);
const worker = module.default;

let calls = [];
globalThis.fetch = async (url, options) => {
  calls.push({ url: String(url), options });
  return new Response(JSON.stringify([
    { symbol: "BNBUSDT", price: "600.25" },
    { symbol: "BTCUSDT", price: "90000.5" }
  ]), { status: 200, headers: { "Content-Type": "application/json" } });
};
let response = await worker.fetch(new Request("https://worker.example/market-prices?assets=BNB,BTC"), {});
assert.equal(response.status, 200);
let body = await response.json();
assert.equal(body.success, true);
assert.equal(body.mode, "indicative_reference_only");
assert.equal(body.prices.BNB.price, 600.25);
assert.equal(body.prices.BNB.quote, "USDT");
assert.equal(body.prices.BNB.source, "Binance Spot ticker");
assert.equal(body.prices.BTC.price, 90000.5);
assert.equal(calls.length, 1);
assert.match(calls[0].url, /^https:\/\/api\.binance\.com\/api\/v3\/ticker\/price\?/);
assert.equal(calls[0].options.method, "GET");

calls = [];
globalThis.fetch = async (url) => {
  calls.push(String(url));
  if (String(url).startsWith("https://api.binance.com/")) {
    const requested = JSON.parse(new URL(String(url)).searchParams.get("symbols"));
    assert.deepEqual(requested, ["BNBUSDT"]);
    return new Response(JSON.stringify([{ symbol: "BNBUSDT", price: "600.25" }]), {
      status: 200, headers: { "Content-Type": "application/json" }
    });
  }
  return new Response(JSON.stringify({ tether: { usd: 1.0002 } }), {
    status: 200, headers: { "Content-Type": "application/json" }
  });
};
response = await worker.fetch(new Request("https://worker.example/market-prices?assets=BNB,USDT"), {});
body = await response.json();
assert.equal(response.status, 200);
assert.equal(body.prices.BNB.quote, "USDT");
assert.equal(body.prices.USDT.price, 1.0002);
assert.equal(body.prices.USDT.quote, "USD");
assert.equal(calls.length, 2);

calls = [];
globalThis.fetch = async (url) => {
  calls.push(String(url));
  if (String(url).startsWith("https://api.binance.com/")) {
    return new Response("blocked", { status: 403 });
  }
  return new Response(JSON.stringify({
    "binancecoin": { usd: 601.75 },
    "bitcoin": { usd: 90123 }
  }), { status: 200, headers: { "Content-Type": "application/json" } });
};
response = await worker.fetch(new Request("https://worker.example/market-prices?assets=BNB,BTC"), {});
body = await response.json();
assert.equal(response.status, 200);
assert.equal(body.success, true);
assert.equal(body.prices.BNB.price, 601.75);
assert.equal(body.prices.BNB.quote, "USD");
assert.equal(body.prices.BNB.source, "CoinGecko simple price");
assert.equal(calls.length, 2);

calls = [];
globalThis.fetch = async () => {
  calls.push("called");
  throw new Error("must not fetch unsupported symbols");
};
response = await worker.fetch(new Request("https://worker.example/market-prices?assets=UNKNOWN"), {});
assert.equal(response.status, 400);
assert.equal(calls.length, 0);

calls = [];
globalThis.fetch = async (url) => {
  const target = String(url);
  calls.push(target);
  if (target.startsWith("https://api.binance.com/")) {
    return new Response("blocked", { status: 403 });
  }
  if (target.startsWith("https://api.coingecko.com/")) {
    return new Response("blocked", { status: 403 });
  }
  return new Response(JSON.stringify({
    coins: {
      "coingecko:binancecoin": { price: 602.5 },
      "coingecko:bitcoin": { price: 90500 }
    }
  }), { status: 200, headers: { "Content-Type": "application/json" } });
};
response = await worker.fetch(new Request("https://worker.example/market-prices?assets=BNB,BTC"), {});
body = await response.json();
assert.equal(response.status, 200);
assert.equal(body.success, true);
assert.equal(body.prices.BNB.price, 602.5);
assert.equal(body.prices.BNB.quote, "USD");
assert.equal(body.prices.BNB.source, "DefiLlama reference price");
assert.equal(body.prices.BTC.price, 90500);
assert.equal(calls.length, 3);
assert.match(calls[2], /^https:\/\/coins\.llama\.fi\/prices\/current\//);

console.log("Temporary market price feed primary, fallback, and allowlist tests passed.");
