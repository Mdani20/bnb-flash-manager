import test from "node:test";
import assert from "node:assert/strict";
import { getNextHealthScanWindow } from "./autonomous-scan.js";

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


import { getNextHealthScanOffset } from "./autonomous-scan.js";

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
