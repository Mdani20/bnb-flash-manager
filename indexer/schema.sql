CREATE TABLE IF NOT EXISTS indexer_state (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS indexed_markets (
  address TEXT PRIMARY KEY,
  symbol TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS indexed_accounts (
  address TEXT PRIMARY KEY,
  first_seen_block INTEGER NOT NULL,
  last_seen_block INTEGER NOT NULL,
  event_count INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS indexed_events (
  tx_hash TEXT NOT NULL,
  log_index INTEGER NOT NULL,
  block_number INTEGER NOT NULL,
  market_address TEXT NOT NULL,
  market_symbol TEXT NOT NULL,
  event_name TEXT NOT NULL,
  account_address TEXT NOT NULL,
  PRIMARY KEY(tx_hash, log_index)
);

CREATE INDEX IF NOT EXISTS idx_events_account ON indexed_events(account_address);
CREATE INDEX IF NOT EXISTS idx_events_block ON indexed_events(block_number);
CREATE INDEX IF NOT EXISTS idx_accounts_last_seen ON indexed_accounts(last_seen_block);

CREATE TABLE IF NOT EXISTS indexed_account_health (
  address TEXT PRIMARY KEY,
  block_number INTEGER NOT NULL,
  error_code TEXT NOT NULL,
  liquidity_raw TEXT NOT NULL,
  shortfall_raw TEXT NOT NULL,
  health_status TEXT NOT NULL,
  scanned_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_account_health_status
  ON indexed_account_health(health_status, block_number);


-- Same-block accrued position snapshots. Separate from event-derived accounts:
-- an event participant is not assumed to be a borrower or a liquidatable account.
CREATE TABLE IF NOT EXISTS indexed_account_positions (
  address TEXT NOT NULL,
  block_number INTEGER NOT NULL,
  debt_market_count INTEGER NOT NULL,
  collateral_market_count INTEGER NOT NULL,
  positions_json TEXT NOT NULL,
  scanned_at TEXT NOT NULL,
  PRIMARY KEY(address, block_number)
);

CREATE INDEX IF NOT EXISTS idx_account_positions_debt_block
  ON indexed_account_positions(block_number, debt_market_count);

-- Additive, append-only snapshots from the autonomous read-only opportunity scanner.
-- Existing event, account, position, health and membership history is not modified.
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
