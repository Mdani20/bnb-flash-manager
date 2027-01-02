import test from "node:test";
import assert from "node:assert/strict";
import { buildPinnedForkManifest } from "./build-pinned-venus-fork-manifest.mjs";

const borrower = "0xf37a8fad82771ee2c27b698163646cb99e228ca9";
const debtMarket = "0xfd5840cd36d94d7229439859c0112a4185bc0255";
const debtUnderlying = "0x55d398326f99059ff775485246999027b3197955";
const collateralMarket = "0x95c78222b3d6e262426483d42cfa53685a67ab9d";
const collateralUnderlying = "0xe9e7cea3dedca5984780bafc599bd69add087d56";
const router = "0x10ed43c718714eb63d5aa57b78b54704e256024e";
const block = 141791289;
const blockTag = "0x8739039";

function fixture() {
  return {
    status: "live_scan_complete",
    chainId: 56,
    latestBlock: block + 15,
    evaluatedAtBlock: block,
    errors: 0,
    shortfallCandidates: [{
      account: borrower,
      balanceReconciliation: "consistent_for_next_gate",
    }],
    deepCandidateScreens: [{
      borrower,
      pairChecks: [{
        status: "pair_and_dex_quote_verified",
        debtUnderlying,
        collateralUnderlying,
        seizedUnderlyingRaw: "120560542048049616",
        preGasAfterFlashFeeUsdWad: "4363211371420050",
        flashLoanMarketEnabled: true,
        flashLoanLiquiditySufficient: true,
        flashLoanFeeMantissa: "0",
        pair: {
          blockTag,
          borrower,
          borrowedMarket: debtMarket,
          collateralMarket,
          executableRepayRaw: "114912832872727383",
          forcedLiquidationEnabled: true,
          closeFactorMantissa: "500000000000000000",
          eligibleForFurtherChecks: true,
        },
        protocolLiquidatorPermission: {
          status: "verified",
          allowed: true,
          borrower,
          borrowedMarket: debtMarket,
          collateralMarket,
          blockTag,
        },
        quote: {
          status: "verified",
          chainId: 56,
          blockTag,
          router,
          tokenIn: collateralUnderlying,
          tokenOut: debtUnderlying,
          path: [collateralUnderlying, debtUnderlying],
          amountInRaw: "120560542048049616",
          quotedOutputRaw: "120484432849868338",
          amountOutMinRaw: "119279588521369654",
          slippageBps: 100,
          feesIncluded: true,
          slippageIncluded: true,
        },
      }],
    }],
  };
}

test("selects only the exact pinned USDT/BUSD candidate for a local fork", () => {
  const manifest = buildPinnedForkManifest(fixture());
  assert.equal(manifest.status, "live_fork_inputs_prepared_not_actionable");
  assert.equal(manifest.candidateCount, 1);
  assert.equal(manifest.actionReady, false);
  assert.equal(manifest.localOnly, true);
  assert.equal(manifest.candidates[0].borrower, borrower);
  assert.equal(manifest.candidates[0].repayAmountRaw, "114912832872727383");
  assert.equal(manifest.compatibilityDiagnostics.candidatesPassingLiveSafetyGates, 1);
  assert.equal(manifest.compatibilityDiagnostics.exactPinnedHarnessMatches, 1);
});

test("rejects candidates whose debt/collateral tuple differs from the pinned harness", () => {
  const report = fixture();
  report.deepCandidateScreens[0].pairChecks[0].debtUnderlying =
    "0xc5f0f7b66764f6ec8c8dff7ba683102295e16409";
  report.deepCandidateScreens[0].pairChecks[0].quote.tokenOut =
    "0xc5f0f7b66764f6ec8c8dff7ba683102295e16409";
  report.deepCandidateScreens[0].pairChecks[0].quote.path[1] =
    "0xc5f0f7b66764f6ec8c8dff7ba683102295e16409";
  const manifest = buildPinnedForkManifest(report);
  assert.equal(manifest.candidateCount, 0);
  assert.equal(manifest.actionReady, false);
  assert.equal(manifest.compatibilityDiagnostics.candidatesPassingLiveSafetyGates, 1);
  assert.equal(manifest.compatibilityDiagnostics.exactPinnedHarnessMatches, 0);
  assert.equal(
    manifest.compatibilityDiagnostics.rejectedByPinnedHarnessReason.debt_token_not_supported_by_pinned_harness,
    1
  );
});

test("rejects unreconciled borrower balances", () => {
  const report = fixture();
  report.shortfallCandidates[0].balanceReconciliation = "reject_unreconciled_shortfall";
  assert.equal(buildPinnedForkManifest(report).candidateCount, 0);
});

test("rejects denied, unverified, or cross-pair Venus liquidation permission", () => {
  const deniedReport = fixture();
  deniedReport.deepCandidateScreens[0].pairChecks[0].protocolLiquidatorPermission.allowed = false;
  const deniedManifest = buildPinnedForkManifest(deniedReport);
  assert.equal(deniedManifest.candidateCount, 0);
  assert.equal(deniedManifest.compatibilityDiagnostics.exactPinnedTuplePermissionDenied, 1);

  const mutations = [
    report => { report.deepCandidateScreens[0].pairChecks[0].protocolLiquidatorPermission.allowed = false; },
    report => { report.deepCandidateScreens[0].pairChecks[0].protocolLiquidatorPermission.status = "unverified"; },
    report => { report.deepCandidateScreens[0].pairChecks[0].protocolLiquidatorPermission.borrower = "0x0000000000000000000000000000000000000001"; },
    report => { report.deepCandidateScreens[0].pairChecks[0].protocolLiquidatorPermission.blockTag = "0x8739038"; },
  ];
  for (const mutate of mutations) {
    const report = fixture();
    mutate(report);
    assert.equal(buildPinnedForkManifest(report).candidateCount, 0);
  }
});

test("rejects stale or cross-block quotes", () => {
  const report = fixture();
  report.deepCandidateScreens[0].pairChecks[0].quote.blockTag = "0x8739038";
  assert.equal(buildPinnedForkManifest(report).candidateCount, 0);
});

test("rejects native BNB, unsupported router, missing flash cash and missing slippage", () => {
  const variants = [
    report => { report.deepCandidateScreens[0].pairChecks[0].collateralUnderlying = "native"; },
    report => { report.deepCandidateScreens[0].pairChecks[0].quote.router = "0x0000000000000000000000000000000000000001"; },
    report => { report.deepCandidateScreens[0].pairChecks[0].flashLoanLiquiditySufficient = false; },
    report => { report.deepCandidateScreens[0].pairChecks[0].quote.slippageIncluded = false; },
  ];
  for (const mutate of variants) {
    const report = fixture();
    mutate(report);
    assert.equal(buildPinnedForkManifest(report).candidateCount, 0);
  }
});

test("accepts the string latestBlock representation emitted by the live scanner", () => {
  const report = fixture();
  report.latestBlock = String(report.latestBlock);
  assert.equal(buildPinnedForkManifest(report).candidateCount, 1);
});

test("accepts the verified Dec-28 live USDT/BUSD tuple without assuming forced liquidation", () => {
  const report = fixture();
  const item = report.deepCandidateScreens[0].pairChecks[0];
  report.latestBlock = 141943828;
  report.evaluatedAtBlock = 141943813;
  item.pair.blockTag = "0x875e405";
  item.pair.executableRepayRaw = "114923507821890675";
  item.pair.forcedLiquidationEnabled = false;
  item.seizedUnderlyingRaw = "120549899030985330";
  item.preGasAfterFlashFeeUsdWad = "4000294837110377";
  item.quote.blockTag = "0x875e405";
  item.quote.amountInRaw = "120549899030985330";
  item.quote.quotedOutputRaw = "120129068227472475";
  item.quote.amountOutMinRaw = "118927777545197750";
  item.protocolLiquidatorPermission.blockTag = "0x875e405";

  const manifest = buildPinnedForkManifest(report);
  assert.equal(manifest.status, "live_fork_inputs_prepared_not_actionable");
  assert.equal(manifest.candidateCount, 1);
  assert.equal(manifest.actionReady, false);
  assert.equal(manifest.localOnly, true);
  assert.equal(manifest.candidates[0].repayAmountRaw, "114923507821890675");
  assert.equal(manifest.candidates[0].amountOutMinRaw, "118927777545197750");
  assert.equal(manifest.candidates[0].forcedLiquidationEnabled, false);
  assert.equal(manifest.compatibilityDiagnostics.exactPinnedTuplePermissionAllowed, 1);
});


test("accepts the exact pinned live USDT/XVS direct-route candidate", () => {
  const report = fixture();
  const item = report.deepCandidateScreens[0].pairChecks[0];
  const xvsMarket = "0x151b1e2635a717bcdc836ecd6fbb62b674fe3e1d";
  const xvsToken = "0xcf6bb5389c92bdda8a3747ddb454cb7a64626c63";
  report.latestBlock = 141943828;
  report.evaluatedAtBlock = 141943813;
  item.collateralUnderlying = xvsToken;
  item.seizedUnderlyingRaw = "55482768429290428";
  item.pair.blockTag = "0x875e405";
  item.pair.collateralMarket = xvsMarket;
  item.pair.executableRepayRaw = "114923507821890675";
  item.pair.forcedLiquidationEnabled = false;
  item.preGasAfterFlashFeeUsdWad = "4798838652383959";
  item.quote.blockTag = "0x875e405";
  item.quote.tokenIn = xvsToken;
  item.quote.tokenOut = debtUnderlying;
  item.quote.path = [xvsToken, debtUnderlying];
  item.quote.amountInRaw = "55482768429290428";
  item.quote.quotedOutputRaw = "120936479628466972";
  item.quote.amountOutMinRaw = "119727114832182302";
  item.protocolLiquidatorPermission.collateralMarket = xvsMarket;
  item.protocolLiquidatorPermission.blockTag = "0x875e405";

  const manifest = buildPinnedForkManifest(report);
  assert.equal(manifest.status, "live_fork_inputs_prepared_not_actionable");
  assert.equal(manifest.candidateCount, 1);
  assert.equal(manifest.actionReady, false);
  assert.equal(manifest.candidates[0].collateralMarket, xvsMarket);
  assert.equal(manifest.candidates[0].repayAmountRaw, "114923507821890675");
  assert.equal(manifest.candidates[0].seizedUnderlyingRaw, "55482768429290428");
  assert.deepEqual(manifest.candidates[0].swapPath, [xvsToken, debtUnderlying]);
});
