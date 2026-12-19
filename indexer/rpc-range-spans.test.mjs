import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_DIAGNOSTIC_SPANS, parseDiagnosticSpans } from "./rpc-range-spans.mjs";
import { terminalProviderStopReason } from "./rpc-provider-errors.mjs";

test("defaults to the original five bounded probe spans", () => {
  assert.deepEqual(parseDiagnosticSpans(""), DEFAULT_DIAGNOSTIC_SPANS);
  assert.deepEqual(parseDiagnosticSpans(undefined), DEFAULT_DIAGNOSTIC_SPANS);
});

test("accepts at most five ascending bounded spans", () => {
  assert.deepEqual(parseDiagnosticSpans("2000,5000,10000,20000,40000"), [2000,5000,10000,20000,40000]);
});

test("rejects more than five probes, unsorted or duplicate spans", () => {
  assert.throws(() => parseDiagnosticSpans("1,2,3,4,5,6"), /five/);
  assert.throws(() => parseDiagnosticSpans("2,1"), /ascending/);
  assert.throws(() => parseDiagnosticSpans("2,2"), /ascending/);
});

test("rejects zero, malformed and oversized spans", () => {
  assert.throws(() => parseDiagnosticSpans("0"), /between 1/);
  assert.throws(() => parseDiagnosticSpans("abc"), /positive integers/);
  assert.throws(() => parseDiagnosticSpans("100001"), /between 1/);
});

test("stops immediately on archive authorization, payload, and throttling errors", () => {
  assert.match(terminalProviderStopReason(401), /authorization/);
  assert.match(terminalProviderStopReason(403), /authorization/);
  assert.match(terminalProviderStopReason(413), /range size/);
  assert.match(terminalProviderStopReason(429), /throttled/);
  assert.equal(terminalProviderStopReason(500), null);
  assert.equal(terminalProviderStopReason(null), null);
  assert.match(terminalProviderStopReason(null, "rate limit exceeded"), /quota-limited/);
  assert.match(terminalProviderStopReason(null, "JSON-RPC error -32005: limit exceeded"), /quota-limited/);
  assert.match(terminalProviderStopReason(null, "archive access required"), /authorization/);
});

import { selectDiagnosticSafeBlock } from "./rpc-range-spans.mjs";

test("uses a valid finalized block within latest and deployment bounds", () => {
  assert.equal(selectDiagnosticSafeBlock({ latestBlock: 1000, finalizedBlock: 950, deploymentBlock: 100 }), 950);
});

test("falls back when finalized is unavailable or outside latest bounds", () => {
  assert.equal(selectDiagnosticSafeBlock({ latestBlock: 1000, finalizedBlock: NaN, deploymentBlock: 100 }), 970);
  assert.equal(selectDiagnosticSafeBlock({ latestBlock: 1000, finalizedBlock: 1200, deploymentBlock: 100 }), 970);
  assert.equal(selectDiagnosticSafeBlock({ latestBlock: 1000, finalizedBlock: 50, deploymentBlock: 100 }), 970);
});

test("rejects a chain head before market deployment or a fallback before deployment", () => {
  assert.throws(() => selectDiagnosticSafeBlock({ latestBlock: 50, finalizedBlock: NaN, deploymentBlock: 100 }), /before market deployment/);
  assert.throws(() => selectDiagnosticSafeBlock({ latestBlock: 110, finalizedBlock: NaN, deploymentBlock: 100, confirmationDepth: 30 }), /No safe diagnostic block/);
});

test("stops when dRPC free plan reports its 100-block range cap", () => {
  assert.match(terminalProviderStopReason(400, 'eth_getLogs HTTP 400: {"error":{"message":"ranges over 100 blocks are not supported on free plan","code":35}}'), /range size/);
});
