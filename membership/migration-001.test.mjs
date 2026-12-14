import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const migration = await readFile(new URL("./migration-001-payment-intents.sql", import.meta.url), "utf8");

test("payment intent migration is additive and idempotent", () => {
  assert.match(migration, /CREATE TABLE IF NOT EXISTS payment_intents/i);
  assert.match(migration, /CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_intents_tx_hash/i);
  assert.match(migration, /INSERT OR IGNORE INTO membership_plans/i);
  assert.doesNotMatch(migration, /\bUPDATE\s+membership_plans\b/i);
  assert.doesNotMatch(migration, /\bDELETE\s+FROM\s+membership_plans\b/i);
  assert.doesNotMatch(migration, /\bDROP\s+TABLE\b/i);
});

test("initial plan defaults are applied only when a plan row is missing", () => {
  assert.match(migration, /\('basic',\s*'Basic',\s*'2',\s*30,\s*1\)/i);
  assert.match(migration, /\('pro',\s*'Pro',\s*'5',\s*30,\s*0\)/i);
  assert.match(migration, /\('contributor',\s*'Contributor',\s*'10',\s*30,\s*0\)/i);
});
