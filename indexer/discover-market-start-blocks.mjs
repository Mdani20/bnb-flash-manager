import { discoverMarketDeploymentBlocks } from "./market-start-blocks.js";
import { getCoreMarketAddressesFromComptroller, decodeAbiString } from "./venus-market-discovery.js";
import { venusLiquidatorSelector as selector } from "./venus-liquidator-verifier.js";

const UNITROLLER = "0xfd36e2c2a6789db23113685031d7f16329158384";
const DEFAULT_RPC_URLS = [
  "https://bnb.api.onfinality.io/public",
  "https://rpc.solidrpc.io/public/evm/56",
  "https://bsc-rpc.blockreq.com/v1/rpc/public",
  "https://bsc-dataseed.binance.org",
  "https://bsc-dataseed1.binance.org",
  "https://bsc-dataseed2.binance.org",
  "https://bsc-dataseed3.binance.org"
];
const configuredArchive = (
  process.env.BSC_ARCHIVE_RPC_URL ||
  process.env.BSC_RPC_URL ||
  (process.env.BSC_RPC_URLS || "").split(",")[0]
).trim();
const configured = (process.env.BSC_RPC_URLS || process.env.BSC_RPC_URL || configuredArchive)
  .split(",").map(value => value.trim()).filter(Boolean);
const RPC_URLS = [...new Set([...configured, ...DEFAULT_RPC_URLS])];
let endpointCursor = 0;
let requestId = 0;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const transient = error => /HTTP (429|500|502|503|504)|rate.?limit|limit exceeded|timeout|temporar|overload|ECONNRESET|fetch failed/i.test(String(error));
const hostOf = endpoint => {
  try { return new URL(endpoint).host; } catch { return "invalid-endpoint"; }
};

async function rpc(method, params) {
  // Historical state is only valid when served by the explicitly configured
  // archive endpoint. Never silently fall back to ordinary public RPC nodes.
  const historicalStateRead = method === "eth_getCode";
  const endpoints = historicalStateRead
    ? (configuredArchive ? [configuredArchive] : [])
    : RPC_URLS;
  if (!endpoints.length) {
    throw new Error("BSC_ARCHIVE_RPC_URL is required for historical eth_getCode; refusing to use public RPC fallbacks");
  }

  const failures = [];
  for (const endpoint of endpoints) {
    // Retry transient transport/HTTP failures on the same archive endpoint.
    // Never retry deterministic JSON-RPC errors such as missing/pruned trie state.
    const maxAttempts = historicalStateRead ? 8 : Math.max(2, endpoints.length);
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const response = await fetch(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: ++requestId, method, params }),
          signal: AbortSignal.timeout(20000)
        });
        if (!response.ok) {
          const error = new Error("HTTP " + response.status);
          error.httpStatus = response.status;
          const retryAfter = response.headers.get("retry-after");
          if (retryAfter) {
            const seconds = Number(retryAfter);
            const dateDelay = Date.parse(retryAfter) - Date.now();
            error.retryAfterMs = Number.isFinite(seconds)
              ? Math.max(0, seconds * 1000)
              : Number.isFinite(dateDelay) ? Math.max(0, dateDelay) : null;
          }
          throw error;
        }
        const payload = await response.json();
        if (payload.error) {
          const rpcError = new Error(method + " RPC error: " + JSON.stringify(payload.error));
          rpcError.rpcCode = payload.error.code;
          rpcError.rpcMessage = payload.error.message;
          throw rpcError;
        }
        if (!("result" in payload)) throw new Error(method + " returned no result");
        return payload.result;
      } catch (error) {
        const blockTag = historicalStateRead && params?.[1] ? String(params[1]) : null;
        failures.push({
          host: hostOf(endpoint),
          method,
          ...(blockTag ? { blockTag } : {}),
          ...(Number.isInteger(error.rpcCode) ? { code: error.rpcCode } : {}),
          ...(Number.isInteger(error.httpStatus) ? { httpStatus: error.httpStatus } : {}),
          ...(Number.isFinite(error.retryAfterMs) ? { retryAfterMs: error.retryAfterMs } : {}),
          message: error.rpcMessage || String(error)
        });
        // missing trie node / pruned state is deterministic for this endpoint
        // and block. Do not retry it or disguise it by rotating to a public RPC.
        // HTTP 429 is a provider quota signal, not a transient failure to hammer.
        // Stop immediately and let the operator resume after the quota window resets.
        if (error.httpStatus === 429 || !transient(error) || attempt === maxAttempts - 1) break;
        const backoffMs = Math.min(1000 * 2 ** attempt, 12000);
        // Honor Retry-After exactly when the provider supplies it. Capping this
        // value caused retries to hit the provider again before its quota window reset.
        const retryDelayMs = Number.isFinite(error.retryAfterMs)
          ? Math.max(backoffMs, error.retryAfterMs)
          : backoffMs;
        await sleep(Math.max(backoffMs, retryDelayMs));
      }
    }
    if (historicalStateRead) break;
  }

  throw new Error(
    method + " failed" +
    (historicalStateRead ? " on the configured archive endpoint" : " across configured RPC endpoints") +
    ": " + JSON.stringify(failures)
  );
}

async function discoverMarkets(blockTag) {
  const addresses = await getCoreMarketAddressesFromComptroller({ rpc, comptroller: UNITROLLER, blockTag });
  const markets = new Array(addresses.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(5, addresses.length) }, async () => {
    while (next < addresses.length) {
      const index = next++;
      const address = addresses[index];
      try {
        const encoded = await rpc("eth_call", [{ to: address, data: selector("symbol()") }, blockTag]);
        markets[index] = { address, symbol: decodeAbiString(encoded) };
      } catch {
        markets[index] = { address, symbol: "UNKNOWN_" + address.slice(-6) };
      }
    }
  });
  await Promise.all(workers);
  if (!markets.length || markets.length > 200) throw new Error("BNB Core Comptroller market count is outside the safe range");
  return markets;
}

const chainId = await rpc("eth_chainId", []);
if (typeof chainId !== "string" || BigInt(chainId) !== 56n) throw new Error("Configured RPC is not BNB Chain 56");
let pinnedBlock;
let pinMethod;
try {
  const finalized = await rpc("eth_getBlockByNumber", ["finalized", false]);
  if (!finalized?.number) throw new Error("Finalized block tag unavailable");
  pinnedBlock = Number(BigInt(finalized.number));
  pinMethod = "finalized";
} catch {
  const latest = Number(BigInt(await rpc("eth_blockNumber", [])));
  const depth = Number.isInteger(Number(process.env.FINALITY_BLOCKS)) ? Math.max(1, Math.min(200, Number(process.env.FINALITY_BLOCKS))) : 15;
  pinnedBlock = Math.max(0, latest - depth);
  pinMethod = "latest-minus-confirmations";
}
if (!Number.isSafeInteger(pinnedBlock) || pinnedBlock < 0) throw new Error("Could not establish a valid pinned BNB block");
const markets = await discoverMarkets("0x" + pinnedBlock.toString(16));
const boundaries = await discoverMarketDeploymentBlocks({ rpc, markets, latestBlock: pinnedBlock, concurrency: 1 });
const manifest = { status: "verified", chainId: 56, unitroller: UNITROLLER, pinnedBlock, pinMethod, marketDiscoverySource: "BNB Core Unitroller getAllMarkets() at pinned block; VToken symbols read at same block", deploymentBoundaryMethod: "binary-search eth_getCode with verification at deploymentBlock and deploymentBlock-1", marketsDiscovered: boundaries.length, markets: boundaries };
console.log(JSON.stringify(manifest, null, 2));
