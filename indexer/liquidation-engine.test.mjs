import test from "node:test";
import assert from "node:assert/strict";
import { calculateLiquidationPair, simulateNetProfit } from "./liquidation-engine.js";

test("simulation computes gas and net profit using integer arithmetic", () => {
  const result = simulateNetProfit({
    grossRevenueRaw: "1000000",
    repayValueRaw: "700000",
    flashFeeRaw: "10000",
    gasLimit: "100",
    maxFeePerGasRaw: "100",
    swapFeeRaw: "5000",
    slippageRaw: "5000",
    minimumProfitRaw: "100000"
  });
  assert.equal(result.gasCostRaw, "10000");
  assert.equal(result.netProfitRaw, "270000");
  assert.equal(result.eligible, true);
});

test("simulation rejects a negative or below-threshold result", () => {
  const result = simulateNetProfit({
    grossRevenueRaw: "100",
    repayValueRaw: "90",
    flashFeeRaw: "5",
    gasLimit: "1",
    maxFeePerGasRaw: "10",
    minimumProfitRaw: "1"
  });
  assert.equal(result.netProfitRaw, "-5");
  assert.equal(result.eligible, false);
});

test("liquidation calculation uses close factor and flags insufficient collateral", async () => {
  const rpc = async (_method, params) => {
    assert.equal(params[1], "0x123");
    const repayRaw = BigInt("0x" + params[0].data.slice(-64));
    const seized = repayRaw * 75n / 500n;
    // ABI: error=0, gross seized vTokens proportional to repay.
    return "0x" + "0".repeat(64) + seized.toString(16).padStart(64, "0");
  };
  const result = await calculateLiquidationPair({
    rpc,
    comptroller: "0x1111111111111111111111111111111111111111",
    borrowedMarket: "0x2222222222222222222222222222222222222222",
    collateralMarket: "0x3333333333333333333333333333333333333333",
    debtRaw: "1000",
    closeFactorMantissa: "500000000000000000",
    collateralVTokenBalanceRaw: "50",
    seizeTokensSelector: "0x12345678",
    blockTag: "0x123"
  });
  assert.equal(result.maxRepayRaw, "500");
  assert.equal(result.executableRepayRaw, "339");
  assert.equal(result.grossSeizeTokensRaw, "50");
  assert.equal(result.collateralLimited, true);
  assert.equal(result.eligibleForFurtherChecks, true);
});
