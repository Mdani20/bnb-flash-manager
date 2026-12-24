import { readAccruedAccountPositions, summarizeAccruedPositions } from "./liquidation-engine.js";

const STATE_KEY = "venus-readonly-watcher-v1";
const COMPTROLLER = "0xfd36e2c2a6789db23113685031d7f16329158384";
const LIQUIDITY_SELECTOR = "0x5ec88c79";
const ADDRESS = /^0x[a-f0-9]{40}$/i;

export function selectWatcherAddresses(state, limit = 20) {
  if (!Number.isInteger(limit) || limit < 1 || limit > 25) {
    throw new Error("limit must be an integer between 1 and 25");
  }
  const candidates = Array.isArray(state?.candidates) ? state.candidates : [];
  const tracked = Array.isArray(state?.tracked) ? state.tracked : [];
  const output = [];
  const seen = new Set();
  for (const item of [...candidates, ...tracked]) {
    const address = String(item?.address || "").toLowerCase();
    if (!ADDRESS.test(address) || address === "0x0000000000000000000000000000000000000000" || seen.has(address)) continue;
    seen.add(address);
    output.push(address);
    if (output.length >= limit) break;
  }
  return output;
}

function decodeLiquidity(data) {
  if (typeof data !== "string" || !/^0x[0-9a-f]{192}$/i.test(data)) {
    throw new Error("Malformed Comptroller getAccountLiquidity response");
  }
  const words = data.slice(2).match(/.{64}/g);
  return {
    errorCode: BigInt("0x" + words[0]),
    liquidityRaw: BigInt("0x" + words[1]),
    shortfallRaw: BigInt("0x" + words[2])
  };
}

export async function inspectWatcherCandidateAtBlock({ rpc, account, blockTag, nativeMarkets = {} }) {
  if (typeof rpc !== "function" || !ADDRESS.test(account || "") ||
      !/^0x[0-9a-f]+$/i.test(blockTag || "")) {
    throw new Error("A valid RPC, account and pinned blockTag are required");
  }
  const liquidityData = await rpc("eth_call", [
    { to: COMPTROLLER, data: LIQUIDITY_SELECTOR + account.slice(2).toLowerCase().padStart(64, "0") },
    blockTag
  ]);
  const liquidity = decodeLiquidity(liquidityData);
  if (liquidity.errorCode !== 0n) {
    return { account: account.toLowerCase(), healthStatus: "protocol_error",
      liquidityErrorCode: liquidity.errorCode.toString(), shortfallRaw: liquidity.shortfallRaw.toString() };
  }
  const positions = await readAccruedAccountPositions({
    rpc, comptroller: COMPTROLLER, account: account.toLowerCase(), blockTag, nativeMarkets
  });
  const summary = summarizeAccruedPositions(positions.positions);
  const hasDebtAndCollateral = summary.debtMarketCount > 0 && summary.collateralMarketCount > 0;
  const healthStatus = liquidity.shortfallRaw > 0n && hasDebtAndCollateral ? "shortfall" : "healthy";
  return {
    account: account.toLowerCase(),
    healthStatus,
    shortfallRaw: liquidity.shortfallRaw.toString(),
    liquidityRaw: liquidity.liquidityRaw.toString(),
    debtMarketCount: summary.debtMarketCount,
    collateralMarketCount: summary.collateralMarketCount,
    positionsBlockTag: blockTag
  };
}

export async function screenWatcherCandidateBatch({
  rpc, state, blockNumber, limit = 20, concurrency = 2, nativeMarkets = {}
}) {
  if (!Number.isSafeInteger(blockNumber) || blockNumber < 0) throw new Error("A fixed non-negative block number is required");
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 3) throw new Error("concurrency must be 1..3");
  const addresses = selectWatcherAddresses(state, limit);
  const blockTag = "0x" + blockNumber.toString(16);
  const results = new Array(addresses.length);
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(concurrency, addresses.length) }, async () => {
    while (cursor < addresses.length) {
      const index = cursor++;
      const account = addresses[index];
      try {
        results[index] = await inspectWatcherCandidateAtBlock({ rpc, account, blockTag, nativeMarkets });
      } catch (error) {
        results[index] = { account, healthStatus: "scan_error", error: String(error?.message || error).slice(0, 240) };
      }
    }
  }));
  const shortfallCandidates = results.filter(item => item.healthStatus === "shortfall").map(item => item.account);
  return {
    chainId: 56,
    evaluatedAtBlock: blockNumber,
    candidatesRequested: addresses.length,
    shortfallCandidates,
    shortfallCount: shortfallCandidates.length,
    healthyCount: results.filter(item => item.healthStatus === "healthy").length,
    protocolErrors: results.filter(item => item.healthStatus === "protocol_error").length,
    scanErrors: results.filter(item => item.healthStatus === "scan_error").length,
    results,
    execution: "disabled",
    persistence: "none",
    note: "Fresh same-block read-only health and accrued-position screening of the watcher KV list. No historical D1 rows are trusted and no transactions are submitted."
  };
}

export { STATE_KEY };
