import test from "node:test";
import assert from "node:assert/strict";
import { rpc, fetchMarketLogs } from "./worker.js";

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


const marketsForLogs = count => Array.from({ length: count }, (_, i) => ({
  address: "0x" + (i + 1).toString(16).padStart(40, "0")
}));
const eventTopicsForLogs = ["0x1", "0x2", "0x3", "0x4", "0x5"];

test("splits a provider scan-work -32602 error by block range", async () => {
  const calls = [];
  const logs = await fetchMarketLogs({
    markets: marketsForLogs(2),
    fromBlock: 1,
    toBlock: 30000,
    topics: eventTopicsForLogs,
    batchSize: 2,
    rpc: async (_method, params) => {
      const filter = params[0];
      const from = Number(BigInt(filter.fromBlock));
      const to = Number(BigInt(filter.toBlock));
      calls.push({ from, to, addresses: filter.address.length });
      if (to - from + 1 > 15000) {
        throw new Error('eth_getLogs RPC error: {"code":-32602,"message":"Invalid params","data":"getLogs scan work too large: addresses x blocks exceeds this endpoint\'s cap"}');
      }
      return [];
    }
  });
  assert.deepEqual(logs, []);
  assert.equal(calls.length, 3);
  assert.deepEqual(calls.map(x => [x.from, x.to]), [[1, 30000], [1, 15000], [15001, 30000]]);
});

test("splits an explicit max-address -32602 error by market addresses first", async () => {
  const calls = [];
  const logs = await fetchMarketLogs({
    markets: marketsForLogs(20),
    fromBlock: 100,
    toBlock: 200,
    topics: eventTopicsForLogs,
    batchSize: 20,
    rpc: async (_method, params) => {
      const addresses = params[0].address;
      calls.push(addresses.length);
      if (addresses.length > 10) {
        throw new Error('eth_getLogs RPC error: {"code":-32602,"message":"invalid argument 0: address filter exceeds the maximum of 10 addresses per request"}');
      }
      return [];
    }
  });
  assert.deepEqual(logs, []);
  assert.deepEqual(calls, [20, 10, 10]);
});

test("does not recursively split generic invalid params or rate-limit errors", async () => {
  for (const message of ["invalid params", "rate limit exceeded", "missing trie node"]) {
    let calls = 0;
    await assert.rejects(() => fetchMarketLogs({
      markets: marketsForLogs(2),
      fromBlock: 1,
      toBlock: 30000,
      topics: eventTopicsForLogs,
      batchSize: 2,
      rpc: async () => { calls++; throw new Error(message); }
    }), new RegExp(message.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.equal(calls, 1, message + " must not trigger adaptive splitting");
  }
});
