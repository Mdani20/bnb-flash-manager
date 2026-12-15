import test from "node:test";
import assert from "node:assert/strict";
import { extractBorrowerCandidateAddresses, extractCandidateAddresses, inspectCandidateAtBlock, scanCandidatesAtBlock } from "./scan-candidate-health.mjs";
import { readAccountPositions } from "./liquidation-engine.js";

const a = "0x1111111111111111111111111111111111111111";
const b = "0x2222222222222222222222222222222222222222";
const word = n => BigInt(n).toString(16).padStart(64, "0");
const liquidity = (error, liquid, shortfall) => "0x" + word(error) + word(liquid) + word(shortfall);
const emptyAssets = "0x" + word(32) + word(0);

test("extracts and deduplicates addresses from historical backfill chunks", () => {
  const input = { markets: [{ chunks: [{ candidates: [a, b, a] }, { candidates: [b] }] }] };
  assert.deepEqual(extractCandidateAddresses(input), [a, b]);
});

test("extracts addresses from the actual historical preflight report accounts field", () => {
  const report = { accounts: [{ address: a }, { address: b }, { address: a }] };
  assert.deepEqual(extractCandidateAddresses(report), [a, b]);
});


test("borrower-event selection excludes Transfer-only accounts and keeps Borrow or RepayBorrow participants", () => {
  const report = { accounts: [
    { address: a, markets: { "0xmarket": { eventTypes: { Transfer: 8, Mint: 1 } } } },
    { address: b, markets: { "0xmarket": { eventTypes: { RepayBorrow: 1, Transfer: 2 } } } },
    { address: a, markets: { "0xmarket2": { eventTypes: { Borrow: 1 } } } }
  ] };
  assert.deepEqual(extractBorrowerCandidateAddresses(report), [a, b]);
});

test("borrower-event selection rejects inputs without event-account detail", () => {
  assert.deepEqual(extractBorrowerCandidateAddresses({ accounts: [{ address: a }] }), []);
  assert.throws(() => extractBorrowerCandidateAddresses({ candidates: [a] }), /requires a historical backfill report/);
});

test("rejects invalid candidate data and unsupported input shapes", () => {
  assert.throws(() => extractCandidateAddresses(["not-an-address"]), /invalid address/);
  assert.throws(() => extractCandidateAddresses({ rows: [] }), /must be an address array/);
});

test("uses verified native-market metadata instead of calling underlying() on vBNB", async () => {
  const market = "0xa07c5b74c9b40447a954e1466938b865b6bbea36";
  const selectors = [];
  const rpc = async (_method, params) => {
    const selector = params[0].data.slice(0, 10);
    selectors.push(selector);
    if (selector === "0xabfceffc") return "0x" + word(32) + word(1) + word(BigInt(market));
    if (selector === "0xc37f68e2") return "0x" + word(0) + word(100) + word(25) + word(2000000000000000000n);
    if (selector === "0x313ce567") return "0x" + word(18);
    throw new Error("Unexpected eth_call selector " + selector);
  };
  const result = await readAccountPositions({
    rpc, comptroller: "0xfd36e2c2a6789db23113685031d7f16329158384",
    account: a, blockTag: "0x100", nativeMarkets: { [market]: 18 }
  });
  assert.equal(result.positions.length, 1);
  assert.equal(result.positions[0].underlying, "native");
  assert.equal(result.positions[0].underlyingDecimals, 18);
  assert.ok(!selectors.includes("0x6f307dc3"), "vBNB underlying() must not be called");
});

test("reads account health and positions at the exact pinned block", async () => {
  const blockTags = [];
  const rpc = async (method, params) => {
    assert.equal(method, "eth_call");
    blockTags.push(params[1]);
    if (params[0].data.startsWith("0x5ec88c79")) return liquidity(0, 0, 50);
    if (params[0].data.startsWith("0xabfceffc")) return emptyAssets;
    throw new Error("Unexpected selector");
  };
  const result = await inspectCandidateAtBlock({ rpc, account: a, blockNumber: 1234 });
  assert.equal(result.healthStatus, "shortfall");
  assert.equal(result.evaluatedAtBlock, 1234);
  assert.equal(result.shortfallRaw, "50");
  assert.equal(result.debtMarketCount, 0);
  assert.equal(result.collateralMarketCount, 0);
  assert.deepEqual(blockTags, ["0x4d2", "0x4d2"]);
});

test("scan preserves per-account errors and never labels failed scans healthy", async () => {
  const result = await scanCandidatesAtBlock({
    rpc: async (_method, params) => {
      if (params[0].data.startsWith("0x5ec88c79")) return liquidity(0, 0, 0);
      throw new Error("historical state unavailable");
    },
    candidates: [a, a, b], blockNumber: 500, concurrency: 2
  });
  assert.equal(result.uniqueCandidateCount, 2);
  assert.equal(result.scanned, 0);
  assert.equal(result.errors, 2);
  assert.ok(result.results.every(row => row.healthStatus === "scan_error"));
});
