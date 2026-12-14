import test from "node:test";
import assert from "node:assert/strict";
import { classifyMarketRow, sanitizeMarketRow } from "./market-data-quality.js";

const address = "0x1610bc33319e9398de5f57b33a5b184c806ad217";
const base = {
  address,
  symbol: "DOT",
  borrowerCount: 0,
  totalBorrows: 12.5,
  totalSupplyUnderlying: 120,
  liquidity: 100
};

test("keeps plausible legacy metrics visible but explicitly unverified", () => {
  const result = classifyMarketRow(base);
  assert.equal(result.status, "legacy_unverified");
  assert.match(result.reason, /pinned block/);
});

test("quarantines absurd legacy DOT and XVS metrics from public API output", () => {
  const dot = sanitizeMarketRow({
    ...base,
    totalSupplyUnderlying: 2.192445777678662e149,
    liquidity: 2.046784429433928e159
  });
  assert.equal(dot.dataQuality, "invalid");
  assert.equal(dot.totalSupplyUnderlying, null);
  assert.equal(dot.liquidity, null);
  assert.equal(dot.totalBorrows, null);
});

test("marks UNKNOWN and all-zero placeholders unverified and hides their metrics", () => {
  const result = sanitizeMarketRow({
    ...base,
    symbol: "UNKNOWN",
    totalBorrows: 0,
    totalSupplyUnderlying: 0,
    liquidity: 0
  });
  assert.equal(result.dataQuality, "unverified");
  assert.equal(result.totalBorrows, null);
  assert.equal(result.totalSupplyUnderlying, null);
  assert.equal(result.liquidity, null);
});

test("rejects negative, non-finite, oversized metrics and invalid borrower counts", () => {
  assert.equal(classifyMarketRow({ ...base, totalBorrows: -1 }).status, "invalid");
  assert.equal(classifyMarketRow({ ...base, totalBorrows: Infinity }).status, "invalid");
  assert.equal(classifyMarketRow({ ...base, liquidity: 1e16 }).status, "invalid");
  assert.equal(classifyMarketRow({ ...base, borrowerCount: -1 }).status, "invalid");
});

test("normalizes snake_case D1 rows without converting valid values to NaN", () => {
  const result = sanitizeMarketRow({
    market_address: address,
    symbol: "DOT",
    borrower_count: 0,
    total_borrows: 12.5,
    total_supply: 120,
    liquidity: 100
  });
  assert.equal(result.dataQuality, "legacy_unverified");
  assert.equal(result.totalBorrows, 12.5);
  assert.equal(result.totalSupplyUnderlying, 120);
  assert.equal(result.liquidity, 100);
});

test("keeps missing metric fields quarantined instead of coercing null or missing values to zero", () => {
  const result = sanitizeMarketRow({
    market_address: address,
    symbol: "DOT",
    borrower_count: 0,
    total_borrows: null,
    total_supply: 120,
    liquidity: 100
  });
  assert.equal(result.dataQuality, "invalid");
  assert.equal(result.totalBorrows, null);
  assert.equal(result.totalSupplyUnderlying, null);
  assert.equal(result.liquidity, null);
});
