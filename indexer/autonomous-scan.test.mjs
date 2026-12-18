import test from "node:test";
import assert from "node:assert/strict";
import { getNextHealthScanWindow } from "./autonomous-scan.js";

test("returns an empty window when no indexed accounts exist", () => {
  assert.deepEqual(getNextHealthScanWindow({ total: 0 }), { offset: 0, limit: 0, nextOffset: 0 });
});

test("scans candidates in bounded round-robin batches", () => {
  assert.deepEqual(getNextHealthScanWindow({ total: 60, offset: 0, batchSize: 25 }), {
    offset: 0, limit: 25, nextOffset: 25
  });
  assert.deepEqual(getNextHealthScanWindow({ total: 60, offset: 50, batchSize: 25 }), {
    offset: 50, limit: 10, nextOffset: 0
  });
});

test("normalizes stale offsets when candidate count shrinks", () => {
  assert.deepEqual(getNextHealthScanWindow({ total: 12, offset: 25, batchSize: 5 }), {
    offset: 1, limit: 5, nextOffset: 6
  });
});

test("rejects unsafe scan limits", () => {
  assert.throws(() => getNextHealthScanWindow({ total: 1, batchSize: 101 }), /batchSize/);
});
