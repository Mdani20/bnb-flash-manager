import test from "node:test";
import assert from "node:assert/strict";
import { inspectPinnedHarnessCompatibility } from "../scripts/venus-fork-candidate-support.mjs";

const supported = {
  borrower: "0xf37a8fad82771ee2c27b698163646cb99e228ca9",
  debtMarket: "0xfd5840cd36d94d7229439859c0112a4185bc0255",
  debtUnderlying: "0x55d398326f99059ff775485246999027b3197955",
  collateralMarket: "0x95c78222b3d6e262426483d42cfa53685a67ab9d",
  collateralUnderlying: "0xe9e7cea3dedca5984780bafc599bd69add087d56",
  swapPath: [
    "0xe9e7cea3dedca5984780bafc599bd69add087d56",
    "0x55d398326f99059ff775485246999027b3197955"
  ]
};

test("pinned harness compatibility accepts only its exact tuple and path", () => {
  assert.deepEqual(inspectPinnedHarnessCompatibility(supported), { supported: true, reasons: [] });
});

test("pinned harness compatibility reports all mismatches for the current live candidate", () => {
  const candidate = {
    ...supported,
    borrower: "0xef269ec6e0d9f55075319afea0f3c53114a3e725",
    debtMarket: "0xc4ef4229fec74ccfe17b2bdef7715fac740ba0ba",
    debtUnderlying: "0xc5f0f7b66764f6ec8c8dff7ba683102295e16409",
    collateralMarket: "0xb248a295732e0225acd3337607cc01068e3b9c10",
    collateralUnderlying: "0x1d2f0da169ceb9fc7b3144628db156f3f6c60dbe",
    swapPath: [
      "0x1d2f0da169ceb9fc7b3144628db156f3f6c60dbe",
      "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c",
      "0xc5f0f7b66764f6ec8c8dff7ba683102295e16409"
    ]
  };
  const result = inspectPinnedHarnessCompatibility(candidate);
  assert.equal(result.supported, false);
  assert.deepEqual(result.reasons, [
    "borrower_not_supported_by_pinned_harness",
    "debt_market_not_supported_by_pinned_harness",
    "debt_token_not_supported_by_pinned_harness",
    "collateral_market_not_supported_by_pinned_harness",
    "collateral_token_not_supported_by_pinned_harness",
    "swap_path_not_supported_by_pinned_harness"
  ]);
});
