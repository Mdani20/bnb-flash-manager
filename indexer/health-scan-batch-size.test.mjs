import test from "node:test";
import assert from "node:assert/strict";
import { resolveHealthScanBatchSize } from "./worker.js";

test("scheduled health scan defaults to a conservative batch of 10", () => {
  assert.equal(resolveHealthScanBatchSize({}), 10);
});

test("scheduled health scan accepts configured batches within the hard cap", () => {
  assert.equal(resolveHealthScanBatchSize({ HEALTH_SCAN_BATCH_SIZE: "7" }), 7);
  assert.equal(resolveHealthScanBatchSize({ HEALTH_SCAN_BATCH_SIZE: "25" }), 25);
});

test("scheduled health scan clamps invalid and excessive configuration safely", () => {
  assert.equal(resolveHealthScanBatchSize({ HEALTH_SCAN_BATCH_SIZE: "1000" }), 25);
  assert.equal(resolveHealthScanBatchSize({ HEALTH_SCAN_BATCH_SIZE: "0" }), 1);
  assert.equal(resolveHealthScanBatchSize({ HEALTH_SCAN_BATCH_SIZE: "bad" }), 10);
});
