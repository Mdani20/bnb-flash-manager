import { scanCandidatesAtBlock, jsonRpc } from "./scan-candidate-health.mjs";
import {
  readCoreMarketPrices,
  calculateCoreLiquidationPair
} from "./liquidation-engine.js";
import {
  VENUS_LIQUIDATOR_ADDRESSES,
  verifyVenusLiquidator
} from "./venus-liquidator-verifier.js";
import {
  inspectVenusCoreMarkets,
  verifyCoreLiquidationPermission,
  readStoredBorrowBalance,
  verifyCoreFlashLoanExecutor
} from "./venus-market-inspector.js";
import { quoteV2ExactInputAtBlock } from "./pinned-dex-gas-adapters.js";
import { amountToUsdWad } from "./usd-valuation.mjs";
import { classifyRpcFailure } from "./rpc-provider-errors.mjs";
import { withRpcRateLimitRetry } from "./rpc-rate-limit-retry.mjs";
import { parseCandidateList } from "./candidate-list.mjs";

const NATIVE_MARKETS = {
  [VENUS_LIQUIDATOR_ADDRESSES.vBnb.toLowerCase()]: 18
};
const COMPTROLLER = "0xfd36e2c2a6789db23113685031d7f16329158384";
const WAD = 10n ** 18n;

const RPC_URLS = (process.env.BSC_RPC_URLS || process.env.BSC_RPC_URL || "https://bsc-rpc.publicnode.com,https://bsc-dataseed.binance.org")
  .split(",").map(value => value.trim()).filter(Boolean);
if (!RPC_URLS.length) throw new Error("At least one public BNB RPC URL is required");
const rawCandidates = process.env.VENUS_CANDIDATES_JSON;
const candidates = parseCandidateList(rawCandidates, { min: 1, max: 50 });

const rpcErrors = [];
const rpcErrorCounts = {};
let rpcFallbackSuccesses = 0;
let rpcCallReverts = 0;
let rpcRateLimitRetries = 0;
async function rpc(method, params) {
  for (let endpointIndex = 0; endpointIndex < RPC_URLS.length; endpointIndex++) {
    const url = RPC_URLS[endpointIndex];
    try {
      const result = await withRpcRateLimitRetry(
        () => jsonRpc(url, method, params),
        {
          method,
          maxRetries: 2,
          baseDelayMs: 750,
          onRetry: () => { rpcRateLimitRetries++; }
        }
      );
      if (method === "eth_call" && (typeof result !== "string" || result === "0x")) {
        const target = params?.[0]?.to || "unknown-target";
        const selector = String(params?.[0]?.data || "").slice(0, 10) || "unknown-selector";
        throw new Error("Malformed eth_call result for " + target + " selector " + selector);
      }
      if (endpointIndex > 0) rpcFallbackSuccesses++;
      return result;
    } catch (error) {
      const detail = String(error?.message || error).slice(0, 180);
      const category = classifyRpcFailure(method, detail);
      const endpoint = new URL(url).host;
      const key = endpoint + "|" + method + "|" + category;
      rpcErrorCounts[key] = (rpcErrorCounts[key] || 0) + 1;
      if (category === "execution_revert") {
        // An EVM revert is a call result, not evidence that the RPC transport is unhealthy.
        // Retrying the same pinned eth_call on another provider only inflates fallback telemetry.
        rpcCallReverts++;
        throw error;
      }
      rpcErrors.push({ endpoint, method, category, error: detail });
    }
  }
  throw new Error("All public RPC endpoints failed for " + method + ": " +
    rpcErrors.slice(-RPC_URLS.length).map(item => item.endpoint + "=" + item.error).join("; "));
}
const chainId = await rpc("eth_chainId", []);
if (BigInt(chainId) !== 56n) throw new Error("RPC endpoints are not BNB Chain 56");
const latest = BigInt(await rpc("eth_blockNumber", []));
const confirmationOffset = 15n;
if (latest <= confirmationOffset) throw new Error("Insufficient BNB block height");
const safeLatest = latest - confirmationOffset;
const requestedBlock = process.env.VENUS_EVALUATION_BLOCK
  ? BigInt(process.env.VENUS_EVALUATION_BLOCK)
  : safeLatest;
if (requestedBlock < 1n || requestedBlock > safeLatest) {
  throw new Error("VENUS_EVALUATION_BLOCK must be a positive confirmed block no newer than latest-15");
}
const blockNumber = Number(requestedBlock);
const report = await scanCandidatesAtBlock({
  rpc, candidates, blockNumber, nativeMarkets: NATIVE_MARKETS, concurrency: 1
});
const blockTag = "0x" + BigInt(blockNumber).toString(16);
const allMarkets = [...new Set(report.results.flatMap(item => [
  ...(item.debtPositions || []).map(position => position.market),
  ...(item.collateralPositions || []).map(position => position.market)
]))];
let oraclePrices = null;
let oraclePriceError = null;
try {
  if (allMarkets.length) {
    oraclePrices = await readCoreMarketPrices({
      rpc, comptroller: COMPTROLLER, markets: allMarkets, blockTag
    });
  }
} catch (error) {
  oraclePriceError = String(error?.message || error).slice(0, 300);
}
const reconciled = report.results.map(item => {
  if (item.healthStatus !== "shortfall") return item;
  if (!oraclePrices) return { ...item, balanceReconciliation: "unverified_oracle_unavailable" };
  const debtUsdWad = (item.debtPositions || []).reduce((sum, position) =>
    sum + amountToUsdWad(position.borrowBalanceRaw, position.underlyingDecimals,
      oraclePrices.prices[position.market.toLowerCase()] || "0"), 0n);
  const collateralUsdWad = (item.collateralPositions || []).reduce((sum, position) =>
    sum + amountToUsdWad(position.underlyingBalanceRaw, position.underlyingDecimals,
      oraclePrices.prices[position.market.toLowerCase()] || "0"), 0n);
  const shortfall = BigInt(item.shortfallRaw);
  const balanced = debtUsdWad > 0n && collateralUsdWad > 0n && debtUsdWad >= shortfall;
  return {
    ...item,
    debtUsdWad: debtUsdWad.toString(),
    collateralUsdWad: collateralUsdWad.toString(),
    balanceReconciliation: balanced ? "consistent_for_next_gate" : "reject_unreconciled_shortfall",
    balanceReconciliationReason: balanced ? null :
      "Current oracle-valued debt/collateral positions do not support the reported aggregate shortfall."
  };
});
const deepCandidateScreens = [];
const deepCandidateLimit = Math.max(1, Math.min(50, Number(process.env.VENUS_DEEP_CANDIDATE_COUNT || 19)));
const priority = reconciled
  .filter(item => item.healthStatus === "shortfall" && item.balanceReconciliation === "consistent_for_next_gate")
  .sort((a, b) => BigInt(b.debtUsdWad) > BigInt(a.debtUsdWad) ? 1 :
    BigInt(b.debtUsdWad) < BigInt(a.debtUsdWad) ? -1 : 0);
for (const lead of priority.slice(0, deepCandidateLimit)) {
  try {
    const leadPositions = lead.debtPositions.concat(lead.collateralPositions);
    const marketAddresses = [...new Set(leadPositions.map(position => position.market.toLowerCase()))];
    const marketSnapshot = await inspectVenusCoreMarkets({
      rpc, marketAddresses, blockTag, borrower: lead.account, unitroller: COMPTROLLER
    });
    const executorAddress = (process.env.EXECUTOR_ADDRESS || "").trim();
    if (executorAddress && !/^0x[0-9a-fA-F]{40}$/.test(executorAddress)) {
      throw new Error("EXECUTOR_ADDRESS is present but is not a valid EVM address");
    }
    const executorAddressConfigured = Boolean(executorAddress);
    const liquidatorSnapshot = await verifyVenusLiquidator({
      rpc, blockTag, borrower: lead.account,
      ...(executorAddressConfigured ? { liquidatorAccount: executorAddress } : {})
    });
    const priceOf = market => BigInt(marketSnapshot.oraclePrices?.[market.toLowerCase()]?.raw || "0");
    const gasPriceWei = BigInt(await rpc("eth_gasPrice", []));
    const bnbOraclePriceWad = BigInt(
      oraclePrices?.prices?.[VENUS_LIQUIDATOR_ADDRESSES.vBnb.toLowerCase()] || "0"
    );
    // 21,000 gas is only the protocol intrinsic floor; contract execution costs more.
    const intrinsicGasFloorUsdWad = gasPriceWei * 21000n * bnbOraclePriceWad / WAD;
    const debts = lead.debtPositions
      .filter(position => BigInt(position.borrowBalanceRaw) > 0n)
      .sort((a, b) => {
        const av = amountToUsdWad(a.borrowBalanceRaw, a.underlyingDecimals, priceOf(a.market));
        const bv = amountToUsdWad(b.borrowBalanceRaw, b.underlyingDecimals, priceOf(b.market));
        return bv > av ? 1 : bv < av ? -1 : 0;
      }).slice(0, 4);
    const collaterals = lead.collateralPositions
      .filter(position => BigInt(position.underlyingBalanceRaw) > 0n)
      .sort((a, b) => {
        const av = amountToUsdWad(a.underlyingBalanceRaw, a.underlyingDecimals, priceOf(a.market));
        const bv = amountToUsdWad(b.underlyingBalanceRaw, b.underlyingDecimals, priceOf(b.market));
        return bv > av ? 1 : bv < av ? -1 : 0;
      }).slice(0, 9);
    const router = "0x10ed43c718714eb63d5aa57b78b54704e256024e";
    const wbnb = "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c";
    const pairChecks = [];
    const storedDebtByMarket = new Map();
    for (const debt of debts) for (const collateral of collaterals) {
      const debtMarket = debt.market.toLowerCase();
      const collateralMarket = collateral.market.toLowerCase();
      // PolicyFacet checks forced liquidation against vTokenBorrowed, not vTokenCollateral.
      const forced = marketSnapshot.forcedLiquidation?.[debtMarket];
      const incentive = marketSnapshot.effectiveLiquidationIncentives?.[collateralMarket];
      if (!incentive || typeof forced?.marketWide !== "boolean" || typeof forced?.forUser !== "boolean") {
        pairChecks.push({
          debtMarket, collateralMarket, status: "blocked",
          reason: "Borrower-specific incentive or forced-liquidation flags are unavailable."
        });
        continue;
      }
      try {
        let storedDebt = storedDebtByMarket.get(debtMarket);
        if (!storedDebt) {
          storedDebt = await readStoredBorrowBalance({ rpc, market: debtMarket, borrower: lead.account, blockTag });
          storedDebtByMarket.set(debtMarket, storedDebt);
        }
        const accruedDebtRaw = BigInt(debt.borrowBalanceRaw);
        const policyProbeDebtRaw = BigInt(storedDebt.storedBorrowRaw);
        if (policyProbeDebtRaw <= 0n) {
          pairChecks.push({ debtMarket, collateralMarket, status: "blocked", reason: "Stored borrow balance is zero at the pinned block." });
          continue;
        }
        // Conservative sizing uses stored debt, matching the standalone policy probe.
        // The actual liquidation transaction accrues interest first; this cap is deliberately
        // conservative and must still be confirmed by exact fork simulation.
        const conservativeDebtRaw = accruedDebtRaw < policyProbeDebtRaw ? accruedDebtRaw : policyProbeDebtRaw;
        const pair = await calculateCoreLiquidationPair({
          rpc, comptroller: COMPTROLLER, borrower: lead.account,
          borrowedMarket: debtMarket, collateralMarket,
          debtRaw: conservativeDebtRaw.toString(),
          closeFactorMantissa: marketSnapshot.closeFactorMantissa,
          collateralVTokenBalanceRaw: collateral.vTokenBalanceRaw,
          effectiveLiquidationIncentiveMantissa: incentive,
          treasuryPercentMantissa: liquidatorSnapshot.configuration.treasuryPercentMantissa,
          forcedLiquidationEnabled: forced.marketWide || forced.forUser,
          blockTag
        });
        // Forced-liquidation flags are not equivalent to liquidateBorrowAllowed.
        // Probe the known Venus Liquidator caller separately from the project executor.
        const protocolLiquidatorPermission = await verifyCoreLiquidationPermission({
          rpc,
          borrower: lead.account,
          borrowedMarket: debtMarket,
          collateralMarket,
          liquidator: VENUS_LIQUIDATOR_ADDRESSES.liquidator,
          repayAmountRaw: pair.executableRepayRaw,
          blockTag
        });
        const executorLiquidationPermission = executorAddressConfigured
          ? await verifyCoreLiquidationPermission({
              rpc,
              borrower: lead.account,
              borrowedMarket: debtMarket,
              collateralMarket,
              liquidator: executorAddress,
              repayAmountRaw: pair.executableRepayRaw,
              blockTag
            })
          : {
              status: "not_configured",
              allowed: null,
              reason: "EXECUTOR_ADDRESS is not configured; project-executor caller permission remains unverified."
            };
        const seizedUnderlyingRaw =
          BigInt(pair.liquidatorSeizeTokensRaw) * BigInt(collateral.exchangeRateMantissa) / WAD;
        const tokenIn = collateral.underlying === "native" ? wbnb : collateral.underlying.toLowerCase();
        const tokenOut = debt.underlying === "native" ? wbnb : debt.underlying.toLowerCase();
        const paths = [[tokenIn, tokenOut]];
        if (tokenIn !== wbnb && tokenOut !== wbnb) paths.push([tokenIn, wbnb, tokenOut]);
        let quote = null;
        const quoteErrors = [];
        for (const path of paths) {
          try {
            quote = await quoteV2ExactInputAtBlock({
              rpc, router, allowedRouters: [router], path,
              amountInRaw: seizedUnderlyingRaw.toString(), blockTag, slippageBps: 100
            });
            break;
          } catch (error) {
            quoteErrors.push(String(error?.message || error).slice(0, 240));
          }
        }
        const fee = marketSnapshot.flashLoanMarkets?.[debtMarket]?.feeMantissa;
        const flashEnabled = marketSnapshot.flashLoanMarkets?.[debtMarket]?.enabled === true;
        const flashCash = marketSnapshot.flashLoanMarkets?.[debtMarket]?.cashRaw;
        const feeRaw = typeof fee === "string"
          ? BigInt(pair.executableRepayRaw) * BigInt(fee) / WAD
          : null;
        const quoteOut = quote ? BigInt(quote.amountOutMinRaw) : null;
        const repay = BigInt(pair.executableRepayRaw);
        const preGasAfterFlashFee = quoteOut !== null && feeRaw !== null
          ? quoteOut - repay - feeRaw : null;
        pairChecks.push({
          debtMarket, debtUnderlying: debt.underlying,
          collateralMarket, collateralUnderlying: collateral.underlying,
          status: pair.eligibleForFurtherChecks && quote ? "pair_and_dex_quote_verified" : "blocked",
          pair,
          accruedDebtRaw: accruedDebtRaw.toString(),
          storedDebtRaw: policyProbeDebtRaw.toString(),
          conservativeStoredDebtSizing: true,
          seizedUnderlyingRaw: seizedUnderlyingRaw.toString(),
          quote,
          quoteErrors,
          borrowerRestriction: liquidatorSnapshot.borrowerRestriction,
          protocolLiquidatorPermission,
          executorLiquidationPermission,
          flashLoanMarketEnabled: flashEnabled,
          flashLoanFeeMantissa: fee ?? null,
          flashLoanCashRaw: flashCash ?? null,
          flashLoanLiquiditySufficient: typeof flashCash === "string" && BigInt(flashCash) >= repay,
          preGasAfterFlashFeeRaw: preGasAfterFlashFee?.toString() ?? null,
          preGasAfterFlashFeeUsdWad: preGasAfterFlashFee !== null
            ? amountToUsdWad(preGasAfterFlashFee, debt.underlyingDecimals, priceOf(debtMarket)).toString() : null,
          gasPriceWei: gasPriceWei.toString(),
          intrinsicGasFloorUsdWad: intrinsicGasFloorUsdWad.toString(),
          afterIntrinsicGasFloorUsdWad: preGasAfterFlashFee !== null
            ? (amountToUsdWad(preGasAfterFlashFee, debt.underlyingDecimals, priceOf(debtMarket)) - intrinsicGasFloorUsdWad).toString() : null,
          maximumAffordableGasUnits: preGasAfterFlashFee !== null && gasPriceWei > 0n && bnbOraclePriceWad > 0n
            ? ((amountToUsdWad(preGasAfterFlashFee, debt.underlyingDecimals, priceOf(debtMarket)) * WAD) /
              (gasPriceWei * bnbOraclePriceWad)).toString() : null,
          intrinsicGasFloorOnly: true,
          executorAddressConfigured,
          executorAuthorization: "not_verified_without_project_executor_address",
          gasEstimate: "not_available_without_exact_executor_transaction"
        });
      } catch (error) {
        pairChecks.push({
          debtMarket, collateralMarket, status: "pair_check_failed",
          reason: String(error?.message || error).slice(0, 300)
        });
      }
    }
    deepCandidateScreens.push({
      status: "read_only_pair_and_dex_screen_complete",
      borrower: lead.account,
      evaluatedAtBlock: blockNumber,
      debtMarketsChecked: debts.length,
      collateralMarketsChecked: collaterals.length,
      gasPriceWei: gasPriceWei.toString(),
      bnbOraclePriceWad: bnbOraclePriceWad.toString(),
      intrinsicGasFloorUsdWad: intrinsicGasFloorUsdWad.toString(),
      gasFloorNote: "21,000 gas intrinsic minimum only; actual contract transaction gas is higher.",
      borrowerRestriction: liquidatorSnapshot.borrowerRestriction,
      pairChecks,
      releaseGate: "No opportunity is actionable until executor caller authorization, exact gas estimation, and a fork simulation of the exact transaction pass."
    });
    if (executorAddressConfigured) {
      deepCandidateScreens[deepCandidateScreens.length - 1].executorAuthorization = await verifyCoreFlashLoanExecutor({
        rpc, executor: executorAddress, blockTag, unitroller: COMPTROLLER
      });
    } else {
      deepCandidateScreens[deepCandidateScreens.length - 1].executorAuthorization = {
        status: "not_configured",
        reason: "EXECUTOR_ADDRESS is not configured in this read-only workflow."
      };
    }
  } catch (error) {
    deepCandidateScreens.push({
      status: "deep_screen_failed_closed",
      borrower: lead.account,
      reason: String(error?.message || error).slice(0, 400)
    });
  }
}

const summary = {
  status: report.errors === 0 ? "live_scan_complete" : "live_scan_partial",
  chainId: 56,
  latestBlock: latest.toString(),
  evaluatedAtBlock: report.evaluatedAtBlock,
  confirmationOffset: confirmationOffset.toString(),
  rpcEndpoints: RPC_URLS.map(url => new URL(url).host),
  // Count successful use of a secondary endpoint, not every failed primary attempt.
  rpcFallbackEvents: rpcFallbackSuccesses,
  rpcFallbackSuccesses,
  rpcEndpointErrors: rpcErrors.length,
  rpcCallReverts,
  rpcRateLimitRetries,
  rpcErrorCounts,
  inputCandidateCount: report.inputCandidateCount,
  uniqueCandidateCount: report.uniqueCandidateCount,
  scanned: report.scanned,
  errors: report.errors,
  accountsWithDebt: report.accountsWithDebt,
  accountsWithCollateral: report.accountsWithCollateral,
  shortfallAccounts: report.shortfallAccounts,
  oraclePriceBlockTag: oraclePrices?.blockTag || null,
  oraclePriceError,
  shortfallCandidates: reconciled
    .filter(item => item.healthStatus === "shortfall")
    .map(item => ({
      account: item.account,
      shortfallRaw: item.shortfallRaw,
      debtUsdWad: item.debtUsdWad ?? null,
      collateralUsdWad: item.collateralUsdWad ?? null,
      balanceReconciliation: item.balanceReconciliation ?? "unverified_oracle_unavailable",
      balanceReconciliationReason: item.balanceReconciliationReason ?? null,
      debtMarketCount: item.debtMarketCount,
      collateralMarketCount: item.collateralMarketCount,
      debtPositions: item.debtPositions,
      collateralPositions: item.collateralPositions
    })),
  scanErrors: report.results
    .filter(item => item.healthStatus === "scan_error")
    .map(item => ({ account: item.account, error: item.error })),
  reconciledShortfallAccounts: reconciled.filter(item => item.healthStatus === "shortfall" && item.balanceReconciliation === "consistent_for_next_gate").length,
  deepCandidateScreens,
  deepCandidateLimit,
  limitations: report.limitations.concat([
    "Aggregate shortfall is cross-checked against same-block oracle-valued debt and collateral positions; mismatches fail closed.",
    "This is a live health/position recheck only; no liquidation permission, DEX quote, gas, net profit, fork simulation, or transaction execution is inferred."
  ])
};
console.log(JSON.stringify(summary, null, 2));
// Partial scans remain explicit in the JSON report and workflow summary.
 // Preserve verified accounts for downstream fork screening; never convert errors into healthy results.
