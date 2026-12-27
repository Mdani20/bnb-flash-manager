import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";

function positiveInteger(value, label) {
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) {
    throw new Error(`Invalid ${label}`);
  }
  return number;
}

function isAddress(value) {
  return typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value);
}

function asBigInt(value, label) {
  try {
    const parsed = BigInt(value);
    if (parsed < 0n) throw new Error();
    return parsed;
  } catch {
    throw new Error(`Invalid ${label}`);
  }
}

function blockTagToNumber(value) {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]+$/.test(value)) return null;
  const number = Number(BigInt(value));
  return Number.isSafeInteger(number) && number > 0 ? number : null;
}

function maybeBigInt(value) {
  try {
    const parsed = BigInt(value);
    return parsed >= 0n ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Convert a read-only live scan into a deterministic, fail-closed fork input.
 * This function does not assert that a candidate is executable or profitable.
 */
export function buildLiveVenusForkCandidateManifest(report) {
  if (!report || !["live_scan_complete", "live_scan_partial"].includes(report.status)) {
    throw new Error("Live scan report is missing or has an unsupported status");
  }
  if (Number(report.chainId) !== 56) throw new Error("Only BNB Chain reports are supported");
  const evaluatedAtBlock = positiveInteger(report.evaluatedAtBlock, "evaluatedAtBlock");
  if (!Array.isArray(report.deepCandidateScreens)) {
    throw new Error("deepCandidateScreens must be an array");
  }

  const candidates = [];
  const rejected = [];
  for (const screen of report.deepCandidateScreens) {
    if (!screen || !isAddress(screen.borrower) || Number(screen.evaluatedAtBlock) !== evaluatedAtBlock) {
      rejected.push({ borrower: screen?.borrower ?? null, reason: "screen_identity_or_block_mismatch" });
      continue;
    }
    for (const check of screen.pairChecks ?? []) {
      const pair = check?.pair;
      const quote = check?.quote;
      const reasons = [];
      if (check?.status !== "pair_and_dex_quote_verified") reasons.push("pair_not_verified");
      if (!pair || pair.borrower?.toLowerCase() !== screen.borrower.toLowerCase()) reasons.push("borrower_mismatch");
      if (!pair || blockTagToNumber(pair.blockTag) !== evaluatedAtBlock) reasons.push("pair_block_mismatch");
      if (!pair?.eligibleForFurtherChecks) reasons.push("protocol_pair_not_eligible");
      if (!isAddress(check?.debtMarket) || !isAddress(check?.debtUnderlying)) reasons.push("invalid_debt_market_or_token");
      if (!isAddress(check?.collateralMarket) || !isAddress(check?.collateralUnderlying)) reasons.push("invalid_collateral_market_or_token");
      if (pair?.borrowedMarket?.toLowerCase() !== check?.debtMarket?.toLowerCase()) reasons.push("debt_market_mismatch");
      if (pair?.collateralMarket?.toLowerCase() !== check?.collateralMarket?.toLowerCase()) reasons.push("collateral_market_mismatch");
      const repayAmount = maybeBigInt(pair?.executableRepayRaw);
      if (repayAmount === null || repayAmount <= 0n) reasons.push("repay_amount_not_positive");
      if (!check?.flashLoanMarketEnabled || !check?.flashLoanLiquiditySufficient) reasons.push("flash_loan_not_available");
      if (quote?.status !== "verified") reasons.push("dex_quote_not_verified");
      if (quote?.chainId !== 56 || blockTagToNumber(quote?.blockTag) !== evaluatedAtBlock) reasons.push("quote_block_or_chain_mismatch");
      if (!Array.isArray(quote?.path) || quote.path.length < 2 || quote.path.length > 5 ||
          quote.path.some((address) => !isAddress(address))) reasons.push("invalid_swap_path");
      if (Array.isArray(quote?.path) && quote.path.length >= 2 &&
          quote.path[0]?.toLowerCase() !== check?.collateralUnderlying?.toLowerCase()) {
        reasons.push("swap_path_input_token_mismatch");
      }
      if (Array.isArray(quote?.path) && quote.path.length >= 2 &&
          quote.path[quote.path.length - 1]?.toLowerCase() !== check?.debtUnderlying?.toLowerCase()) {
        reasons.push("swap_path_output_token_mismatch");
      }
      if (quote?.tokenIn?.toLowerCase() !== check?.collateralUnderlying?.toLowerCase()) reasons.push("quote_input_token_mismatch");
      if (quote?.tokenOut?.toLowerCase() !== check?.debtUnderlying?.toLowerCase()) reasons.push("quote_output_token_mismatch");
      const quoteInput = maybeBigInt(quote?.amountInRaw);
      const seizedAmount = maybeBigInt(check?.seizedUnderlyingRaw);
      if (quoteInput === null || seizedAmount === null || quoteInput !== seizedAmount) reasons.push("quote_input_amount_mismatch");
      const quotedOutput = maybeBigInt(quote?.quotedOutputRaw);
      if (quotedOutput === null || quotedOutput <= 0n) reasons.push("quote_output_not_positive");
      const minOutput = maybeBigInt(quote?.amountOutMinRaw);
      if (minOutput === null || minOutput <= 0n) reasons.push("minimum_output_not_positive");
      else if (quotedOutput !== null && minOutput > quotedOutput) reasons.push("minimum_output_exceeds_quote");
      const flashCash = maybeBigInt(check?.flashLoanCashRaw);
      const flashFee = maybeBigInt(check?.flashLoanFeeMantissa);
      if (flashCash === null || (repayAmount !== null && flashCash < repayAmount)) reasons.push("flash_loan_cash_below_repay");
      if (flashFee === null) reasons.push("invalid_flash_loan_fee");
      const preGasMargin = maybeBigInt(check?.preGasAfterFlashFeeUsdWad);
      if (preGasMargin === null || preGasMargin <= 0n) reasons.push("no_positive_pre_gas_margin");
      if (reasons.length) {
        rejected.push({ borrower: screen.borrower, debtMarket: check?.debtMarket ?? null, collateralMarket: check?.collateralMarket ?? null, reasons });
        continue;
      }

      candidates.push({
        borrower: screen.borrower,
        evaluatedAtBlock,
        debtMarket: check.debtMarket,
        debtUnderlying: check.debtUnderlying,
        collateralMarket: check.collateralMarket,
        collateralUnderlying: check.collateralUnderlying,
        repayAmountRaw: String(pair.executableRepayRaw),
        seizedUnderlyingRaw: String(check.seizedUnderlyingRaw),
        swapPath: quote.path,
        quoteAttemptErrors: Array.isArray(check.quoteErrors) ? check.quoteErrors : [],
        quotedOutputRaw: String(quote.quotedOutputRaw),
        amountOutMinRaw: String(quote.amountOutMinRaw),
        forcedLiquidationEnabled: pair.forcedLiquidationEnabled === true,
        closeFactorMantissa: String(pair.closeFactorMantissa),
        flashLoanFeeMantissa: String(check.flashLoanFeeMantissa),
        flashLoanCashRaw: String(check.flashLoanCashRaw),
        preGasAfterFlashFeeUsdWad: String(check.preGasAfterFlashFeeUsdWad),
        sourceBlockTag: quote.blockTag,
        liquidatorRestrictionVerifiedInSourceScan: check.borrowerRestriction?.liquidator != null,
        protocolLiquidatorPermission: check.protocolLiquidatorPermission ?? {
          status: "not_checked",
          allowed: null,
          reason: "Exact Venus Liquidator caller policy result was not supplied."
        },
        executorLiquidationPermission: check.executorLiquidationPermission ?? {
          status: "not_configured",
          allowed: null,
          reason: "Project executor caller policy result was not supplied."
        },
        forcedLiquidationNote: "Forced-liquidation flags are separate protocol configuration signals and are not a substitute for the exact liquidateBorrowAllowed policy result.",
        requiredForkChecks: [
          "Recheck liquidator-specific borrower restriction using the local fork operator.",
          "Re-run Venus liquidateBorrowAllowed for the exact repay amount and markets at the pinned block.",
          "Recheck flash-loan pause, cash, fee, and collateral balance at the pinned block."
        ],
        readiness: "fork_input_only_not_actionable"
      });
    }
  }

  candidates.sort((a, b) => {
    const left = BigInt(a.preGasAfterFlashFeeUsdWad);
    const right = BigInt(b.preGasAfterFlashFeeUsdWad);
    return left === right ? 0 : left > right ? -1 : 1;
  });

  return {
    status: report.status === "live_scan_complete"
      ? "live_fork_inputs_prepared_not_actionable"
      : "partial_live_fork_inputs_prepared_not_actionable",
    sourceScanStatus: report.status,
    sourceScanErrors: Number(report.errors || 0),
    chainId: 56,
    evaluatedAtBlock,
    sourceLatestBlock: positiveInteger(report.latestBlock, "latestBlock"),
    sourceCandidateCount: Number(report.deepCandidateScreens.length),
    candidateCount: candidates.length,
    candidates,
    rejectedCount: rejected.length,
    rejected,
    globalBlockers: [
      "No executor deployment or mainnet authorization is established by this manifest.",
      "A local fork must be pinned to evaluatedAtBlock and revalidate Venus policy, liquidation amounts, flash-loan liquidity, and router output.",
      "Exact eth_estimateGas and a successful local receipt are required before conservative net-profit calculation.",
      "Live execution is explicitly disabled."
    ],
    actionReady: false
  };
}

async function main() {
  const input = process.argv[2];
  const output = process.argv[3] ?? "artifacts/live-venus-fork-candidates.json";
  if (!input) throw new Error("Usage: node indexer/live-venus-fork-candidate-manifest.mjs <live-report.json> [output.json]");
  const report = JSON.parse(await readFile(resolve(input), "utf8"));
  const manifest = buildLiveVenusForkCandidateManifest(report);
  await mkdir(dirname(resolve(output)), { recursive: true });
  await writeFile(resolve(output), JSON.stringify(manifest, null, 2) + "\n");
  process.stdout.write(JSON.stringify({
    status: manifest.status,
    evaluatedAtBlock: manifest.evaluatedAtBlock,
    candidateCount: manifest.candidateCount,
    rejectedCount: manifest.rejectedCount,
    actionReady: manifest.actionReady,
    output
  }, null, 2) + "\n");
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().catch((error) => {
    process.stderr.write(String(error?.stack ?? error) + "\n");
    process.exitCode = 1;
  });
}
