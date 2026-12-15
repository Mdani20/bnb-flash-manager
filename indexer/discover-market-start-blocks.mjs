import { discoverMarketDeploymentBlocks } from "./market-start-blocks.js";
import { isArchiveStateUnavailable, isTransientTransportFailure } from "./rpc-errors.js";

const UNITROLLER = "0xfd36e2c2a6789db23113685031d7f16329158384";
const DEFAULT_ARCHIVE_RPC_URLS = [
  "https://bnb.api.onfinality.io/public",
  "https://rpc.solidrpc.io/public/evm/56",
  "https://bsc-rpc.blockreq.com/v1/rpc/public"
];
const DEFAULT_RPC_URLS = [
  ...DEFAULT_ARCHIVE_RPC_URLS,
  "https://bsc-dataseed.binance.org",
  "https://bsc-dataseed1.binance.org",
  "https://bsc-dataseed2.binance.org",
  "https://bsc-dataseed3.binance.org"
];
const configured = (process.env.BSC_RPC_URLS || process.env.BSC_RPC_URL || "")
  .split(",").map(value => value.trim()).filter(Boolean);
const RPC_URLS = [...new Set([...configured, ...DEFAULT_RPC_URLS])];
let requestId = 0;
let lastRpcStartedAt = 0;
const configuredRpcInterval = Number(process.env.RPC_MIN_INTERVAL_MS || 600);
const RPC_MIN_INTERVAL_MS = Number.isFinite(configuredRpcInterval)
  ? Math.max(100, Math.min(5000, configuredRpcInterval)) : 600;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function waitForRpcSlot() {
  const wait = Math.max(0, lastRpcStartedAt + RPC_MIN_INTERVAL_MS - Date.now());
  if (wait) await sleep(wait);
  lastRpcStartedAt = Date.now();
}
const endpointHost = endpoint => {
  try { return new URL(endpoint).host; } catch { return "invalid-rpc-url"; }
};

async function rpc(method, params) {
  const failures = [];
  // Historical code reads must stay on archive-capable endpoints. Never route
  // an old eth_getCode request to ordinary pruned public dataseed nodes.
  const endpoints = method === "eth_getCode"
    ? [...new Set([...configured, ...DEFAULT_ARCHIVE_RPC_URLS])]
    : RPC_URLS;

  for (const endpoint of endpoints) {
    const maxAttemptsForEndpoint = 5;
    for (let attempt = 0; attempt < maxAttemptsForEndpoint; attempt++) {
      try {
        await waitForRpcSlot();
        const response = await fetch(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: ++requestId, method, params }),
          signal: AbortSignal.timeout(20000)
        });
        if (!response.ok) {
          const error = new Error("RPC HTTP " + response.status);
          const retryAfter = Number(response.headers.get("retry-after"));
          if (Number.isFinite(retryAfter) && retryAfter > 0) {
            error.retryAfterMs = Math.min(30000, retryAfter * 1000);
          }
          throw error;
        }
        const payload = await response.json();
        if (payload.error) throw new Error(method + " RPC error: " + JSON.stringify(payload.error));
        if (!("result" in payload)) throw new Error(method + " returned no result");
        return payload.result;
      } catch (error) {
        failures.push(endpointHost(endpoint) + ": " + String(error));
        if (isArchiveStateUnavailable(error)) break;
        if (!isTransientTransportFailure(error) || attempt === maxAttemptsForEndpoint - 1) break;
        const delay = error.retryAfterMs || Math.min(1000 * (2 ** attempt), 15000);
        await sleep(delay);
      }
    }
  }

  const archiveFailures = failures.filter(item => isArchiveStateUnavailable(item));
  const rateLimited = failures.some(item => /HTTP 429|rate.?limit|limit exceeded/i.test(item));
  if (method === "eth_getCode" && archiveFailures.length) {
    throw new Error(
      method + " could not read historical state. Archive-state capability failed on one or more endpoints. " +
      "Provider diagnostics: " + failures.join(" | ")
    );
  }
  if (method === "eth_getCode" && rateLimited) {
    throw new Error(
      "Archive RPC providers rate-limited historical eth_getCode. The discovery job now paces requests and retries 429 responses; " +
      "if this persists, increase RPC_MIN_INTERVAL_MS or use a higher-throughput archive tier. " +
      "Provider diagnostics: " + failures.join(" | ")
    );
  }
  throw new Error(method + " failed across configured RPC endpoints: " + failures.join(" | "));
}

async function discoverMarkets() {
  const all = [];
  const limit = 100;
  let page = 0;
  let total = Infinity;
  while (all.length < total && page < 20) {
    const response = await fetch(
      "https://api.venus.io/markets?chainId=56&limit=" + limit + "&page=" + page,
      { headers: { "accept-version": "stable" }, signal: AbortSignal.timeout(15000) }
    );
    if (!response.ok) throw new Error("Venus API HTTP " + response.status);
    const payload = await response.json();
    const rows = Array.isArray(payload) ? payload : payload.result;
    if (!Array.isArray(rows)) throw new Error("Unexpected Venus API markets response");
    total = Number(payload.total ?? rows.length);
    all.push(...rows);
    if (rows.length < limit) break;
    page++;
  }
  if (!Number.isSafeInteger(total) || total < 0 || all.length < total) {
    throw new Error("Venus API market pagination was incomplete");
  }
  const core = all.filter(m =>
    /^0x[a-fA-F0-9]{40}$/.test(m.address || "") &&
    String(m.chainId ?? "56") === "56" &&
    String(m.poolComptrollerAddress || "").toLowerCase() === UNITROLLER
  ).map(m => ({
    address: m.address.toLowerCase(),
    symbol: m.symbol || m.underlyingSymbol || m.name || "unknown"
  }));
  const unique = [...new Map(core.map(m => [m.address, m])).values()];
  if (!unique.length || unique.length > 200) {
    throw new Error("Discovered BNB Core market count is outside the safe range");
  }
  return unique;
}

const chainId = await rpc("eth_chainId", []);
if (typeof chainId !== "string" || BigInt(chainId) !== 56n) {
  throw new Error("Configured RPC is not BNB Chain 56");
}

let pinnedBlock;
let pinMethod;
try {
  const finalized = await rpc("eth_getBlockByNumber", ["finalized", false]);
  if (!finalized?.number) throw new Error("Finalized block tag unavailable");
  pinnedBlock = Number(BigInt(finalized.number));
  pinMethod = "finalized";
} catch {
  const latest = Number(BigInt(await rpc("eth_blockNumber", [])));
  const depth = Number.isInteger(Number(process.env.FINALITY_BLOCKS))
    ? Math.max(1, Math.min(200, Number(process.env.FINALITY_BLOCKS)))
    : 15;
  pinnedBlock = Math.max(0, latest - depth);
  pinMethod = "latest-minus-confirmations";
}
if (!Number.isSafeInteger(pinnedBlock) || pinnedBlock < 0) {
  throw new Error("Could not establish a valid pinned BNB block");
}

const markets = await discoverMarkets();
const boundaries = await discoverMarketDeploymentBlocks({
  rpc,
  markets,
  latestBlock: pinnedBlock,
  concurrency: 1
});
const manifest = {
  status: "verified",
  chainId: 56,
  unitroller: UNITROLLER,
  pinnedBlock,
  pinMethod,
  marketDiscoverySource: "Venus API (addresses and labels only)",
  deploymentBoundaryMethod: "binary-search eth_getCode with verification at deploymentBlock and deploymentBlock-1",
  marketsDiscovered: boundaries.length,
  markets: boundaries
};
console.log(JSON.stringify(manifest, null, 2));
