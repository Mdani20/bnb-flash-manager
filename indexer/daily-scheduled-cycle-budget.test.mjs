import test from "node:test";
import assert from "node:assert/strict";
import { resolveDailyScheduledCycleLimit } from "./worker.js";
import { readFile } from "node:fs/promises";

test("scheduled cycle budget defaults to a conservative daily cap", () => {
  assert.equal(resolveDailyScheduledCycleLimit({}), 12);
});

test("scheduled cycle budget accepts configured limits and clamps them", () => {
  assert.equal(resolveDailyScheduledCycleLimit({ DAILY_SCHEDULED_CYCLE_LIMIT: "6" }), 6);
  assert.equal(resolveDailyScheduledCycleLimit({ DAILY_SCHEDULED_CYCLE_LIMIT: "24" }), 24);
  assert.equal(resolveDailyScheduledCycleLimit({ DAILY_SCHEDULED_CYCLE_LIMIT: "1000" }), 24);
  assert.equal(resolveDailyScheduledCycleLimit({ DAILY_SCHEDULED_CYCLE_LIMIT: "0" }), 1);
  assert.equal(resolveDailyScheduledCycleLimit({ DAILY_SCHEDULED_CYCLE_LIMIT: "bad" }), 12);
});

test("daily budget reservation happens before any scheduled indexing or health work", async () => {
  const source = await readFile(new URL("./worker.js", import.meta.url), "utf8");
  const cycle = source.slice(source.indexOf("export async function runScheduledScanCycle"));
  assert.ok(cycle.indexOf("reserveDailyScheduledCycleBudget") < cycle.indexOf("runOneChunk(env)"));
  assert.match(source, /scheduled_cycle_budget/);
  assert.match(source, /daily_cycle_budget_exhausted/);
});
