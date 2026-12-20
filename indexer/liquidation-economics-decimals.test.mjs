import test from "node:test";
import assert from "node:assert/strict";
import {
  calculateOpportunityEconomics,
  simulateNetProfit
} from "./liquidation-engine.js";

const WAD = 10n ** 18n;
const blockTag = "0x123456";

function economicsForDecimals(debtDecimals, collateralDecimals) {
  const debtScale = 10n ** BigInt(debtDecimals);
  const collateralScale = 10n ** BigInt(collateralDecimals);
  const borrowedPrice = 2n * 10n ** BigInt(36 - debtDecimals);
  const collateralPrice = 3n * 10n ** BigInt(36 - collateralDecimals);

  return calculateOpportunityEconomics({
    blockTag,
    pairBlockTag: blockTag,
    priceBlockTag: blockTag,
    exchangeRateBlockTag: blockTag,
    repayAmountRaw: (10n * debtScale).toString(),
    liquidatorSeizeTokensRaw: (10n * collateralScale).toString(),
    borrowedPriceMantissa: borrowedPrice.toString(),
    collateralPriceMantissa: collateralPrice.toString(),
    collateralExchangeRateMantissa: WAD.toString(),
    flashFeeUsdWad: WAD.toString(),
    gasCostUsdWad: (2n * WAD).toString(),
    swapFeeUsdWad: (WAD / 2n).toString(),
    slippageUsdWad: (WAD / 2n).toString(),
    minimumProfitUsdWad: (5n * WAD).toString()
  });
}

test("USD-WAD accounting is invariant across 6, 8 and 18 decimal tokens", () => {
  for (const debtDecimals of [6, 8, 18]) {
    for (const collateralDecimals of [6, 8, 18]) {
      const result = economicsForDecimals(debtDecimals, collateralDecimals);
      assert.equal(result.repayValueUsdWad, (20n * WAD).toString(),
        `debt decimals=${debtDecimals}, collateral decimals=${collateralDecimals}`);
      assert.equal(result.grossRevenueUsdWad, (30n * WAD).toString(),
        `debt decimals=${debtDecimals}, collateral decimals=${collateralDecimals}`);
      assert.equal(result.netProfitUsdWad, (6n * WAD).toString());
      assert.equal(result.eligibleForFurtherChecks, true);
    }
  }
});

test("rejects mixed-block economics instead of combining stale quotes", () => {
  assert.throws(() => calculateOpportunityEconomics({
    blockTag,
    pairBlockTag: blockTag,
    priceBlockTag: "0x123457",
    exchangeRateBlockTag: blockTag,
    repayAmountRaw: "1",
    liquidatorSeizeTokensRaw: "1",
    borrowedPriceMantissa: "1",
    collateralPriceMantissa: "1",
    collateralExchangeRateMantissa: WAD.toString(),
    flashFeeUsdWad: "0",
    gasCostUsdWad: "0",
    swapFeeUsdWad: "0",
    slippageUsdWad: "0"
  }), /same pinned block/);
});

test("requires every execution cost to be explicitly supplied", () => {
  const args = {
    blockTag,
    pairBlockTag: blockTag,
    priceBlockTag: blockTag,
    exchangeRateBlockTag: blockTag,
    repayAmountRaw: "1",
    liquidatorSeizeTokensRaw: "1",
    borrowedPriceMantissa: WAD.toString(),
    collateralPriceMantissa: WAD.toString(),
    collateralExchangeRateMantissa: WAD.toString(),
    flashFeeUsdWad: "0",
    gasCostUsdWad: "0",
    slippageUsdWad: "0"
  };
  assert.throws(() => calculateOpportunityEconomics(args), /must all be supplied explicitly/);
});

test("rejects negative economics inputs and zero oracle prices", () => {
  const base = {
    blockTag,
    pairBlockTag: blockTag,
    priceBlockTag: blockTag,
    exchangeRateBlockTag: blockTag,
    repayAmountRaw: "1",
    liquidatorSeizeTokensRaw: "1",
    borrowedPriceMantissa: WAD.toString(),
    collateralPriceMantissa: WAD.toString(),
    collateralExchangeRateMantissa: WAD.toString(),
    flashFeeUsdWad: "0",
    gasCostUsdWad: "0",
    swapFeeUsdWad: "0",
    slippageUsdWad: "0"
  };
  assert.throws(() => calculateOpportunityEconomics({ ...base, gasCostUsdWad: "-1" }), /cannot be negative/);
  assert.throws(() => calculateOpportunityEconomics({ ...base, borrowedPriceMantissa: "0" }), /must be positive/);
});

test("integer profit simulation preserves large values and excludes non-positive profit", () => {
  const huge = 10n ** 30n;
  const profitable = simulateNetProfit({
    grossRevenueRaw: (huge + 100n).toString(),
    repayValueRaw: huge.toString(),
    flashFeeRaw: "10",
    gasLimit: "2",
    maxFeePerGasRaw: "5",
    swapFeeRaw: "20",
    slippageRaw: "10",
    minimumProfitRaw: "50"
  });
  assert.equal(profitable.gasCostRaw, "10");
  assert.equal(profitable.netProfitRaw, "50");
  assert.equal(profitable.eligible, true);

  const unprofitable = simulateNetProfit({
    grossRevenueRaw: "99",
    repayValueRaw: "100",
    flashFeeRaw: "0",
    gasLimit: "0",
    maxFeePerGasRaw: "0",
    minimumProfitRaw: "0"
  });
  assert.equal(unprofitable.netProfitRaw, "-1");
  assert.equal(unprofitable.eligible, false);
});
