import test from "node:test";
import assert from "node:assert/strict";
import {
  comptrollerErrorName, requiresVAIRepaymentFirst, conservativePolicyRepay
} from "./liquidation-policy-gates.js";

test("Comptroller error 17 is TOO_MUCH_REPAY", () => {
  assert.equal(comptrollerErrorName(17), "TOO_MUCH_REPAY");
  assert.equal(comptrollerErrorName(0), "NO_ERROR");
  assert.equal(comptrollerErrorName(999), "UNKNOWN_COMPTROLLER_ERROR");
});

test("VAI debt alone does not block standard liquidations when force-VAI is off", () => {
  assert.equal(requiresVAIRepaymentFirst({
    forceVAILiquidate: false, vaiDebtRaw: "500000000000000000",
    minLiquidatableVAI: "1000000000000000000000",
    borrowedMarket: "0x0000000000000000000000000000000000000001",
    vaiController: "0x0000000000000000000000000000000000000002"
  }), false);
});

test("VAI-first gate requires live force flag and threshold", () => {
  const base = {
    forceVAILiquidate: true, vaiDebtRaw: "1000000000000000000000",
    minLiquidatableVAI: "1000000000000000000000",
    borrowedMarket: "0x0000000000000000000000000000000000000001",
    vaiController: "0x0000000000000000000000000000000000000002"
  };
  assert.equal(requiresVAIRepaymentFirst(base), true);
  assert.equal(requiresVAIRepaymentFirst({ ...base, vaiDebtRaw: "1" }), false);
  assert.equal(requiresVAIRepaymentFirst({ ...base, borrowedMarket: base.vaiController }), false);
});

test("policy precheck caps accrued repay to stored close-factor bound", () => {
  assert.equal(conservativePolicyRepay({
    executableRepayRaw: "9254977",
    storedBorrowBalanceRaw: "18000000",
    closeFactorMantissa: "500000000000000000"
  }), 9000000n);
});
