-- Additive membership migration. Safe to run more than once.
-- Existing members, payments, devices and plan rows are never deleted.

CREATE TABLE IF NOT EXISTS payment_intents (
  payment_id TEXT PRIMARY KEY,
  wallet TEXT NOT NULL,
  recipient_wallet TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  amount_raw TEXT NOT NULL,
  amount_usdt TEXT NOT NULL,
  duration_days INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  tx_hash TEXT,
  confirmed_at INTEGER
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_payment_intents_tx_hash
  ON payment_intents(tx_hash)
  WHERE tx_hash IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_payment_intents_wallet_status
  ON payment_intents(wallet, status, expires_at);

-- Ensure the three requested plans exist. Existing prices and durations are retained.
INSERT OR IGNORE INTO membership_plans (id, name, price_usdt, duration_days, active)
VALUES
  ('basic', 'Basic', '2', 30, 1),
  ('pro', 'Pro', '5', 30, 0),
  ('contributor', 'Contributor', '10', 30, 0);

-- Set only the initial availability flags; do not overwrite editable prices or durations.
UPDATE membership_plans
SET active = CASE WHEN id = 'basic' THEN 1 ELSE 0 END
WHERE id IN ('basic', 'pro', 'contributor');
