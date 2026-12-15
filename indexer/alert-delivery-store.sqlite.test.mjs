import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import {
  claimAlertDelivery,
  markAlertDeliverySent,
  markAlertDeliveryFailed
} from "./alert-delivery-store.js";

function createSqliteD1() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(`
    CREATE TABLE members (
      id INTEGER PRIMARY KEY,
      label TEXT NOT NULL
    );
    INSERT INTO members(label) VALUES ('preserve-existing-row');
  `);
  const migration = readFileSync(
    new URL("./migrations/0002_alert_deliveries.sql", import.meta.url),
    "utf8"
  );
  sqlite.exec(migration);
  // D1 migrations must remain safe to re-apply in a fresh test database.
  sqlite.exec(migration);

  const db = {
    sqlite,
    prepare(sql) {
      return {
        bind(...args) {
          return {
            run() {
              const result = sqlite.prepare(sql).run(...args);
              return { meta: { changes: Number(result.changes) } };
            },
            first() {
              return sqlite.prepare(sql).get(...args) ?? null;
            }
          };
        }
      };
    }
  };
  return db;
}

const base = {
  alertKey: "56:0xabc:USDT:123456",
  now: "2026-12-15T12:00:00.000Z",
  leaseSeconds: 60
};

test("real SQLite migration is additive and idempotent", () => {
  const db = createSqliteD1();
  try {
    const row = db.sqlite.prepare("SELECT label FROM members WHERE id=1").get();
    assert.equal(row.label, "preserve-existing-row");
    const table = db.sqlite.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name='alert_deliveries'"
    ).get();
    assert.equal(table.name, "alert_deliveries");
  } finally {
    db.sqlite.close();
  }
});

test("real SQLite atomically allows one claim and blocks a duplicate", async () => {
  const db = createSqliteD1();
  try {
    const first = await claimAlertDelivery(db, { ...base, claimToken: "claim-a" });
    const second = await claimAlertDelivery(db, { ...base, claimToken: "claim-b" });
    assert.equal(first.claimed, true);
    assert.equal(first.attempts, 1);
    assert.deepEqual(second, { claimed: false, reason: "already_sent_or_claimed" });
  } finally {
    db.sqlite.close();
  }
});

test("real SQLite retries failed deliveries and preserves attempt count", async () => {
  const db = createSqliteD1();
  try {
    await claimAlertDelivery(db, { ...base, claimToken: "claim-a" });
    assert.equal(await markAlertDeliveryFailed(db, {
      alertKey: base.alertKey,
      claimToken: "claim-a",
      now: base.now,
      error: "Telegram 503"
    }), true);
    const retry = await claimAlertDelivery(db, {
      ...base,
      claimToken: "claim-b",
      now: "2026-12-15T12:00:05.000Z"
    });
    assert.equal(retry.claimed, true);
    assert.equal(retry.attempts, 2);
  } finally {
    db.sqlite.close();
  }
});

test("real SQLite reclaims an expired lease and rejects stale-owner updates", async () => {
  const db = createSqliteD1();
  try {
    await claimAlertDelivery(db, { ...base, claimToken: "claim-a" });
    const reclaimed = await claimAlertDelivery(db, {
      ...base,
      claimToken: "claim-b",
      now: "2026-12-15T12:01:00.000Z"
    });
    assert.equal(reclaimed.claimed, true);
    assert.equal(reclaimed.attempts, 2);
    assert.equal(await markAlertDeliverySent(db, {
      alertKey: base.alertKey,
      claimToken: "claim-a",
      now: "2026-12-15T12:01:01.000Z"
    }), false);
    assert.equal(await markAlertDeliveryFailed(db, {
      alertKey: base.alertKey,
      claimToken: "claim-a",
      now: "2026-12-15T12:01:01.000Z",
      error: "late failure"
    }), false);
  } finally {
    db.sqlite.close();
  }
});

test("real SQLite makes sent alerts immutable", async () => {
  const db = createSqliteD1();
  try {
    await claimAlertDelivery(db, { ...base, claimToken: "claim-a" });
    assert.equal(await markAlertDeliverySent(db, {
      alertKey: base.alertKey,
      claimToken: "claim-a",
      now: base.now
    }), true);
    const again = await claimAlertDelivery(db, {
      ...base,
      claimToken: "claim-b",
      now: "2026-12-15T12:05:00.000Z"
    });
    assert.equal(again.claimed, false);
    const row = db.sqlite.prepare(
      "SELECT status, attempts FROM alert_deliveries WHERE alert_key=?"
    ).get(base.alertKey);
    assert.equal(row.status, "sent");
    assert.equal(row.attempts, 1);
  } finally {
    db.sqlite.close();
  }
});
