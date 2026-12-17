import test from "node:test";
import assert from "node:assert/strict";
import { isTransientRpcError, isPermanentlyUnavailableRpcError, nextRpcEndpoint, createRpcRequester } from "./rpc-retry-policy.mjs";

test("HTTP 429 is transient and does not permanently disable a provider", () => {
  const error = new Error("RPC HTTP 429 from rpc.example");
  assert.equal(isTransientRpcError(error), true);
  assert.equal(isPermanentlyUnavailableRpcError(error), false);
});

test("daily quota and missing historical trie state remain permanent exclusions", () => {
  assert.equal(isPermanentlyUnavailableRpcError("daily quota exceeded"), true);
  assert.equal(isPermanentlyUnavailableRpcError("missing trie node"), true);
  assert.equal(isTransientRpcError("HTTP 503 Service Unavailable"), true);
});

test("rotates to the next available endpoint after a transient failure", () => {
  const urls = ["rpc-a", "rpc-b", "rpc-c"];
  assert.equal(nextRpcEndpoint(urls, new Set(), "rpc-a"), "rpc-b");
  assert.equal(nextRpcEndpoint(urls, new Set(["rpc-b"]), "rpc-a"), "rpc-c");
  assert.equal(nextRpcEndpoint(urls, new Set(["rpc-a", "rpc-b"]), "rpc-c"), "rpc-c");
  assert.equal(nextRpcEndpoint(urls, new Set(urls), "rpc-c"), null);
});


test("paced RPC requester fails over after HTTP 429 and honors provider cooldown", async () => {
  const seen = [];
  const rpc = createRpcRequester({
    urls: ["https://rpc-a.example", "https://rpc-b.example"],
    minIntervalMs: 0,
    maxAttempts: 4,
    fetchImpl: async url => {
      seen.push(url);
      if (url.includes("rpc-a")) {
        return { ok: false, status: 429, headers: { get: () => "0" } };
      }
      return { ok: true, json: async () => ({ result: "0x38" }) };
    }
  });
  const result = await rpc("eth_chainId", []);
  assert.equal(result, "0x38");
  assert.deepEqual(seen, ["https://rpc-a.example", "https://rpc-b.example"]);
});

test("paced RPC requester reports bounded failures without exposing endpoint credentials", async () => {
  const rpc = createRpcRequester({
    urls: ["https://user:secret@rpc-a.example"],
    minIntervalMs: 0,
    maxAttempts: 1,
    fetchImpl: async () => ({ ok: false, status: 503, headers: { get: () => null } })
  });
  await assert.rejects(() => rpc("eth_getCode", []), error => {
    assert.match(error.message, /rpc-a.example/);
    assert.doesNotMatch(error.message, /secret|user/);
    return true;
  });
});


test("single archive endpoint retries transient HTTP 429 with bounded backoff", async () => {
  let calls = 0;
  const rpc = createRpcRequester({
    urls: ["https://archive.example"],
    minIntervalMs: 0,
    maxAttempts: 4,
    rateLimitBaseMs: 0,
    rateLimitMaxMs: 0,
    fetchImpl: async () => {
      calls++;
      if (calls < 3) return { ok: false, status: 429, headers: { get: () => "0" } };
      return { ok: true, json: async () => ({ result: "0x38" }) };
    }
  });
  assert.equal(await rpc("eth_chainId", []), "0x38");
  assert.equal(calls, 3);
});
