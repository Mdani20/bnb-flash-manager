import test from "node:test";
import assert from "node:assert/strict";
import watcher, { chunkAddresses, decodeAccountLiquidity, decodeBorrowerEvents, decodeMarketAddresses, getScanRange, rpc } from "./continuous-venus-watcher.js";
import { EVENT_TOPICS } from "./vtoken-events.js";

// The watcher deliberately tests only read-only event and health decoding.

const word = value => BigInt(value).toString(16).padStart(64, "0");
const addressWord = address => address.slice(2).toLowerCase().padStart(64, "0");

test("decodes Comptroller shortfall without floating-point arithmetic", () => {
  const data = "0x" + word(0) + word(0) + word(123456789);
  assert.deepEqual(decodeAccountLiquidity(data), {
    liquidityRaw: "0",
    shortfallRaw: "123456789",
    shortfall: true
  });
});

test("rejects malformed or failed Comptroller liquidity responses", () => {
  assert.throws(() => decodeAccountLiquidity("0x1234"), /malformed/i);
  assert.throws(() => decodeAccountLiquidity("0x" + word(7) + word(0) + word(0)), /error 7/);
});

test("discovers Borrow and RepayBorrow borrowers and deduplicates by address", () => {
  const borrower = "0x1111111111111111111111111111111111111111";
  const borrower2 = "0x2222222222222222222222222222222222222222";
  const logs = [
    {
      address: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      topics: [EVENT_TOPICS.Borrow],
      data: "0x" + addressWord(borrower) + word(10) + word(20) + word(30),
      blockNumber: "0x64",
      transactionHash: "0x" + "1".repeat(64),
      logIndex: "0x0"
    },
    {
      address: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      topics: [EVENT_TOPICS.RepayBorrow],
      data: "0x" + addressWord("0x3333333333333333333333333333333333333333") + addressWord(borrower2) + word(10) + word(20) + word(30),
      blockNumber: "0x65",
      transactionHash: "0x" + "2".repeat(64),
      logIndex: "0x0"
    },
    {
      address: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      topics: [EVENT_TOPICS.Borrow],
      data: "0x" + addressWord(borrower) + word(10) + word(20) + word(30),
      blockNumber: "0x66",
      transactionHash: "0x" + "3".repeat(64),
      logIndex: "0x0"
    }
  ];
  assert.deepEqual(decodeBorrowerEvents(logs, 100, 102), [
    { address: borrower, lastEventBlock: 102, lastEventName: "Borrow" },
    { address: borrower2, lastEventBlock: 101, lastEventName: "RepayBorrow" }
  ]);
});

test("tracks Mint, Redeem and both sides of VToken transfers", () => {
  const from = "0x1111111111111111111111111111111111111111";
  const to = "0x2222222222222222222222222222222222222222";
  const zero = "0x0000000000000000000000000000000000000000";
  const market = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const logs = [
    {
      address: market, topics: [EVENT_TOPICS.Mint],
      data: "0x" + addressWord(from) + word(10) + word(20) + word(30),
      blockNumber: "0x64", transactionHash: "0x" + "4".repeat(64), logIndex: "0x0"
    },
    {
      address: market, topics: [EVENT_TOPICS.Redeem],
      data: "0x" + addressWord(to) + word(10) + word(20) + word(30),
      blockNumber: "0x65", transactionHash: "0x" + "5".repeat(64), logIndex: "0x0"
    },
    {
      address: market,
      topics: [EVENT_TOPICS.Transfer, "0x" + addressWord(from), "0x" + addressWord(to)],
      data: "0x" + word(10),
      blockNumber: "0x66", transactionHash: "0x" + "6".repeat(64), logIndex: "0x0"
    },
    {
      address: market,
      topics: [EVENT_TOPICS.Transfer, "0x" + addressWord(zero), "0x" + addressWord(to)],
      data: "0x" + word(10),
      blockNumber: "0x67", transactionHash: "0x" + "7".repeat(64), logIndex: "0x0"
    }
  ];
  assert.deepEqual(decodeBorrowerEvents(logs, 100, 103), [
    { address: from, lastEventBlock: 102, lastEventName: "Transfer" },
    { address: to, lastEventBlock: 103, lastEventName: "Transfer" }
  ]);
});

test("refuses logs outside the requested range", () => {
  const borrower = "0x1111111111111111111111111111111111111111";
  const log = {
    address: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    topics: [EVENT_TOPICS.Borrow],
    data: "0x" + addressWord(borrower) + word(10) + word(20) + word(30),
    blockNumber: "0x64",
    transactionHash: "0x" + "1".repeat(64),
    logIndex: "0x0"
  };
  assert.throws(() => decodeBorrowerEvents([log], 101, 102), /outside/i);
});

test("decodes the live Core market list and rejects malformed addresses", () => {
  const market = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const encoded = "0x" + word(32) + word(1) + addressWord(market);
  assert.deepEqual(decodeMarketAddresses(encoded), [market]);
  assert.throws(() => decodeMarketAddresses("0x1234"), /malformed/i);
});


test("fails over to the next public RPC endpoint after an endpoint-specific HTTP 403", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async url => {
    calls.push(String(url));
    if (String(url).includes("denied.example")) return new Response("Forbidden", { status: 403 });
    return Response.json({ jsonrpc: "2.0", id: 1, result: "0x38" });
  };
  try {
    const result = await rpc(
      { BSC_RPC_URLS: "https://denied.example,https://working.example" },
      "eth_chainId",
      []
    );
    assert.equal(result, "0x38");
    assert.deepEqual(calls, ["https://denied.example", "https://working.example"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("watcher scan window covers 360 blocks and never passes the safe block", () => {
  assert.deepEqual(getScanRange(1000, 2000), { fromBlock: 1001, toBlock: 1500 });
  assert.deepEqual(getScanRange(1000, 1100), { fromBlock: 1001, toBlock: 1100 });
  assert.throws(() => getScanRange(1000, 1100, 0), /invalid/i);
});

test("fails over after an endpoint-specific HTTP 400 response", async () => {
  const originalFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = async url => {
    calls.push(String(url));
    if (String(url).includes("bad-request.example")) return new Response("Bad Request", { status: 400 });
    return Response.json({ jsonrpc: "2.0", id: 1, result: "0x38" });
  };
  try {
    const result = await rpc(
      { BSC_RPC_URLS: "https://bad-request.example,https://healthy.example" },
      "eth_chainId",
      []
    );
    assert.equal(result, "0x38");
    assert.deepEqual(calls, ["https://bad-request.example", "https://healthy.example"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("does not enqueue vToken market contracts as borrower accounts", () => {
  const market = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
  const user = "0x1111111111111111111111111111111111111111";
  const log = {
    address: market,
    topics: [EVENT_TOPICS.Transfer, "0x" + addressWord(market), "0x" + addressWord(user)],
    data: "0x" + word(1),
    blockNumber: "0x64",
    transactionHash: "0x" + "8".repeat(64),
    logIndex: "0x0"
  };
  assert.deepEqual(decodeBorrowerEvents([log], 100, 100, [market]), [
    { address: user, lastEventBlock: 100, lastEventName: "Transfer" }
  ]);
});

test("chunks all 55 Core markets into bounded batches of at most 10", () => {
  const markets = Array.from({length:55}, (_, i) => "0x" + String(i + 1).padStart(40, "0"));
  const chunks = chunkAddresses(markets, 10);
  assert.deepEqual(chunks.map(chunk => chunk.length), [10, 10, 10, 10, 10, 5]);
  assert.deepEqual(chunks.flat(), markets);
  assert.throws(() => chunkAddresses(markets, 0), /invalid/i);
});


test("serves read-only watcher status with permissive CORS for mobile and tablet clients", async () => {
  const state = {
    version: 1, cursorBlock: 141203047, pending: [], tracked: [{address:"0x1111111111111111111111111111111111111111"}],
    recheckCursor: 0, candidates: [], runs: 30, totalLogs: 975, totalBorrowersSeen: 215,
    totalShortfallChecks: 105, lastRunAt: "2026-12-24T10:46:24.754Z", lastError: null
  };
  const env = { WATCHER_STATE: { get: async () => state } };
  const response = await watcher.fetch(new Request("https://watcher.example/status", {
    headers: { origin: "https://mdani20.github.io" }
  }), env);
  const payload = await response.json();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.equal(payload.ok, true);
  assert.equal(payload.trackedBorrowers, 1);
  assert.equal(payload.totalShortfallChecks, 105);
  assert.equal(payload.d1Reads, 0);
  assert.equal(payload.d1Writes, 0);
  assert.equal(payload.transactionsSubmitted, 0);
});

test("supports CORS preflight without exposing write methods", async () => {
  const response = await watcher.fetch(new Request("https://watcher.example/status", { method: "OPTIONS" }), {});
  assert.equal(response.status, 204);
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
  assert.equal(response.headers.get("access-control-allow-methods"), "GET, OPTIONS");
});
