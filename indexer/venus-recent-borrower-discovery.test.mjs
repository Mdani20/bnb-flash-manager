import test from "node:test";
import assert from "node:assert/strict";
import { EVENT_TOPICS } from "./vtoken-events.js";
import { discoverRecentVenusBorrowers } from "./venus-recent-borrower-discovery.mjs";

const market = "0x1111111111111111111111111111111111111111";
const borrower = "0x2222222222222222222222222222222222222222";
const payer = "0x3333333333333333333333333333333333333333";
const tx = "0x" + "a".repeat(64);
const word = value => value.toLowerCase().replace(/^0x/, "").padStart(64, "0");
const event = (name, args, block = 10, logIndex = 1) => ({
  address: market,
  topics: [EVENT_TOPICS[name]],
  data: "0x" + args.map(word).join(""),
  transactionHash: tx,
  blockNumber: "0x" + block.toString(16),
  logIndex: "0x" + logIndex.toString(16)
});

test("discovers borrowers from Borrow and RepayBorrow events with borrower, not payer", async () => {
  const report = await discoverRecentVenusBorrowers({
    rpc: async (_method, [filter]) => [
      event("Borrow", [borrower, "1", "2", "3"]),
      event("RepayBorrow", [payer, borrower, "1", "2", "3"], 10, 2)
    ],
    markets: [{ market, symbol: "vTEST" }],
    fromBlock: 10,
    toBlock: 12
  });
  assert.equal(report.coverageComplete, true);
  assert.deepEqual(report.borrowers, [borrower]);
  assert.equal(report.markets[0].logs, 2);
  assert.equal(report.lookbackBlocks, 3);
});

test("splits only provider range-limit errors and preserves full coverage", async () => {
  let calls = 0;
  const report = await discoverRecentVenusBorrowers({
    rpc: async (_method, [filter]) => {
      calls++;
      const start = Number(BigInt(filter.fromBlock));
      const end = Number(BigInt(filter.toBlock));
      if (end - start > 1) throw new Error("block range too large");
      return start === 4 ? [event("Borrow", [borrower, "1", "2", "3"], 4)] : [];
    },
    markets: [{ market }],
    fromBlock: 4,
    toBlock: 7,
    chunkBlocks: 4
  });
  assert.equal(report.coverageComplete, true);
  assert.deepEqual(report.borrowers, [borrower]);
  assert.equal(report.markets[0].rangeSplits, 1);
  assert.equal(calls, 3);
});

test("splits provider log-count and HTTP 413 response limits", async () => {
  for (const limitError of ["limit exceeded", "RPC HTTP 413"]) {
    const report = await discoverRecentVenusBorrowers({
      rpc: async (_method, [filter]) => {
        const start = Number(BigInt(filter.fromBlock));
        const end = Number(BigInt(filter.toBlock));
        if (end - start > 1) throw new Error(limitError);
        return start === 20 ? [event("Borrow", [borrower, "1", "2", "3"], 20)] : [];
      },
      markets: [{ market }],
      fromBlock: 20,
      toBlock: 23,
      chunkBlocks: 4
    });
    assert.equal(report.coverageComplete, true);
    assert.deepEqual(report.borrowers, [borrower]);
    assert.equal(report.markets[0].rangeSplits, 1);
  }
});

test("does not certify discovery after rate limits or malformed logs", async () => {
  await assert.rejects(() => discoverRecentVenusBorrowers({
    rpc: async () => { throw new Error("HTTP 429 rate limit"); },
    markets: [{ market }], fromBlock: 1, toBlock: 2
  }), /429/);
  await assert.rejects(() => discoverRecentVenusBorrowers({
    rpc: async () => [{ ...event("Borrow", [borrower, "1", "2", "3"]), data: "0x12" }],
    markets: [{ market }], fromBlock: 10, toBlock: 10
  }), /Malformed/);
});

test("rejects invalid ranges, duplicate markets and malformed RPC logs", async () => {
  const rpc = async () => [];
  await assert.rejects(() => discoverRecentVenusBorrowers({
    rpc, markets: [{ market }], fromBlock: 0, toBlock: 2
  }), /Invalid event discovery block range/);
  await assert.rejects(() => discoverRecentVenusBorrowers({
    rpc, markets: [{ market }, { market: market.toUpperCase() }], fromBlock: 1, toBlock: 2
  }), /duplicate/);
});
