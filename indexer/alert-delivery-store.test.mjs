import test from "node:test";
import assert from "node:assert/strict";
import {
  claimAlertDelivery, markAlertDeliverySent, markAlertDeliveryFailed
} from "./alert-delivery-store.js";

function fakeD1() {
  const rows = new Map();
  return {
    rows,
    prepare(sql) {
      return {
        bind(...args) {
          return {
            async run() {
              if (sql.startsWith("INSERT INTO alert_deliveries")) {
                const [key, token, leaseUntil, now] = args;
                const current = rows.get(key);
                if (current?.status === "sent") return { meta: { changes: 0 } };
                if (current?.status === "sending" && current.leaseUntil > now) {
                  return { meta: { changes: 0 } };
                }
                rows.set(key, {
                  status: "sending", token, leaseUntil,
                  attempts: (current?.attempts || 0) + 1, createdAt: current?.createdAt || now
                });
                return { meta: { changes: 1 } };
              }
              if (sql.startsWith("UPDATE alert_deliveries SET status='sent'")) {
                const [now, leaseUntil, updatedAt, key, token] = args;
                const row = rows.get(key);
                if (!row || row.token !== token || row.status !== "sending") return { meta: { changes: 0 } };
                Object.assign(row, { status: "sent", sentAt: now, leaseUntil, updatedAt });
                return { meta: { changes: 1 } };
              }
              if (sql.startsWith("UPDATE alert_deliveries SET status='failed'")) {
                const [leaseUntil, updatedAt, error, key, token] = args;
                const row = rows.get(key);
                if (!row || row.token !== token || row.status !== "sending") return { meta: { changes: 0 } };
                Object.assign(row, { status: "failed", leaseUntil, updatedAt, error });
                return { meta: { changes: 1 } };
              }
              throw new Error("Unexpected SQL in fake D1: " + sql);
            },
            async first() {
              const [key, token] = args;
              const row = rows.get(key);
              return row?.token === token ? { attempts: row.attempts } : null;
            }
          };
        }
      };
    }
  };
}

const base = {
  alertKey: "56:0xabc:USDT:123456",
  now: "2026-12-15T12:00:00.000Z",
  leaseSeconds: 60
};

test("claims a new alert once and blocks a concurrent duplicate", async () => {
  const db = fakeD1();
  const first = await claimAlertDelivery(db, { ...base, claimToken: "claim-a" });
  const second = await claimAlertDelivery(db, { ...base, claimToken: "claim-b" });
  assert.equal(first.claimed, true);
  assert.equal(first.attempts, 1);
  assert.deepEqual(second, { claimed: false, reason: "already_sent_or_claimed" });
});

test("sent alerts cannot be claimed again", async () => {
  const db = fakeD1();
  await claimAlertDelivery(db, { ...base, claimToken: "claim-a" });
  assert.equal(await markAlertDeliverySent(db, {
    alertKey: base.alertKey, claimToken: "claim-a", now: base.now
  }), true);
  const again = await claimAlertDelivery(db, {
    ...base, claimToken: "claim-b", now: "2026-12-15T12:05:00.000Z"
  });
  assert.equal(again.claimed, false);
  assert.equal(db.rows.get(base.alertKey).status, "sent");
});

test("failed delivery can be retried without losing attempt history", async () => {
  const db = fakeD1();
  await claimAlertDelivery(db, { ...base, claimToken: "claim-a" });
  assert.equal(await markAlertDeliveryFailed(db, {
    alertKey: base.alertKey, claimToken: "claim-a", now: base.now, error: "Telegram 503"
  }), true);
  const retry = await claimAlertDelivery(db, {
    ...base, claimToken: "claim-b", now: "2026-12-15T12:00:05.000Z"
  });
  assert.equal(retry.claimed, true);
  assert.equal(retry.attempts, 2);
});

test("expired in-flight lease can be reclaimed; stale owner cannot mark sent", async () => {
  const db = fakeD1();
  await claimAlertDelivery(db, { ...base, claimToken: "claim-a" });
  const reclaimed = await claimAlertDelivery(db, {
    ...base, claimToken: "claim-b", now: "2026-12-15T12:02:00.000Z"
  });
  assert.equal(reclaimed.claimed, true);
  assert.equal(reclaimed.attempts, 2);
  assert.equal(await markAlertDeliverySent(db, {
    alertKey: base.alertKey, claimToken: "claim-a", now: "2026-12-15T12:02:01.000Z"
  }), false);
});

test("rejects malformed claim parameters", async () => {
  await assert.rejects(
    claimAlertDelivery(fakeD1(), { ...base, claimToken: "", leaseSeconds: 0 }),
    /claimToken/
  );
});
