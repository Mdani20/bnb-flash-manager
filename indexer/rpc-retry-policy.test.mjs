import test from "node:test";
import assert from "node:assert/strict";
import { isTransientRpcError, isPermanentlyUnavailableRpcError, nextRpcEndpoint } from "./rpc-retry-policy.mjs";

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
