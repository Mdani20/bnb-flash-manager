-- Additive migration. Creates only the new opportunity snapshot table and indexes.
-- Does not alter or delete existing event, account, position, health or membership data.
CREATE TABLE IF NOT EXISTS indexed_opportunity_checks (
  id TEXT PRIMARY KEY,
  block_number INTEGER NOT NULL,
  borrower TEXT NOT NULL,
  borrowed_market TEXT NOT NULL,
  collateral_market TEXT NOT NULL,
  router TEXT NOT NULL,
  swap_path TEXT NOT NULL,
  status TEXT NOT NULL,
  net_profit_usd_wad TEXT,
  result_json TEXT NOT NULL,
  scanned_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_opportunity_checks_block_status
  ON indexed_opportunity_checks(block_number, status);

CREATE INDEX IF NOT EXISTS idx_opportunity_checks_borrower
  ON indexed_opportunity_checks(borrower, block_number);
