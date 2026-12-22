import test from "node:test";
import assert from "node:assert/strict";
import { getNextHealthScanWindow, getNextHealthScanOffset, mergeHealthScanCandidates } from "./autonomous-scan.js";

test("returns an empty window for an empty candidate set", () => {
  assert.deepEqual(getNextHealthScanWindow({ total: 0 }), { offset: 0, limit: 0, nextOffset: 0 });
});
test("scans bounded round-robin batches", () => {
  assert.deepEqual(getNextHealthScanWindow({ total: 60, offset: 0, batchSize: 25 }), { offset: 0, limit: 25, nextOffset: 25 });
  assert.deepEqual(getNextHealthScanWindow({ total: 60, offset: 50, batchSize: 25 }), { offset: 50, limit: 10, nextOffset: 0 });
});
test("normalizes stale offsets when the candidate set shrinks", () => {
  assert.deepEqual(getNextHealthScanWindow({ total: 12, offset: 25, batchSize: 5 }), { offset: 1, limit: 5, nextOffset: 6 });
});
test("rejects unsafe batch sizes", () => {
  assert.throws(() => getNextHealthScanWindow({ total: 1, batchSize: 101 }), /batchSize/);
});


test("health scan puts known Shortfall accounts first and removes duplicates", () => {
  const priority = ["0x" + "A".repeat(40), "0x" + "b".repeat(40)];
  const roundRobin = ["0x" + "a".repeat(40), "0x" + "c".repeat(40), "0x" + "d".repeat(40)];
  assert.deepEqual(mergeHealthScanCandidates({
    priorityAddresses: priority,
    roundRobinAddresses: roundRobin,
    batchSize: 5
  }), [
    "0x" + "a".repeat(40),
    "0x" + "b".repeat(40),
    "0x" + "c".repeat(40),
    "0x" + "d".repeat(40)
  ]);
});

test("health scan priority candidates stay within the configured batch size", () => {
  const priority = Array.from({ length: 4 }, (_, i) => "0x" + String(i + 1).padStart(40, "0"));
  const roundRobin = ["0x" + "f".repeat(40), "0x" + "e".repeat(40)];
  assert.equal(mergeHealthScanCandidates({ priorityAddresses: priority, roundRobinAddresses: roundRobin, batchSize: 5 }).length, 5);
});

test("health scan rejects malformed prioritized account addresses", () => {
  assert.throws(() => mergeHealthScanCandidates({ priorityAddresses: ["not-an-address"] }), /address is invalid/);
});

test("health scan checkpoint advances only when every account evaluation succeeds", () => {
  const window = { offset: 40, limit: 40, nextOffset: 80 };
  assert.equal(getNextHealthScanOffset({ window, rpcErrors: 0 }), 80);
  assert.equal(getNextHealthScanOffset({ window, rpcErrors: 1 }), 40);
  assert.equal(getNextHealthScanOffset({ window, rpcErrors: 17 }), 40);
});

test("health scan checkpoint rejects invalid error counts and windows", () => {
  assert.throws(() => getNextHealthScanOffset({ window: { offset: -1, nextOffset: 2 } }), /window/);
  assert.throws(() => getNextHealthScanOffset({ window: { offset: 0, nextOffset: 2 }, rpcErrors: -1 }), /rpcErrors/);
});
