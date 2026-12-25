import test from "node:test";
import assert from "node:assert/strict";
import { classifyRpcFailure } from "./rpc-provider-errors.mjs";

test("classifies EVM reverts as call outcomes rather than provider failures", () => {
  assert.equal(classifyRpcFailure("eth_call", "execution reverted: 0x"), "execution_revert");
  assert.notEqual(classifyRpcFailure("eth_getLogs", "execution reverted"), "execution_revert");
});

test("classifies archive, quota, authorization and transport failures", () => {
  assert.equal(classifyRpcFailure("eth_call", "missing trie node"), "historical_state_unavailable");
  assert.equal(classifyRpcFailure("eth_getLogs", "RPC HTTP 429"), "rate_limited");
  assert.equal(classifyRpcFailure("eth_getLogs", "JSON-RPC error -32005"), "rate_limited");
  assert.equal(classifyRpcFailure("eth_call", "HTTP 403 unauthorized"), "authorization");
  assert.equal(classifyRpcFailure("eth_call", "fetch failed: ECONNRESET"), "transport_transient");
});

test("classifies malformed contract responses separately", () => {
  assert.equal(classifyRpcFailure("eth_call", "Malformed eth_call result for 0xabc selector 0x12345678"), "malformed_result");
});
