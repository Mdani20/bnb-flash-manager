import test from "node:test";
import assert from "node:assert/strict";
import { withRpcRateLimitRetry } from "./rpc-rate-limit-retry.mjs";

test("retries bounded rate-limit responses with exponential backoff", async () => {
  let calls = 0;
  const waits = [];
  const result = await withRpcRateLimitRetry(async () => {
    calls++;
    if (calls < 3) throw new Error("RPC HTTP 429");
    return "0x38";
  }, {
    method: "eth_call",
    maxRetries: 2,
    baseDelayMs: 100,
    sleep: async ms => waits.push(ms)
  });
  assert.equal(result, "0x38");
  assert.equal(calls, 3);
  assert.deepEqual(waits, [100, 200]);
});

test("does not retry missing historical state", async () => {
  let calls = 0;
  await assert.rejects(() => withRpcRateLimitRetry(async () => {
    calls++;
    throw new Error("missing trie node");
  }, {
    method: "eth_call",
    sleep: async () => assert.fail("historical-state failures must not be retried")
  }), /missing trie node/);
  assert.equal(calls, 1);
});

test("does not retry EVM execution reverts", async () => {
  let calls = 0;
  await assert.rejects(() => withRpcRateLimitRetry(async () => {
    calls++;
    throw new Error("execution reverted");
  }, {
    method: "eth_call",
    sleep: async () => assert.fail("EVM reverts must not be retried")
  }), /execution reverted/);
  assert.equal(calls, 1);
});

test("rejects unsafe retry settings", async () => {
  await assert.rejects(() => withRpcRateLimitRetry(async () => "ok", {
    method: "eth_call",
    maxRetries: 5
  }), /maxRetries/);
});
