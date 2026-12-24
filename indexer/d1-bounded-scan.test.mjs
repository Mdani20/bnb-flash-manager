import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("scheduled scan paths use bounded candidate pages instead of full-table counts", async () => {
  const source = await readFile(new URL("./worker.js", import.meta.url), "utf8");
  const persistStart = source.indexOf("async function persistLogs");
  const persistEnd = source.indexOf("\nasync function getSafeBlock", persistStart);
  const persist = source.slice(persistStart, persistEnd);
  assert.doesNotMatch(persist, /COUNT\\s*\\(\\s*\\*\\s*\\)/i);
  assert.match(persist, /eventCountDelta/);
  assert.match(persist, /event_count=indexed_accounts\\.event_count\\+excluded\\.event_count/);
  const statusStart = source.indexOf('if (url.pathname === "/status")');
  const statusEnd = source.indexOf('if (url.pathname === "/coverage")', statusStart);
  const status = source.slice(statusStart, statusEnd);
  assert.doesNotMatch(status, /COUNT\\s*\\(\\s*\\*\\s*\\)/i);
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
