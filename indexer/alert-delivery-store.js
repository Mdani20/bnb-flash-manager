/**
 * D1-backed alert idempotency with an expiring delivery lease.
 * A sent alert is immutable; failed or expired in-flight alerts can be retried.
 * Callers must use a unique, deterministic alertKey for the opportunity identity.
 */
function validateInput({ alertKey, claimToken, now, leaseSeconds }) {
  if (typeof alertKey !== "string" || !alertKey.trim() || alertKey.length > 512) {
    throw new TypeError("alertKey must be a non-empty string of at most 512 characters");
  }
  if (typeof claimToken !== "string" || !claimToken.trim() || claimToken.length > 256) {
    throw new TypeError("claimToken must be a non-empty string of at most 256 characters");
  }
  if (typeof now !== "string" || !Number.isFinite(Date.parse(now))) {
    throw new TypeError("now must be a valid ISO timestamp");
  }
  if (!Number.isInteger(leaseSeconds) || leaseSeconds < 1 || leaseSeconds > 3600) {
    throw new TypeError("leaseSeconds must be an integer from 1 to 3600");
  }
}

export async function claimAlertDelivery(db, input) {
  const { alertKey, claimToken, now, leaseSeconds } = input || {};
  validateInput({ alertKey, claimToken, now, leaseSeconds });
  const leaseUntil = new Date(Date.parse(now) + leaseSeconds * 1000).toISOString();
  const result = await db.prepare(
    "INSERT INTO alert_deliveries " +
    "(alert_key,status,claim_token,lease_until,attempts,last_error,sent_at,created_at,updated_at) " +
    "VALUES(?, 'sending', ?, ?, 1, NULL, NULL, ?, ?) " +
    "ON CONFLICT(alert_key) DO UPDATE SET " +
    "status='sending', claim_token=excluded.claim_token, lease_until=excluded.lease_until, " +
    "attempts=alert_deliveries.attempts+1, last_error=NULL, updated_at=excluded.updated_at " +
    "WHERE alert_deliveries.status='failed' OR " +
    "(alert_deliveries.status='sending' AND alert_deliveries.lease_until <= excluded.created_at)"
  ).bind(alertKey, claimToken, leaseUntil, now, now).run();

  const claimed = Number(result?.meta?.changes || 0) > 0;
  if (!claimed) return { claimed: false, reason: "already_sent_or_claimed" };
  const row = await db.prepare(
    "SELECT attempts FROM alert_deliveries WHERE alert_key=? AND claim_token=?"
  ).bind(alertKey, claimToken).first();
  return { claimed: true, attempts: Number(row?.attempts || 1), leaseUntil };
}

export async function markAlertDeliverySent(db, { alertKey, claimToken, now }) {
  if (!alertKey || !claimToken || !now || !Number.isFinite(Date.parse(now))) {
    throw new TypeError("alertKey, claimToken and a valid now timestamp are required");
  }
  const result = await db.prepare(
    "UPDATE alert_deliveries SET status='sent', sent_at=?, lease_until=?, updated_at=?, last_error=NULL " +
    "WHERE alert_key=? AND claim_token=? AND status='sending'"
  ).bind(now, now, now, alertKey, claimToken).run();
  return Number(result?.meta?.changes || 0) > 0;
}

export async function markAlertDeliveryFailed(db, { alertKey, claimToken, now, error }) {
  if (!alertKey || !claimToken || !now || !Number.isFinite(Date.parse(now))) {
    throw new TypeError("alertKey, claimToken and a valid now timestamp are required");
  }
  const safeError = String(error || "delivery_failed").slice(0, 240);
  const result = await db.prepare(
    "UPDATE alert_deliveries SET status='failed', lease_until=?, updated_at=?, last_error=? " +
    "WHERE alert_key=? AND claim_token=? AND status='sending'"
  ).bind(now, now, safeError, alertKey, claimToken).run();
  return Number(result?.meta?.changes || 0) > 0;
}
