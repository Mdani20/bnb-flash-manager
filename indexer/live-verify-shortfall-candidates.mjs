import { scanCandidatesAtBlock, jsonRpc } from "./scan-candidate-health.mjs";

const RPC_URL = process.env.BSC_RPC_URL || "https://bsc-dataseed.binance.org";
const rawCandidates = process.env.VENUS_CANDIDATES_JSON;
if (!rawCandidates) throw new Error("VENUS_CANDIDATES_JSON is required");
let candidates;
try { candidates = JSON.parse(rawCandidates); }
catch { throw new Error("VENUS_CANDIDATES_JSON must be valid JSON"); }
if (!Array.isArray(candidates) || candidates.length < 1 || candidates.length > 25) {
  throw new Error("VENUS_CANDIDATES_JSON must contain 1-25 candidate addresses");
}

const chainId = await jsonRpc(RPC_URL, "eth_chainId", []);
if (BigInt(chainId) !== 56n) throw new Error("RPC endpoint is not BNB Chain 56");
const latest = BigInt(await jsonRpc(RPC_URL, "eth_blockNumber", []));
const confirmationOffset = 15n;
if (latest <= confirmationOffset) throw new Error("Insufficient BNB block height");
const blockNumber = Number(latest - confirmationOffset);
const rpc = (method, params) => jsonRpc(RPC_URL, method, params);
const report = await scanCandidatesAtBlock({
  rpc, candidates, blockNumber, concurrency: 2
});
const summary = {
  status: report.errors === 0 ? "live_scan_complete" : "live_scan_partial",
  chainId: 56,
  latestBlock: latest.toString(),
  evaluatedAtBlock: report.evaluatedAtBlock,
  confirmationOffset: confirmationOffset.toString(),
  inputCandidateCount: report.inputCandidateCount,
  uniqueCandidateCount: report.uniqueCandidateCount,
  scanned: report.scanned,
  errors: report.errors,
  accountsWithDebt: report.accountsWithDebt,
  accountsWithCollateral: report.accountsWithCollateral,
  shortfallAccounts: report.shortfallAccounts,
  shortfallCandidates: report.results
    .filter(item => item.healthStatus === "shortfall")
    .map(item => ({
      account: item.account,
      shortfallRaw: item.shortfallRaw,
      debtMarketCount: item.debtMarketCount,
      collateralMarketCount: item.collateralMarketCount,
      debtPositions: item.debtPositions,
      collateralPositions: item.collateralPositions
    })),
  scanErrors: report.results
    .filter(item => item.healthStatus === "scan_error")
    .map(item => ({ account: item.account, error: item.error })),
  limitations: report.limitations.concat([
    "This is a live health/position recheck only; no liquidation permission, DEX quote, gas, net profit, fork simulation, or transaction execution is inferred."
  ])
};
console.log(JSON.stringify(summary, null, 2));
if (report.errors > 0) process.exitCode = 2;
