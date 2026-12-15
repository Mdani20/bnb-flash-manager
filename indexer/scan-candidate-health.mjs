import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { readAccruedAccountPositions } from "./liquidation-engine.js";

const ADDRESS = /^0x[a-fA-F0-9]{40}$/;
const COMPTROLLER = "0xfd36e2c2a6789db23113685031d7f16329158384";
const LIQUIDITY_SELECTOR = "0x5ec88c79";

export function extractBorrowerCandidateAddresses(input) {
  if (!input || !Array.isArray(input.accounts)) {
    throw new Error("Borrower-event selection requires a historical backfill report with accounts");
  }
  const borrowerEvents = new Set(["Borrow", "RepayBorrow"]);
  const addresses = [];
  for (const account of input.accounts) {
    const eventTypes = Object.values(account?.markets || {}).flatMap(market =>
      Object.entries(market?.eventTypes || {})
        .filter(([eventName, count]) => borrowerEvents.has(eventName) && Number(count) > 0)
        .map(([eventName]) => eventName)
    );
    if (eventTypes.length) addresses.push(account?.address);
  }
  return extractCandidateAddresses(addresses);
}

export function extractCandidateAddresses(input) {
  const candidates = [];
  if (Array.isArray(input)) candidates.push(...input);
  else if (Array.isArray(input?.candidates)) candidates.push(...input.candidates);
  else if (Array.isArray(input?.accounts)) {
    for (const account of input.accounts) candidates.push(account?.address);
  }
  else if (Array.isArray(input?.markets)) {
    for (const market of input.markets) {
      for (const chunk of market.chunks || []) candidates.push(...(chunk.candidates || []));
    }
  } else {
    throw new Error("Candidate input must be an address array or a historical backfill report");
  }
  const normalized = [];
  for (const value of candidates) {
    const address = String(value || "").toLowerCase();
    if (!ADDRESS.test(address)) throw new Error("Candidate input contains an invalid address");
    if (address !== "0x0000000000000000000000000000000000000000") normalized.push(address);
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

export async function inspectCandidateAtBlock({ rpc, account, blockNumber, nativeMarkets = {} }) {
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

export async function scanCandidatesAtBlock({ rpc, candidates, blockNumber, nativeMarkets = {}, concurrency = 2 }) {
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

export async function jsonRpc(rpcUrl, method, params, fetchImpl = fetch) {
  const response = await fetchImpl(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
  });
  if (!response.ok) throw new Error("RPC HTTP " + response.status);
  const payload = await response.json();
  if (payload.error) throw new Error(payload.error.message || "RPC error");
  return payload.result;
}

async function main() {
  const args = process.argv.slice(2);
  const value = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
  const inputPath = value("--candidates");
  const borrowerEventsOnly = args.includes("--borrower-events-only");
  const blockNumber = Number(value("--block"));
  const concurrency = Number(value("--concurrency") || 2);
  const rpcUrl = process.env.BSC_RPC_URL;
  if (!inputPath || !rpcUrl || !Number.isSafeInteger(blockNumber)) {
    throw new Error("Usage: BSC_RPC_URL=... node indexer/scan-candidate-health.mjs --candidates <backfill-report.json> --block <fixed-block> [--concurrency 2]");
  }
  const chainId = await jsonRpc(rpcUrl, "eth_chainId", []);
  if (BigInt(chainId) !== 56n) throw new Error("RPC endpoint is not BNB Chain (chainId 56)");
  const input = JSON.parse(await readFile(resolve(inputPath), "utf8"));
  const candidates = borrowerEventsOnly
    ? extractBorrowerCandidateAddresses(input)
    : extractCandidateAddresses(input);
  let nativeMarkets = {};
  const nativePath = value("--native-markets");
  if (nativePath) nativeMarkets = JSON.parse(await readFile(resolve(nativePath), "utf8"));
  const rpc = (method, params) => jsonRpc(rpcUrl, method, params);
  const report = await scanCandidatesAtBlock({ rpc, candidates, blockNumber, nativeMarkets, concurrency });
  report.candidateSelection = borrowerEventsOnly ? "Borrow and RepayBorrow event participants only" : "all event-derived participants";
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
}

if (process.argv[1] && import.meta.url === new URL("file://" + resolve(process.argv[1])).href) {
  main().catch(error => { process.stderr.write(String(error?.stack || error) + "\n"); process.exitCode = 1; });
}
