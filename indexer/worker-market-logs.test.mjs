import test from "node:test";
import assert from "node:assert/strict";
import { fetchMarketLogs, normalizeChunkBlocks, normalizeMarketsPerCycle, selectSafeBlock } from "./worker.js";

const markets = Array.from({ length: 11 }, (_, i) => ({
  address: "0x" + String(i + 1).padStart(40, "0")
}));
const topics = ["0x" + "a".repeat(64)];

test("fetchMarketLogs uses small sequential market batches by default", async () => {
  const calls = [];
  const result = await fetchMarketLogs({
    rpc: async (method, params) => {
      calls.push({ method, filter: params[0] });
      return [{ address: params[0].address[0], topics: [topics[0]] }];
    },
    markets,
    fromBlock: 100,
    toBlock: 149,
    topics,
  });

  assert.equal(calls.length, 6);
  assert.deepEqual(calls.map(call => call.filter.address.length), [2, 2, 2, 2, 2, 1]);
  assert.ok(calls.every(call => call.method === "eth_getLogs"));
  assert.ok(calls.every(call => call.filter.fromBlock === "0x64"));
  assert.ok(calls.every(call => call.filter.toBlock === "0x95"));
  assert.equal(result.length, 6);
});

test("fetchMarketLogs batches ten market addresses into one historical RPC request", async () => {
  const tenMarkets = markets.slice(0, 10);
  const calls = [];
  const result = await fetchMarketLogs({
    rpc: async (method, params) => {
      calls.push({ method, filter: params[0] });
      return [];
    },
    markets: tenMarkets,
    fromBlock: 2_733_648,
    toBlock: 2_763_647,
    topics,
    batchSize: 10,
    maxRequests: 20
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "eth_getLogs");
  assert.equal(calls[0].filter.address.length, 10);
  assert.equal(calls[0].filter.fromBlock, "0x29b650");
  assert.equal(calls[0].filter.toBlock, "0x2a2b7f");
  assert.deepEqual(result, []);
});

test("forty-market historical batch stays within four bounded eth_getLogs requests", async () => {
  const fortyMarkets = Array.from({ length: 40 }, (_, i) => ({
    address: "0x" + String(i + 1).padStart(40, "0")
  }));
  const calls = [];
  await fetchMarketLogs({
    rpc: async (method, params) => {
      calls.push({ method, addresses: params[0].address });
      return [];
    },
    markets: fortyMarkets,
    fromBlock: 2_733_648,
    toBlock: 2_763_647,
    topics,
    batchSize: 10,
    maxRequests: 20
  });
  assert.equal(calls.length, 4);
  assert.ok(calls.every(call => call.method === "eth_getLogs" && call.addresses.length === 10));
});

test("historical chunk size is bounded to the verified 30k RPC range", () => {
  assert.equal(normalizeChunkBlocks("30000"), 30_000);
  assert.equal(normalizeChunkBlocks("50000"), 30_000);
  assert.equal(normalizeChunkBlocks("0"), 1);
  assert.equal(normalizeChunkBlocks("invalid"), 100);
});

test("market batch size is bounded to forty markets per cycle", () => {
  assert.equal(normalizeMarketsPerCycle("20"), 20);
  assert.equal(normalizeMarketsPerCycle("40"), 40);
  assert.equal(normalizeMarketsPerCycle("50"), 40);
  assert.equal(normalizeMarketsPerCycle("0"), 1);
  assert.equal(normalizeMarketsPerCycle("invalid"), 5);
});

test("fetchMarketLogs adaptively bisects block ranges after HTTP 413", async () => {
  const calls = [];
  const result = await fetchMarketLogs({
    rpc: async (method, params) => {
      const filter = params[0];
      const from = Number(BigInt(filter.fromBlock));
      const to = Number(BigInt(filter.toBlock));
      calls.push({ from, to, addresses: filter.address.length });
      if (to - from + 1 > 2) throw new Error("RPC HTTP 413");
      return [{ from, to }];
    },
    markets: markets.slice(0, 2),
    fromBlock: 100,
    toBlock: 103,
    topics,
    batchSize: 2
  });

  assert.deepEqual(calls.map(call => [call.from, call.to]), [
    [100, 103], [100, 101], [102, 103]
  ]);
  assert.deepEqual(result, [{ from: 100, to: 101 }, { from: 102, to: 103 }]);
});

test("fetchMarketLogs fails closed when a single-block single-market request returns HTTP 413", async () => {
  let calls = 0;
  await assert.rejects(
    fetchMarketLogs({
      rpc: async () => {
        calls++;
        throw new Error("RPC HTTP 413");
      },
      markets: markets.slice(0, 1),
      fromBlock: 100,
      toBlock: 100,
      topics,
      batchSize: 1
    }),
    /RPC HTTP 413/
  );
  assert.equal(calls, 1);
});


test("fetchMarketLogs stops before exceeding its per-chunk request budget", async () => {
  let calls = 0;
  await assert.rejects(
    fetchMarketLogs({
      rpc: async () => {
        calls++;
        return [];
      },
      markets,
      fromBlock: 100,
      toBlock: 100,
      topics,
      batchSize: 1,
      maxRequests: 3
    }),
    /request budget exhausted/
  );
  assert.equal(calls, 3);
});

test("fetchMarketLogs validates batch size", async () => {
  await assert.rejects(
    fetchMarketLogs({ rpc: async () => [], markets, fromBlock: 1, toBlock: 2, topics, batchSize: 0 }),
    /batchSize must be an integer/
  );
});


test("selectSafeBlock accepts a finalized block that is not ahead of latest", () => {
  assert.equal(selectSafeBlock({ latest: 1000, finalized: { number: "0x3d0" }, finalityBlocks: 15 }), 976);
});

test("selectSafeBlock falls back when finalized block is ahead of latest", () => {
  assert.equal(selectSafeBlock({ latest: 1000, finalized: { number: "0x500" }, finalityBlocks: 15 }), 985);
});

test("selectSafeBlock falls back when finalized block is malformed or unavailable", () => {
  assert.equal(selectSafeBlock({ latest: 1000, finalized: { number: "not-a-block" }, finalityBlocks: 20 }), 980);
  assert.equal(selectSafeBlock({ latest: 1000, finalized: null, finalityBlocks: 20 }), 980);
});

test("selectSafeBlock bounds configured finality depth", () => {
  assert.equal(selectSafeBlock({ latest: 1000, finalized: null, finalityBlocks: 10000 }), 800);
  assert.equal(selectSafeBlock({ latest: 10, finalized: null, finalityBlocks: 15 }), 0);
});
