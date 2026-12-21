import test from "node:test";
import assert from "node:assert/strict";
import { rpc, getMarketBatchSize, getBoundedPendingToBlock } from "./worker.js";

const env = {
  BSC_RPC_URLS: "https://rpc-a.example,https://rpc-b.example"
};

test("does not rotate RPC endpoints for deterministic JSON-RPC errors", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response(JSON.stringify({
      jsonrpc: "2.0", id: 1,
      error: { code: -32602, message: "invalid params" }
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    await assert.rejects(() => rpc(env, "eth_call", []), /invalid params/);
    assert.equal(calls, 1, "deterministic errors must not be sent to another provider");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("does not rotate providers for unavailable historical state", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response(JSON.stringify({
      jsonrpc: "2.0", id: 1,
      error: { code: -32000, message: "missing trie node" }
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    await assert.rejects(() => rpc(env, "eth_call", [{}, "0x1234"]), /missing trie node/);
    assert.equal(calls, 1, "pruned historical state must not be disguised by provider rotation");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("rotates to the next provider for transient rate-limit errors", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    if (calls === 1) {
      return new Response(JSON.stringify({
        jsonrpc: "2.0", id: 1,
        error: { code: -32005, message: "rate limit exceeded" }
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x38" }), {
      status: 200, headers: { "content-type": "application/json" }
    });
  };
  try {
    assert.equal(await rpc(env, "eth_chainId", []), "0x38");
    assert.equal(calls, 2, "transient provider errors should still fail over");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("does not waste a second endpoint after the Worker subrequest budget is exhausted", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    throw new Error("Too many subrequests by single Worker invocation");
  };
  try {
    await assert.rejects(() => rpc(env, "eth_getLogs", [{}]), /Too many subrequests/);
    assert.equal(calls, 1, "runtime quota errors must fail fast instead of retrying another endpoint");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("market batch size is configurable but strictly bounded", () => {
  assert.equal(getMarketBatchSize({}, 55), 10);
  assert.equal(getMarketBatchSize({ MARKET_BATCH_SIZE: "25" }, 55), 25);
  assert.equal(getMarketBatchSize({ MARKET_BATCH_SIZE: "55" }, 12), 12);
  assert.throws(() => getMarketBatchSize({ MARKET_BATCH_SIZE: "0" }, 55), /between 1 and 55/);
  assert.throws(() => getMarketBatchSize({ MARKET_BATCH_SIZE: "56" }, 55), /between 1 and 55/);
  assert.throws(() => getMarketBatchSize({ MARKET_BATCH_SIZE: "2.5" }, 55), /between 1 and 55/);
  assert.throws(() => getMarketBatchSize({}, 0), /positive safe integer/);
});


test("shrinks a persisted historical block window to the current chunk without advancing it", () => {
  assert.equal(getBoundedPendingToBlock("2472999", 2472745, 2473100, 5), 2472749);
  assert.equal(getBoundedPendingToBlock("2472748", 2472745, 2473100, 5), 2472748);
  assert.equal(getBoundedPendingToBlock(null, 2472745, 2472747, 5), 2472747);
  assert.throws(() => getBoundedPendingToBlock("2472744", 2472745, 2473100, 5), /invalid or ahead/);
  assert.throws(() => getBoundedPendingToBlock("2473101", 2472745, 2473100, 5), /invalid or ahead/);
  assert.throws(() => getBoundedPendingToBlock("bad", 2472745, 2473100, 5), /invalid/);
});
