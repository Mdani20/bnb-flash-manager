import { scanCandidatesAtBlock, jsonRpc } from "./scan-candidate-health.mjs";
import { readCoreMarketPrices } from "./liquidation-engine.js";
import { VENUS_LIQUIDATOR_ADDRESSES } from "./venus-liquidator-verifier.js";

const NATIVE_MARKETS = {
  [VENUS_LIQUIDATOR_ADDRESSES.vBnb.toLowerCase()]: 18
};
const COMPTROLLER = "0xfd36e2c2a6789db23113685031d7f16329158384";
const WAD = 10n ** 18n;

const RPC_URLS = (process.env.BSC_RPC_URLS || process.env.BSC_RPC_URL || "https://bsc-dataseed.binance.org,https://bsc-rpc.publicnode.com")
  .split(",").map(value => value.trim()).filter(Boolean);
if (!RPC_URLS.length) throw new Error("At least one public BNB RPC URL is required");
const rawCandidates = process.env.VENUS_CANDIDATES_JSON;
if (!rawCandidates) throw new Error("VENUS_CANDIDATES_JSON is required");
let candidates;
try { candidates = JSON.parse(rawCandidates); }
catch { throw new Error("VENUS_CANDIDATES_JSON must be valid JSON"); }
if (!Array.isArray(candidates) || candidates.length < 1 || candidates.length > 25) {
  throw new Error("VENUS_CANDIDATES_JSON must contain 1-25 candidate addresses");
}

const rpcErrors = [];
async function rpc(method, params) {
  for (const url of RPC_URLS) {
    try {
      const result = await jsonRpc(url, method, params);
      if (method === "eth_call" && (typeof result !== "string" || result === "0x")) {
        const target = params?.[0]?.to || "unknown-target";
        const selector = String(params?.[0]?.data || "").slice(0, 10) || "unknown-selector";
        throw new Error("Malformed eth_call result for " + target + " selector " + selector);
      }
      return result;
    } catch (error) {
      rpcErrors.push({ endpoint: new URL(url).host, method, error: String(error?.message || error).slice(0, 180) });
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
const blockNumber = Number(latest - confirmationOffset);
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
    sum + BigInt(position.borrowBalanceRaw) * BigInt(oraclePrices.prices[position.market.toLowerCase()] || "0") / WAD, 0n);
  const collateralUsdWad = (item.collateralPositions || []).reduce((sum, position) =>
    sum + BigInt(position.underlyingBalanceRaw) * BigInt(oraclePrices.prices[position.market.toLowerCase()] || "0") / WAD, 0n);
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
const summary = {
  status: report.errors === 0 ? "live_scan_complete" : "live_scan_partial",
  chainId: 56,
  latestBlock: latest.toString(),
  evaluatedAtBlock: report.evaluatedAtBlock,
  confirmationOffset: confirmationOffset.toString(),
  rpcEndpoints: RPC_URLS.map(url => new URL(url).host),
  rpcFallbackEvents: rpcErrors.length,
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
  limitations: report.limitations.concat([
    "Aggregate shortfall is cross-checked against same-block oracle-valued debt and collateral positions; mismatches fail closed.",
    "This is a live health/position recheck only; no liquidation permission, DEX quote, gas, net profit, fork simulation, or transaction execution is inferred."
  ])
};
console.log(JSON.stringify(summary, null, 2));
if (report.errors > 0) process.exitCode = 2;
