import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { readAccruedAccountPositions } from "./liquidation-engine.js";

const ADDRESS = /^0x[a-fA-F0-9]{40}$/;
let rpcQueue = Promise.resolve();
let lastRpcStartedAt = 0;
function paceRpc(minIntervalMs = 750) {
  const next = rpcQueue.then(async () => {
    const wait = Math.max(0, minIntervalMs - (Date.now() - lastRpcStartedAt));
    if (wait) await new Promise(resolve => setTimeout(resolve, wait));
    lastRpcStartedAt = Date.now();
  });
  rpcQueue = next.catch(() => {});
  return next;
}
const COMPTROLLER = "0xfd36e2c2a6789db23113685031d7f16329158384";
const LIQUIDITY_SELECTOR = "0x5ec88c79";

// Venus Core vBNB represents native BNB and has no ERC-20 underlying() method.
// The underlying asset uses 18 decimals; vToken decimals are still read on-chain.
export const DEFAULT_NATIVE_MARKETS = Object.freeze({
  "0xa07c5b74c9b40447a954e1466938b865b6bbea36": 18
});

export function resolveNativeMarkets(overrides = {}) {
  if (!overrides || typeof overrides !== "object" || Array.isArray(overrides)) {
    throw new Error("Native market overrides must be an address-to-decimals object");
  }
  const merged = { ...DEFAULT_NATIVE_MARKETS };
  for (const [address, decimals] of Object.entries(overrides)) {
    const normalized = address.toLowerCase();
    if (!ADDRESS.test(normalized) || !Number.isInteger(decimals) || decimals < 0 || decimals > 36) {
      throw new Error("Invalid native market override");
    }
    merged[normalized] = decimals;
  }
  return merged;
}

export function extractCandidateAddresses(input) {
  const candidates = [];
  const excludedContracts = new Set();
  if (Array.isArray(input)) candidates.push(...input);
  else if (Array.isArray(input?.candidates)) candidates.push(...input.candidates);
  else if (Array.isArray(input?.markets)) {
    for (const market of input.markets) {
      const marketAddress = String(market?.address || "").toLowerCase();
      if (ADDRESS.test(marketAddress)) excludedContracts.add(marketAddress);
      for (const chunk of market.chunks || []) candidates.push(...(chunk.candidates || []));
    }
  } else {
    throw new Error("Candidate input must be an address array or a historical backfill report");
  }
  const normalized = [];
  for (const value of candidates) {
    const address = String(value || "").toLowerCase();
    if (!ADDRESS.test(address)) throw new Error("Candidate input contains an invalid address");
    if (address !== "0x0000000000000000000000000000000000000000" && !excludedContracts.has(address)) {
      normalized.push(address);
    }
  }
  return [...new Set(normalized)].sort();
}

function decodeLiquidity(result) {
  if (typeof result !== "string" || !/^0x[0-9a-f]{192}$/i.test(result)) {
    throw new Error("getAccountLiquidity returned malformed ABI data");
  }
  const words = result.slice(2).match(/.{64}/g);
  return {
    errorCode: BigInt("0x" + words[0]),
    liquidityRaw: BigInt("0x" + words[1]),
    shortfallRaw: BigInt("0x" + words[2])
  };
}

const hexBlock = block => "0x" + block.toString(16);

export async function inspectCandidateAtBlock({ rpc, account, blockNumber, nativeMarkets = DEFAULT_NATIVE_MARKETS }) {
  if (!ADDRESS.test(account || "")) throw new Error("Invalid candidate address");
  if (!Number.isSafeInteger(blockNumber) || blockNumber < 0) throw new Error("A fixed non-negative block number is required");
  const blockTag = hexBlock(blockNumber);
  const liquidityHex = await rpc("eth_call", [
    { to: COMPTROLLER, data: LIQUIDITY_SELECTOR + account.slice(2).padStart(64, "0") },
    blockTag
  ]);
  const liquidity = decodeLiquidity(liquidityHex);
  const positions = await readAccruedAccountPositions({
    rpc, comptroller: COMPTROLLER, account, blockTag, nativeMarkets
  });
  const debtPositions = positions.positions.filter(p => BigInt(p.borrowBalanceRaw) > 0n);
  const collateralPositions = positions.positions.filter(p => BigInt(p.underlyingBalanceRaw) > 0n);
  const status = liquidity.errorCode !== 0n ? "protocol_error" :
    liquidity.shortfallRaw > 0n ? "shortfall" : "healthy";
  return {
    account,
    evaluatedAtBlock: blockNumber,
    healthStatus: status,
    liquidityErrorCode: liquidity.errorCode.toString(),
    liquidityRaw: liquidity.liquidityRaw.toString(),
    shortfallRaw: liquidity.shortfallRaw.toString(),
    debtMarketCount: debtPositions.length,
    collateralMarketCount: collateralPositions.length,
    debtPositions,
    collateralPositions,
    positionAccounting: positions.accountingMode
  };
}

export async function scanCandidatesAtBlock({ rpc, candidates, blockNumber, nativeMarkets = DEFAULT_NATIVE_MARKETS, concurrency = 2 }) {
  if (!Array.isArray(candidates)) throw new Error("Candidates must be an array");
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 5) throw new Error("Concurrency must be between 1 and 5");
  const unique = extractCandidateAddresses(candidates);
  const results = new Array(unique.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, unique.length) }, async () => {
    while (next < unique.length) {
      const index = next++;
      const account = unique[index];
      try {
        results[index] = await inspectCandidateAtBlock({ rpc, account, blockNumber, nativeMarkets });
      } catch (error) {
        results[index] = {
          account, evaluatedAtBlock: blockNumber, healthStatus: "scan_error",
          error: String(error?.message || error)
        };
      }
    }
  });
  await Promise.all(workers);
  return {
    chainId: 56,
    evaluatedAtBlock: blockNumber,
    inputCandidateCount: candidates.length,
    uniqueCandidateCount: unique.length,
    scanned: results.filter(r => r.healthStatus !== "scan_error").length,
    errors: results.filter(r => r.healthStatus === "scan_error").length,
    accountsWithDebt: results.filter(r => r.debtMarketCount > 0).length,
    accountsWithCollateral: results.filter(r => r.collateralMarketCount > 0).length,
    shortfallAccounts: results.filter(r => r.healthStatus === "shortfall").length,
    results,
    limitations: [
      "All calls are pinned to the exact supplied block; no state-changing transactions are sent.",
      "Position detail covers markets returned by Comptroller getAssetsIn(account); aggregate getAccountLiquidity remains the protocol health signal.",
      "Shortfall is a screening result, not proof that a liquidation transaction is permitted or profitable.",
      "Failed accounts remain explicit scan_error records and are never treated as healthy."
    ]
  };
}

export async function jsonRpc(rpcUrl, method, params, fetchImpl = fetch, maxAttempts = 7) {
  let response;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      await paceRpc();
      response = await fetchImpl(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
      });
      if (response.ok) break;
      const retryable = [429, 500, 502, 503, 504].includes(response.status);
      if (!retryable || attempt === maxAttempts - 1) throw new Error("RPC HTTP " + response.status);
    } catch (error) {
      if (attempt === maxAttempts - 1 || !/429|500|502|503|504|timeout|temporar|overload|ECONNRESET|fetch failed/i.test(String(error?.message || error))) throw error;
    }
    await new Promise(resolve => setTimeout(resolve, Math.min(15000, 750 * (2 ** attempt)) + Math.floor(Math.random() * 250)));
  }
  if (!response?.ok) throw new Error("RPC request failed after retries");
  const payload = await response.json();
  if (payload.error) throw new Error(payload.error.message || "RPC error");
  return payload.result;
}

async function main() {
  const args = process.argv.slice(2);
  const value = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
  const inputPath = value("--candidates");
  const blockNumber = Number(value("--block"));
  const concurrency = Number(value("--concurrency") || 2);
  const rpcUrl = process.env.BSC_RPC_URL;
  if (!inputPath || !rpcUrl || !Number.isSafeInteger(blockNumber)) {
    throw new Error("Usage: BSC_RPC_URL=... node indexer/scan-candidate-health.mjs --candidates <backfill-report.json> --block <fixed-block> [--concurrency 2]");
  }
  const fallbackUrls = (process.env.BSC_RPC_FALLBACK_URLS || "")
    .split(",").map(item => item.trim()).filter(Boolean);
  const endpoints = [...new Set([rpcUrl, ...fallbackUrls])];
  const rpc = async (method, params) => {
    const failures = [];
    for (const endpoint of endpoints) {
      try { return await jsonRpc(endpoint, method, params, fetch, 2); }
      catch (error) {
        failures.push(String(error?.message || error));
        if (!/401|403|408|425|429|500|502|503|504|timeout|temporar|overload|ECONNRESET|fetch failed|rate.?limit|missing trie node|historical state unavailable|state is not available|pruned|archive data unavailable|historical data unavailable|header not found|ancient block|old block/i.test(String(error?.message || error))) throw error;
      }
    }
    throw new Error("RPC request failed across configured archive endpoints: " + failures.join(" | "));
  };
  const chainId = await rpc("eth_chainId", []);
  if (BigInt(chainId) !== 56n) throw new Error("RPC endpoint is not BNB Chain (chainId 56)");
  const input = JSON.parse(await readFile(resolve(inputPath), "utf8"));
  const candidates = extractCandidateAddresses(input);
  let nativeOverrides = {};
  const nativePath = value("--native-markets");
  if (nativePath) nativeOverrides = JSON.parse(await readFile(resolve(nativePath), "utf8"));
  const nativeMarkets = resolveNativeMarkets(nativeOverrides);
  const report = await scanCandidatesAtBlock({ rpc, candidates, blockNumber, nativeMarkets, concurrency });
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
}

if (process.argv[1] && import.meta.url === new URL("file://" + resolve(process.argv[1])).href) {
  main().catch(error => { process.stderr.write(String(error?.stack || error) + "\n"); process.exitCode = 1; });
}
