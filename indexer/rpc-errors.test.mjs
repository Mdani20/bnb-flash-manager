import test from "node:test";
import assert from "node:assert/strict";
import {
  isArchiveStateUnavailable,
  isTransientTransportFailure
} from "./rpc-errors.js";

test("classifies missing trie node as an archive-state capability failure", () => {
  const error = new Error('eth_getCode RPC error: {"code":-32000,"message":"missing trie node"}');
  assert.equal(isArchiveStateUnavailable(error), true);
  assert.equal(isTransientTransportFailure(error), false);
});

test("classifies pruned historical state and archive-required responses", () => {
  assert.equal(isArchiveStateUnavailable("historical state is unavailable"), true);
  assert.equal(isArchiveStateUnavailable("state pruned"), true);
  assert.equal(isArchiveStateUnavailable("archive node required"), true);
});

test("keeps transport throttling and server errors retryable", () => {
  assert.equal(isTransientTransportFailure("RPC HTTP 429"), true);
  assert.equal(isTransientTransportFailure("gateway timeout"), true);
  assert.equal(isTransientTransportFailure("ECONNRESET"), true);
  assert.equal(isArchiveStateUnavailable("RPC HTTP 429"), false);
});

test("does not misclassify ordinary RPC execution errors as archive failures", () => {
  assert.equal(isArchiveStateUnavailable("execution reverted"), false);
  assert.equal(isTransientTransportFailure("execution reverted"), false);
});
