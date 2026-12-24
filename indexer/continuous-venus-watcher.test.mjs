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


test("control endpoint defaults OFF, is read-only, and requires a strong bearer secret", async () => {
  const values = new Map();
  const env = {
    WATCHER_STATE: {
      async get(key, type) { const value = values.get(key); return value ? (type === "json" ? JSON.parse(value) : value) : null; },
      async put(key, value) { values.set(key, value); }
    }
  };
  const get = await watcher.fetch(new Request("https://watcher.example/control"), env);
  assert.equal(get.status, 200);
  assert.equal((await get.json()).monitoringEnabled, false);
  assert.equal(values.size, 0, "GET must not write KV");

  const unconfigured = await watcher.fetch(new Request("https://watcher.example/control", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ monitoringEnabled: false })
  }), env);
  assert.equal(unconfigured.status, 503);

  env.WATCHER_CONTROL_TOKEN = "x".repeat(40);
  const unauthorized = await watcher.fetch(new Request("https://watcher.example/control", {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer wrong" },
    body: JSON.stringify({ monitoringEnabled: false })
  }), env);
  assert.equal(unauthorized.status, 401);

  const changed = await watcher.fetch(new Request("https://watcher.example/control", {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + env.WATCHER_CONTROL_TOKEN },
    body: JSON.stringify({ monitoringEnabled: false })
  }), env);
  assert.equal(changed.status, 200);
  assert.equal((await changed.json()).monitoringEnabled, false);
  assert.equal((await watcher.fetch(new Request("https://watcher.example/control"), env)).status, 200);
  const status = await watcher.fetch(new Request("https://watcher.example/status"), env);
  const statusBody = await status.json();
  assert.equal(statusBody.monitoringEnabled, false);
  assert.equal(statusBody.executionEnabled, false);
  assert.equal(statusBody.d1Writes, 0);
});

test("control endpoint rejects non-boolean monitoring values", async () => {
  const env = {
    WATCHER_CONTROL_TOKEN: "s".repeat(40),
    WATCHER_STATE: { async get() { return null; }, async put() { throw new Error("must not write"); } }
  };
  const response = await watcher.fetch(new Request("https://watcher.example/control", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + env.WATCHER_CONTROL_TOKEN },
    body: JSON.stringify({ monitoringEnabled: "false" })
  }), env);
  assert.equal(response.status, 400);
});

test("master control alias toggles monitoring and opportunity screening together", async () => {
  const values = new Map();
  const env = {
    WATCHER_CONTROL_TOKEN: "m".repeat(40),
    WATCHER_STATE: {
      async get(key, type) { const value = values.get(key); return value ? (type === "json" ? JSON.parse(value) : value) : null; },
      async put(key, value) { values.set(key, value); }
    }
  };
  const response = await watcher.fetch(new Request("https://watcher.example/control", {
    method: "POST",
    headers: { "content-type": "application/json", authorization: "Bearer " + env.WATCHER_CONTROL_TOKEN },
    body: JSON.stringify({ systemEnabled: false })
  }), env);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.systemEnabled, false);
  assert.equal(body.opportunityScreeningEnabled, false);
  assert.equal(body.executionEnabled, false);
  const stored = JSON.parse(values.get("venus-readonly-watcher-v1:control"));
  assert.equal(stored.monitoringEnabled, false);
});
