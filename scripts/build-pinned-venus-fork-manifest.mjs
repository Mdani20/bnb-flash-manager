import { inspectPinnedHarnessCompatibility } from "../scripts/venus-fork-candidate-support.mjs";

const ADDRESS = /^0x[a-fA-F0-9]{40}$/;
const ROUTER = "0x10ed43c718714eb63d5aa57b78b54704e256024e".toLowerCase();

function asBigInt(value) {
  try {
    if (typeof value !== "string" && typeof value !== "number" && typeof value !== "bigint") return null;
    return BigInt(value);
  } catch {
    return null;
  }
}

function sameAddress(a, b) {
  return typeof a === "string" && typeof b === "string" &&
    a.toLowerCase() === b.toLowerCase();
}

/**
 * Converts a current read-only candidate report into a strictly bounded input
 * for the legacy pinned BUSD/USDT local-fork harness.
 *
 * This deliberately does not broaden contract support. A candidate is emitted
 * only when every market/token/borrower/path field matches the exact harness
 * tuple and the read-only report is block-consistent. The fork runner must
 * re-check Venus policy, collateral, liquidity, pause state and exact execution.
 */
export function buildPinnedForkManifest(report) {
  const base = {
    status: "no_pinned_harness_candidate",
    sourceScanStatus: report?.status ?? null,
    sourceScanBlock: report?.evaluatedAtBlock ?? null,
    chainId: 56,
    evaluatedAtBlock: report?.evaluatedAtBlock ?? null,
    sourceCandidateCount: report?.shortfallCandidates?.length ?? 0,
    candidateCount: 0,
    candidates: [],
    compatibilityDiagnostics: {
      candidatesPassingLiveSafetyGates: 0,
      exactPinnedHarnessMatches: 0,
      rejectedByPinnedHarnessReason: {},
      exactPinnedTuplePermissionDenied: 0,
      exactPinnedTuplePermissionUnverified: 0,
      exactPinnedTuplePermissionAllowed: 0,
    },
    actionReady: false,
    localOnly: true,
    reason: null,
  };

  const latestBlock = typeof report?.latestBlock === "string" && /^[0-9]+$/.test(report.latestBlock) ? Number(report.latestBlock) : report?.latestBlock;
  if (report?.chainId !== 56 || report?.status !== "live_scan_complete" ||
      !Number.isSafeInteger(report?.evaluatedAtBlock) ||
      !Number.isSafeInteger(latestBlock) ||
      latestBlock < report.evaluatedAtBlock ||
      report.errors !== 0 || !Array.isArray(report.shortfallCandidates) ||
      !Array.isArray(report.deepCandidateScreens)) {
    base.reason = "live_scan_report_invalid_or_incomplete";
    return base;
  }

  const blockTag = "0x" + report.evaluatedAtBlock.toString(16);
  const reconciled = new Set(report.shortfallCandidates
    .filter(item => item?.balanceReconciliation === "consistent_for_next_gate")
    .map(item => String(item.account || "").toLowerCase()));

  const eligible = [];
  for (const screen of report.deepCandidateScreens) {
    const borrower = String(screen?.borrower || "").toLowerCase();
    if (!reconciled.has(borrower) || !Array.isArray(screen?.pairChecks)) continue;

    for (const item of screen.pairChecks) {
      const pair = item?.pair;
      const quote = item?.quote;
      if (pair) {
        const tupleProbe = {
          borrower,
          debtMarket: pair.borrowedMarket,
          debtUnderlying: item.debtUnderlying,
          collateralMarket: pair.collateralMarket,
          collateralUnderlying: item.collateralUnderlying,
          swapPath: quote?.path,
        };
        if (inspectPinnedHarnessCompatibility(tupleProbe).supported) {
          const permissionProbe = item.protocolLiquidatorPermission;
          if (permissionProbe?.status !== "verified") {
            base.compatibilityDiagnostics.exactPinnedTuplePermissionUnverified += 1;
          } else if (permissionProbe.allowed === true) {
            base.compatibilityDiagnostics.exactPinnedTuplePermissionAllowed += 1;
          } else {
            base.compatibilityDiagnostics.exactPinnedTuplePermissionDenied += 1;
          }
        }
      }
      if (item?.status !== "pair_and_dex_quote_verified" || !pair || !quote) continue;
      if (pair.blockTag !== blockTag || quote.blockTag !== blockTag ||
          quote.chainId !== 56 || quote.status !== "verified") continue;
      if (!sameAddress(quote.router, ROUTER)) continue;
      if (quote.feesIncluded !== true || quote.slippageIncluded !== true ||
          !Number.isSafeInteger(quote.slippageBps) || quote.slippageBps < 1 || quote.slippageBps > 500) continue;
      const permission = item.protocolLiquidatorPermission;
      if (permission?.status !== "verified" || permission.allowed !== true ||
          !sameAddress(permission.borrower, borrower) ||
          !sameAddress(permission.borrowedMarket, pair.borrowedMarket) ||
          !sameAddress(permission.collateralMarket, pair.collateralMarket) ||
          permission.blockTag !== blockTag) continue;
      if (item.flashLoanMarketEnabled !== true || item.flashLoanLiquiditySufficient !== true ||
          pair.eligibleForFurtherChecks !== true) continue;

      const debtMarket = pair.borrowedMarket;
      const collateralMarket = pair.collateralMarket;
      const debtUnderlying = item.debtUnderlying;
      const collateralUnderlying = item.collateralUnderlying;
      const path = quote.path;
      const repayAmountRaw = asBigInt(pair.executableRepayRaw);
      const amountOutMinRaw = asBigInt(quote.amountOutMinRaw);
      const amountInRaw = asBigInt(quote.amountInRaw);
      const seizedUnderlyingRaw = asBigInt(item.seizedUnderlyingRaw);

      if (![debtMarket, collateralMarket, debtUnderlying, collateralUnderlying].every(value =>
        typeof value === "string" && ADDRESS.test(value))) continue;
      if (!Array.isArray(path) || path.length < 2 || path.length > 5 ||
          path.some(address => typeof address !== "string" || !ADDRESS.test(address))) continue;
      if (!sameAddress(path[0], collateralUnderlying) ||
          !sameAddress(path[path.length - 1], debtUnderlying) ||
          !sameAddress(quote.tokenIn, collateralUnderlying) ||
          !sameAddress(quote.tokenOut, debtUnderlying)) continue;
      // This legacy setup is ERC-20 only; native BNB/vBNB and non-standard assets fail closed.
      if (repayAmountRaw === null || repayAmountRaw <= 0n ||
          amountOutMinRaw === null || amountOutMinRaw <= 0n ||
          amountInRaw === null || amountInRaw <= 0n ||
          seizedUnderlyingRaw === null || seizedUnderlyingRaw !== amountInRaw) continue;

      const candidate = {
        borrower,
        evaluatedAtBlock: report.evaluatedAtBlock,
        debtMarket,
        debtUnderlying,
        collateralMarket,
        collateralUnderlying,
        repayAmountRaw: repayAmountRaw.toString(),
        seizedUnderlyingRaw: seizedUnderlyingRaw.toString(),
        amountOutMinRaw: amountOutMinRaw.toString(),
        quotedOutputRaw: String(quote.quotedOutputRaw ?? ""),
        swapPath: path.map(address => address.toLowerCase()),
        router: quote.router.toLowerCase(),
        sourceBlockTag: blockTag,
        forcedLiquidationEnabled: pair.forcedLiquidationEnabled === true,
        closeFactorMantissa: String(pair.closeFactorMantissa ?? ""),
        flashLoanFeeMantissa: String(item.flashLoanFeeMantissa ?? ""),
        preGasAfterFlashFeeUsdWad: String(item.preGasAfterFlashFeeUsdWad ?? ""),
      };

      base.compatibilityDiagnostics.candidatesPassingLiveSafetyGates += 1;
      const compatibility = inspectPinnedHarnessCompatibility(candidate);
      if (!compatibility.supported) {
        for (const reason of compatibility.reasons) {
          const counts = base.compatibilityDiagnostics.rejectedByPinnedHarnessReason;
          counts[reason] = (counts[reason] ?? 0) + 1;
        }
        continue;
      }
      base.compatibilityDiagnostics.exactPinnedHarnessMatches += 1;
      eligible.push(candidate);
    }
  }

  eligible.sort((a, b) => {
    const left = asBigInt(a.preGasAfterFlashFeeUsdWad) ?? 0n;
    const right = asBigInt(b.preGasAfterFlashFeeUsdWad) ?? 0n;
    return left === right ? 0 : left > right ? -1 : 1;
  });

  if (eligible.length === 0) {
    base.reason = "no_reconciled_quote_verified_candidate_matches_the_exact_pinned_harness_tuple";
    return base;
  }

  base.status = "live_fork_inputs_prepared_not_actionable";
  base.candidateCount = 1;
  base.candidates = [eligible[0]];
  base.reason = "candidate_selected_for_local_fork_only; all live policy and transaction checks remain mandatory";
  return base;
}

async function main() {
  const [inputPath, outputPath] = process.argv.slice(2);
  if (!inputPath || !outputPath) {
    throw new Error("Usage: node scripts/build-pinned-venus-fork-manifest.mjs <live-candidate-report.json> <output.json>");
  }
  const { readFile, writeFile, mkdir } = await import("node:fs/promises");
  const { dirname } = await import("node:path");
  const report = JSON.parse(await readFile(inputPath, "utf8"));
  const manifest = buildPinnedForkManifest(report);
  await mkdir(dirname(outputPath), { recursive: true });
  await writeFile(outputPath, JSON.stringify(manifest, null, 2) + "\n");
  process.stdout.write(JSON.stringify({
    status: manifest.status,
    sourceScanBlock: manifest.sourceScanBlock,
    candidateCount: manifest.candidateCount,
    reason: manifest.reason,
    actionReady: false,
    localOnly: true,
  }) + "\n");
}

if (process.argv[1] && import.meta.url === new URL("file://" + process.argv[1]).href) {
  main().catch(error => {
    process.stderr.write(String(error?.stack ?? error) + "\n");
    process.exitCode = 1;
  });
}
