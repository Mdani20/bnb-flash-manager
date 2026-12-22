import test from "node:test";
import assert from "node:assert/strict";
import { fetchMarketLogs } from "./worker.js";

const markets = Array.from({ length: 11 }, (_, i) => ({
  address: "0x" + String(i + 1).padStart(40, "0")
}));
const topics = ["0x" + "a".repeat(64)];

test("fetchMarketLogs splits market addresses into bounded sequential requests", async () => {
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
    batchSize: 5
  });

  assert.equal(calls.length, 3);
  assert.deepEqual(calls.map(call => call.filter.address.length), [5, 5, 1]);
  assert.ok(calls.every(call => call.method === "eth_getLogs"));
  assert.ok(calls.every(call => call.filter.fromBlock === "0x64"));
  assert.ok(calls.every(call => call.filter.toBlock === "0x95"));
  assert.equal(result.length, 3);
});

test("fetchMarketLogs rejects the whole chunk if any market batch fails", async () => {
  let calls = 0;
  await assert.rejects(
    fetchMarketLogs({
      rpc: async () => {
        calls++;
        if (calls === 2) throw new Error("RPC HTTP 413");
        return [];
      },
      markets,
      fromBlock: 100,
      toBlock: 149,
      topics,
      batchSize: 5
    }),
    /RPC HTTP 413/
  );
  assert.equal(calls, 2, "later batches must not run after a failure");
});

test("fetchMarketLogs validates batch size", async () => {
  await assert.rejects(
    fetchMarketLogs({ rpc: async () => [], markets, fromBlock: 1, toBlock: 2, topics, batchSize: 0 }),
    /batchSize must be an integer/
  );
});
