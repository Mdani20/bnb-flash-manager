import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_NATIVE_MARKETS, resolveNativeMarkets, extractCandidateAddresses, inspectCandidateAtBlock, scanCandidatesAtBlock } from "./scan-candidate-health.mjs";

const a = "0x1111111111111111111111111111111111111111";
const b = "0x2222222222222222222222222222222222222222";
const word = n => BigInt(n).toString(16).padStart(64, "0");
const liquidity = (error, liquid, shortfall) => "0x" + word(error) + word(liquid) + word(shortfall);
const emptyAssets = "0x" + word(32) + word(0);

test("configures the verified Venus Core vBNB market as native BNB with 18 underlying decimals", () => {
  assert.deepEqual(DEFAULT_NATIVE_MARKETS, {
    "0xa07c5b74c9b40447a954e1466938b865b6bbea36": 18
  });
});

test("preserves the built-in vBNB native mapping when custom native markets are supplied", () => {
  const extra = "0x4444444444444444444444444444444444444444";
  assert.deepEqual(resolveNativeMarkets({ [extra]: 8 }), {
    ...DEFAULT_NATIVE_MARKETS,
    [extra]: 8
  });
  assert.throws(() => resolveNativeMarkets({ [extra]: 37 }), /invalid native market override/i);
});

test("extracts and deduplicates addresses from historical backfill chunks", () => {
  const input = { markets: [{ chunks: [{ candidates: [a, b, a] }, { candidates: [b] }] }] };
  assert.deepEqual(extractCandidateAddresses(input), [a, b]);
});

test("excludes market contract addresses from borrower candidates", () => {
  const market = "0x3333333333333333333333333333333333333333";
  const input = { markets: [{ address: market, chunks: [{ candidates: [a, market, b] }] }] };
  assert.deepEqual(extractCandidateAddresses(input), [a, b]);
});

test("rejects invalid candidate data and unsupported input shapes", () => {
  assert.throws(() => extractCandidateAddresses(["not-an-address"]), /invalid address/);
  assert.throws(() => extractCandidateAddresses({ rows: [] }), /must be an address array/);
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
