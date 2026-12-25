import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const checklist = readFileSync(
  new URL("../docs/VENUS_EXECUTOR_POST_DEPLOYMENT_CHECKLIST.md", import.meta.url),
  "utf8",
);

test("post-deployment checklist contains every required gate exactly once", () => {
  const ids = [...checklist.matchAll(/^- \[ \] (PD-\d{2}) —/gm)].map((match) => match[1]);
  assert.equal(ids.length, 27);
  assert.deepEqual(ids, Array.from({ length: 27 }, (_, index) => `PD-${String(index).padStart(2, "0")}`));
});

test("checklist remains preparation-only and fail-closed", () => {
  assert.match(checklist, /Status: BLOCKED — preparation only/);
  assert.match(checklist, /does not authorize deployment/);
  assert.match(checklist, /no deployed Executor/);
  assert.match(checklist, /strictly positive net profit/);
  assert.match(checklist, /same common pinned BNB block/);
  assert.match(checklist, /separate, explicit user approval/);
  assert.doesNotMatch(checklist, /^- \[x\]/im);
  assert.doesNotMatch(checklist, /--broadcast/);
});

test("checklist explicitly distinguishes Executor authorization from other Venus contracts", () => {
  assert.match(checklist, /authorizedFlashLoan\[Executor\]/);
  assert.match(checklist, /BStockLiquidator address/);
  assert.match(checklist, /Executor as the actual caller/);
});
