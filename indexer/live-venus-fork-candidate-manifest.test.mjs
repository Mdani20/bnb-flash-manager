import test from "node:test";
import assert from "node:assert/strict";
import { buildLiveVenusForkCandidateManifest } from "./live-venus-fork-candidate-manifest.mjs";

const borrower = "0xf37a8fad82771ee2c27b698163646cb99e228ca9";
const debtMarket = "0xfd5840cd36d94d7229439859c0112a4185bc0255";
const debtToken = "0x55d398326f99059ff775485246999027b3197955";
const collateralMarket = "0x95c78222b3d6e262426483d42cfa53685a67ab9d";
const collateralToken = "0xe9e7cea3dedca5984780bafc599bd69add087d56";

function validReport() {
  return {
    status: "live_scan_complete",
    chainId: 56,
    latestBlock: 141762579,
    evaluatedAtBlock: 141762564,
    deepCandidateScreens: [{
      borrower,
      evaluatedAtBlock: 141762564,
      pairChecks: [{
        status: "pair_and_dex_quote_verified",
        debtMarket,
        debtUnderlying: debtToken,
        collateralMarket,
        collateralUnderlying: collateralToken,
        pair: {
          borrower,
          blockTag: "0x8732004",
          borrowedMarket: debtMarket,
          collateralMarket,
          executableRepayRaw: "114910824521760855",
          closeFactorMantissa: "500000000000000000",
          eligibleForFurtherChecks: true,
          forcedLiquidationEnabled: true
        },
        seizedUnderlyingRaw: "120560909640884614",
        quote: {
          status: "verified",
          chainId: 56,
          blockTag: "0x8732004",
          tokenIn: collateralToken,
          tokenOut: debtToken,
          path: [collateralToken, debtToken],
          amountInRaw: "120560909640884614",
          quotedOutputRaw: "120285988696445772",
          amountOutMinRaw: "119083128809481314"
        },
        quoteErrors: [],
        flashLoanMarketEnabled: true,
        flashLoanFeeMantissa: "0",
        flashLoanCashRaw: "48877170943339972942184888",
        flashLoanLiquiditySufficient: true,
        preGasAfterFlashFeeUsdWad: "4169003410906271",
        borrowerRestriction: { borrower, liquidator: null, allowedByThisCheck: true }
      }]
    }]
  };
}

test("manifest rejects unsupported reports and non-BNB chains", () => {
  assert.throws(() => buildLiveVenusForkCandidateManifest({ status: "running" }), /unsupported status/);
  assert.throws(() => buildLiveVenusForkCandidateManifest({ ...validReport(), chainId: 1 }), /BNB Chain/);
});

test("manifest preserves partial-scan status and error count without marking inputs actionable", () => {
  const report = validReport();
  report.status = "live_scan_partial";
  report.errors = 3;
  const result = buildLiveVenusForkCandidateManifest(report);
  assert.equal(result.sourceScanStatus, "live_scan_partial");
  assert.equal(result.sourceScanErrors, 3);
  assert.equal(result.status, "partial_live_fork_inputs_prepared_not_actionable");
  assert.equal(result.actionReady, false);
});

test("manifest preserves a candidate for fork-time liquidator-specific restriction checks", () => {
  const result = buildLiveVenusForkCandidateManifest(validReport());
  assert.equal(result.candidateCount, 1);
  assert.equal(result.actionReady, false);
  assert.equal(result.candidates[0].liquidatorRestrictionVerifiedInSourceScan, false);
  assert.ok(result.candidates[0].requiredForkChecks.some((item) => item.includes("liquidator-specific")));
});

test("manifest emits a strictly block-pinned generic pair when all required evidence exists", () => {
  const report = validReport();
  report.deepCandidateScreens[0].pairChecks[0].borrowerRestriction.liquidator = "0x000000000000000000000000000000000000b0b0";
  const result = buildLiveVenusForkCandidateManifest(report);
  assert.equal(result.candidateCount, 1);
  assert.equal(result.evaluatedAtBlock, 141762564);
  assert.equal(result.candidates[0].debtMarket, debtMarket);
  assert.equal(result.candidates[0].collateralMarket, collateralMarket);
  assert.equal(result.candidates[0].repayAmountRaw, "114910824521760855");
  assert.deepEqual(result.candidates[0].swapPath, [collateralToken, debtToken]);
  assert.equal(result.candidates[0].readiness, "fork_input_only_not_actionable");
  assert.equal(result.candidates[0].liquidatorRestrictionVerifiedInSourceScan, true);
  assert.equal(result.actionReady, false);
});

test("manifest rejects stale quotes, mismatched paths, and non-positive margins", () => {
  const report = validReport();
  const check = report.deepCandidateScreens[0].pairChecks[0];
  check.borrowerRestriction.liquidator = "0x000000000000000000000000000000000000b0b0";
  check.quote.blockTag = "0x8731fff";
  check.quote.tokenOut = collateralToken;
  check.preGasAfterFlashFeeUsdWad = "0";
  const result = buildLiveVenusForkCandidateManifest(report);
  assert.equal(result.candidateCount, 0);
  assert.ok(result.rejected[0].reasons.includes("quote_block_or_chain_mismatch"));
  assert.ok(result.rejected[0].reasons.includes("quote_output_token_mismatch"));
  assert.ok(result.rejected[0].reasons.includes("no_positive_pre_gas_margin"));
});

test("manifest keeps a verified WBNB fallback route despite failed direct-route attempts", () => {
  const report = validReport();
  const check = report.deepCandidateScreens[0].pairChecks[0];
  const wbnb = "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c";
  check.quote.path = [collateralToken, wbnb, debtToken];
  check.quoteErrors = ["Direct collateral-to-debt route has no usable pair"];
  const result = buildLiveVenusForkCandidateManifest(report);
  assert.equal(result.candidateCount, 1);
  assert.deepEqual(result.candidates[0].swapPath, [collateralToken, wbnb, debtToken]);
  assert.deepEqual(result.candidates[0].quoteAttemptErrors, check.quoteErrors);
  assert.equal(result.actionReady, false);
});

test("manifest rejects routes longer than the Executor five-token limit", () => {
  const report = validReport();
  const check = report.deepCandidateScreens[0].pairChecks[0];
  const wbnb = "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c";
  const hopA = "0x1111111111111111111111111111111111111111";
  const hopB = "0x2222222222222222222222222222222222222222";
  check.quote.path = [collateralToken, wbnb, hopA, hopB, debtToken, debtToken];
  const result = buildLiveVenusForkCandidateManifest(report);
  assert.equal(result.candidateCount, 0);
  assert.ok(result.rejected[0].reasons.includes("invalid_swap_path"));
});

test("manifest requires path endpoints and sufficient flash-loan cash for the repay", () => {
  const report = validReport();
  const check = report.deepCandidateScreens[0].pairChecks[0];
  check.quote.path[0] = debtToken;
  check.flashLoanCashRaw = "1";
  const result = buildLiveVenusForkCandidateManifest(report);
  assert.equal(result.candidateCount, 0);
  assert.ok(result.rejected[0].reasons.includes("swap_path_input_token_mismatch"));
  assert.ok(result.rejected[0].reasons.includes("flash_loan_cash_below_repay"));
});
