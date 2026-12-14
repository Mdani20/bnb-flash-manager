-- Additive referral migration. Does not alter or delete existing member/payment rows.
CREATE TABLE IF NOT EXISTS membership_referral_codes (
  wallet TEXT PRIMARY KEY,
  code TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS membership_payment_referrals (
  payment_id TEXT PRIMARY KEY,
  referred_wallet TEXT NOT NULL,
  referral_code TEXT NOT NULL,
  referrer_wallet TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS membership_referrals (
  referred_wallet TEXT PRIMARY KEY,
  referrer_wallet TEXT NOT NULL,
  referral_code TEXT NOT NULL,
  payment_id TEXT NOT NULL UNIQUE,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_membership_referrals_referrer
  ON membership_referrals(referrer_wallet, created_at);
