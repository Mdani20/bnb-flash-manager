import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("scheduled scan paths use bounded candidate pages instead of full-table counts", async () => {
  const source = await readFile(new URL("./worker.js", import.meta.url), "utf8");
  const opportunityStart = source.indexOf("async function runOpportunityScan");
  const scheduledStart = source.indexOf("export async function runScheduledScanCycle");
  const scheduledEnd = source.indexOf("\n}\n", scheduledStart);
  const opportunity = source.slice(opportunityStart, source.indexOf("async function acquireScheduledCycleLock"));
  const scheduled = source.slice(scheduledStart, scheduledEnd);
  assert.doesNotMatch(opportunity, /COUNT\s*\(\s*\*\s*\)/i);
  assert.doesNotMatch(scheduled, /COUNT\s*\(\s*\*\s*\)/i);
  assert.match(opportunity, /LIMIT \? OFFSET \?/);
  assert.doesNotMatch(opportunity, /candidateWindow:\s*\{\s*total\s*,/);
  assert.match(scheduled, /LIMIT \? OFFSET \?/);
  assert.match(scheduled, /healthCandidates\.length < batchSize \? 0/);
});
