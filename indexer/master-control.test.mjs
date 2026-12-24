import test from "node:test";
import assert from "node:assert/strict";
import { readMasterAutomationControl } from "./worker.js";

test("master control defaults on only when the shared KV binding is present", async () => {
  const result = await readMasterAutomationControl({
    WATCHER_STATE: { async get() { return null; } }
  });
  assert.equal(result.enabled, true);
  assert.equal(result.status, "default-on");
});

test("master control pauses opportunity scans when the mobile switch is off", async () => {
  const result = await readMasterAutomationControl({
    WATCHER_STATE: { async get(key, type) {
      assert.equal(key, "venus-readonly-watcher-v1:control");
      assert.equal(type, "json");
      return { monitoringEnabled: false, updatedAt: "2026-12-24T00:00:00.000Z" };
    } }
  });
  assert.equal(result.enabled, false);
  assert.equal(result.status, "paused");
});

test("master control fails closed when the shared KV binding is missing or unreadable", async () => {
  assert.equal((await readMasterAutomationControl({})).enabled, false);
  const unreadable = await readMasterAutomationControl({
    WATCHER_STATE: { async get() { throw new Error("KV unavailable"); } }
  });
  assert.equal(unreadable.enabled, false);
  assert.equal(unreadable.status, "blocked");
});

test("master control fails closed for malformed shared state", async () => {
  const result = await readMasterAutomationControl({
    WATCHER_STATE: { async get() { return { monitoringEnabled: "false" }; } }
  });
  assert.equal(result.enabled, false);
  assert.equal(result.status, "blocked");
});
