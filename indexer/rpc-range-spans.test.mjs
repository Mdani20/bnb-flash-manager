import test from "node:test";
import assert from "node:assert/strict";
import { DEFAULT_DIAGNOSTIC_SPANS, parseDiagnosticSpans } from "./rpc-range-spans.mjs";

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
