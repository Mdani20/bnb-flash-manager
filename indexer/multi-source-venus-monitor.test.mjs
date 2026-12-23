import test from "node:test";
import assert from "node:assert/strict";
import { runMultiSourceVenusMonitor } from "./multi-source-venus-monitor.mjs";

function abiMarkets(addresses) {
  const words = ["20".padStart(64, "0"), BigInt(addresses.length).toString(16).padStart(64, "0")];
  for (const address of addresses) words.push(address.slice(2).toLowerCase().padStart(64, "0"));
  return "0x" + words.join("");
}
const markets = [
  "0x1111111111111111111111111111111111111111",
  "0x2222222222222222222222222222222222222222"
];

function mockFetch({ block = 1000, chain = "0x38", marketList = markets, fail = false } = {}) {
  return async (_url, options) => {
    const { method, params } = JSON.parse(options.body);
    if (fail) return { ok: false, status: 503, json: async () => ({}) };
    let result;
    if (method === "eth_chainId") result = chain;
    else if (method === "eth_blockNumber") result = "0x" + block.toString(16);
    else if (method === "eth_call") result = abiMarkets(marketList);
    else throw new Error("unexpected method");
    return { ok: true, json: async () => ({ result }) };
  };
}

test("reports healthy when independent RPCs agree on chain, block and Core markets", async () => {
  const report = await runMultiSourceVenusMonitor({
    endpoints: ["https://rpc-a.invalid", "https://rpc-b.invalid"],
    fetchImpl: mockFetch()
  });
  assert.equal(report.status, "healthy");
  assert.equal(report.healthyProviders, 2);
  assert.equal(report.canonicalMarketCount, 2);
  assert.equal(report.marketAgreement, true);
});

test("degrades when providers disagree on market discovery", async () => {
  const fetchImpl = async (url, options) => {
    const marketList = url.includes("rpc-a") ? markets : [markets[0]];
    return mockFetch({ marketList })(url, options);
  };
  const report = await runMultiSourceVenusMonitor({
    endpoints: ["https://rpc-a.invalid", "https://rpc-b.invalid"],
    fetchImpl
  });
  assert.equal(report.status, "degraded");
  assert.equal(report.marketAgreement, false);
});

test("fails closed when no provider reaches BNB Chain", async () => {
  const report = await runMultiSourceVenusMonitor({
    endpoints: ["https://rpc-a.invalid"],
    fetchImpl: mockFetch({ chain: "0x1" })
  });
  assert.equal(report.status, "failed");
  assert.equal(report.failedProviders, 1);
});

test("deduplicates endpoints and handles missing configuration", async () => {
  const empty = await runMultiSourceVenusMonitor({ endpoints: [] });
  assert.equal(empty.status, "not_configured");
  const report = await runMultiSourceVenusMonitor({
    endpoints: ["https://rpc-a.invalid", "https://rpc-a.invalid"],
    fetchImpl: mockFetch()
  });
  assert.equal(report.providerCount, 1);
});
