-- Additive migration. Does not alter or delete existing indexer or application data.
CREATE TABLE IF NOT EXISTS alert_deliveries (
  alert_key TEXT PRIMARY KEY,
  status TEXT NOT NULL CHECK (status IN ('sending', 'sent', 'failed')),
  claim_token TEXT NOT NULL,
  lease_until TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 1 CHECK (attempts >= 1),
  last_error TEXT,
  sent_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_alert_deliveries_status_lease
  ON alert_deliveries(status, lease_until);
