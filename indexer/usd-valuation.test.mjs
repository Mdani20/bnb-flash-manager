import test from "node:test";
import assert from "node:assert/strict";
import { amountToUsdWad, WAD } from "./usd-valuation.mjs";

test("values 18-decimal assets in USD wad", () => {
  assert.equal(amountToUsdWad(2n * WAD, 18, 3n * WAD), 6n * WAD);
});

test("normalizes 6-decimal stablecoins before applying oracle price", () => {
  assert.equal(amountToUsdWad(1_250_000n, 6, WAD), 1_250_000_000_000_000_000n);
});

test("normalizes zero-decimal assets", () => {
  assert.equal(amountToUsdWad(3n, 0, 2n * WAD), 6n * WAD);
});

test("rejects invalid decimals and negative values", () => {
  assert.throws(() => amountToUsdWad(1n, -1, WAD), /tokenDecimals/);
  assert.throws(() => amountToUsdWad(1n, 37, WAD), /tokenDecimals/);
  assert.throws(() => amountToUsdWad(-1n, 18, WAD), /non-negative/);
});
