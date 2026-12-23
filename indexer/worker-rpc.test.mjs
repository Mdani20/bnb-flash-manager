import test from "node:test";
import assert from "node:assert/strict";
import { rpc, fetchVTokenLogsInBatches } from "./worker.js";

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


test("fetches 55 Venus markets in sequential eth_getLogs batches of at most ten", async () => {
  const markets = Array.from({ length: 55 }, (_, i) => ({
    address: "0x" + (i + 1).toString(16).padStart(40, "0")
  }));
  const calls = [];
  const logs = await fetchVTokenLogsInBatches({
    markets, fromBlock: "0x100", toBlock: "0x2f3",
    topics: ["0x1", "0x2", "0x3", "0x4", "0x5"],
    rpcCall: async (method, params) => {
      calls.push({ method, filter: params[0] });
      return [{ batch: calls.length }];
    }
  });
  assert.equal(calls.length, 6);
  assert.deepEqual(calls.map(x => x.filter.address.length), [10, 10, 10, 10, 10, 5]);
  assert.ok(calls.every(x => x.method === "eth_getLogs"));
  assert.ok(calls.every(x => x.filter.fromBlock === "0x100" && x.filter.toBlock === "0x2f3"));
  assert.ok(calls.every(x => x.filter.topics.length === 1 && x.filter.topics[0].length === 5));
  assert.equal(logs.length, 6);
});

test("does not return partial log results when any market batch fails", async () => {
  const markets = Array.from({ length: 25 }, (_, i) => ({
    address: "0x" + (i + 1).toString(16).padStart(40, "0")
  }));
  let calls = 0;
  await assert.rejects(() => fetchVTokenLogsInBatches({
    markets, fromBlock: "0x100", toBlock: "0x2f3",
    topics: ["0x1", "0x2", "0x3", "0x4", "0x5"],
    rpcCall: async () => {
      calls++;
      if (calls === 2) throw new Error("archive RPC unavailable");
      return [];
    }
  }), /archive RPC unavailable/);
  assert.equal(calls, 2);
});

test("rejects market batches larger than the tested provider limit", async () => {
  await assert.rejects(() => fetchVTokenLogsInBatches({
    markets: [{ address: "0x" + "1".repeat(40) }],
    fromBlock: "0x1", toBlock: "0x2",
    topics: ["0x1", "0x2", "0x3", "0x4", "0x5"],
    batchSize: 11,
    rpcCall: async () => []
  }), /between 1 and 10/);
});
