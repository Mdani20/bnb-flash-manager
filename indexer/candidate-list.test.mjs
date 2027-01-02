import test from "node:test";
import assert from "node:assert/strict";
import { parseCandidateList } from "./candidate-list.mjs";

const address = n => "0x" + n.toString(16).padStart(40, "0");

test("accepts and preserves a deduplicated interleaved list of 45 candidates", () => {
  const values = Array.from({ length: 45 }, (_, i) => address(i + 1));
  assert.equal(parseCandidateList(JSON.stringify(values)).length, 45);
});

test("enforces the 50-candidate safety bound", () => {
  const values = Array.from({ length: 51 }, (_, i) => address(i + 1));
  assert.throws(() => parseCandidateList(JSON.stringify(values)), /1-50/);
});

test("rejects malformed addresses and invalid JSON", () => {
  assert.throws(() => parseCandidateList("not-json"), /valid JSON/);
  assert.throws(() => parseCandidateList(JSON.stringify(["0x1234"])), /invalid EVM address/);
});

test("deduplicates addresses case-insensitively", () => {
  const a = address(1);
  const b = "0x" + a.slice(2).toUpperCase();
  assert.deepEqual(parseCandidateList(JSON.stringify([a, b])), [a]);
});
