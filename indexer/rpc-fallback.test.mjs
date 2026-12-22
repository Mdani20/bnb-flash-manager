import test from "node:test";
import assert from "node:assert/strict";
import { rpc } from "./worker.js";

function response(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json", ...headers } });
}

test("RPC failover cools a 429 endpoint for subsequent calls", async () => {
  const env = {
    BSC_RPC_URLS: "https://fallback-a.example/rpc",
    BSC_RPC_URL: "https://limited-a.example/rpc"
  };
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes("limited-a")) return response({ error: { code: -32005, message: "rate limit exceeded" } }, 429);
    return response({ result: "0x38" });
  };
  const first = await rpc(env, "eth_chainId", [], { fetchImpl, sleepImpl: async () => {}, now: () => 1 });
  assert.equal(first, "0x38");
  assert.deepEqual(calls, [
    "https://limited-a.example/rpc",
    "https://fallback-a.example/rpc"
  ]);

  calls.length = 0;
  const second = await rpc(env, "eth_chainId", [], { fetchImpl, sleepImpl: async () => {}, now: () => 2 });
  assert.equal(second, "0x38");
  assert.deepEqual(calls, ["https://fallback-a.example/rpc"]);
});

test("RPC endpoint cooldown expires and allows a later retry", async () => {
  const env = {
    BSC_RPC_URLS: "https://fallback-b.example/rpc",
    BSC_RPC_URL: "https://limited-b.example/rpc"
  };
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    if (url.includes("limited-b")) return response({ error: { code: -32005, message: "rate limit exceeded" } }, 429);
    return response({ result: "0x38" });
  };
  await rpc(env, "eth_chainId", [], { fetchImpl, sleepImpl: async () => {}, now: () => 100 });
  calls.length = 0;
  await rpc(env, "eth_chainId", [], { fetchImpl, sleepImpl: async () => {}, now: () => 31_000 });
  assert.deepEqual(calls, [
    "https://limited-b.example/rpc",
    "https://fallback-b.example/rpc"
  ]);
});

test("single-endpoint RPC retains bounded retry behavior", async () => {
  const env = { BSC_RPC_URL: "https://limited-c.example/rpc" };
  let calls = 0;
  await assert.rejects(
    rpc(env, "eth_chainId", [], {
      fetchImpl: async () => {
        calls++;
        return response({ error: { code: -32005, message: "rate limit exceeded" } }, 429);
      },
      sleepImpl: async () => {},
      now: () => 50_000
    }),
    /All configured BNB RPC endpoints failed/
  );
  assert.equal(calls, 3);
});
