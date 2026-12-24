import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("health scans avoid rewriting unchanged same-block D1 snapshots", async () => {
  const source = await readFile(new URL("./worker.js", import.meta.url), "utf8");
  assert.match(source, /INSERT OR IGNORE INTO indexed_account_positions/);
  assert.match(source, /WHERE indexed_account_health\.block_number<>excluded\.block_number/);
  assert.match(source, /indexed_account_health\.shortfall_raw<>excluded\.shortfall_raw/);
  assert.match(source, /indexed_account_health\.health_status<>excluded\.health_status/);
  assert.doesNotMatch(source, /INSERT OR REPLACE INTO indexed_account_positions/);
});
