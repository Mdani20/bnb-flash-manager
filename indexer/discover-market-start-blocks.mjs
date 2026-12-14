import { discoverMarketDeploymentBlocks } from "./market-start-blocks.js";
import { isArchiveStateUnavailable, isTransientTransportFailure } from "./rpc-errors.js";

const UNITROLLER = "0xfd36e2c2a6789db23113685031d7f16329158384";
const DEFAULT_RPC_URLS = [
  // Archive-capable public gateways first; historical eth_getCode requires archive state.
  "https://bnb.api.onfinality.io/public",
  "https://rpc.solidrpc.io/public/evm/56",
  "https://bsc-rpc.blockreq.com/v1/rpc/public",
  // Standard public nodes remain useful for chain ID and recent-block reads.
  "https://bsc-dataseed.binance.org",
  "https://bsc-dataseed1.binance.org",
  "https://bsc-dataseed2.binance.org",
  "https://bsc-dataseed3.binance.org"
];
const configured = (process.env.BSC_RPC_URLS || process.env.BSC_RPC_URL || "")
  .split(",").map(value => value.trim()).filter(Boolean);
const RPC_URLS = [...new Set([...configured, ...DEFAULT_RPC_URLS])];
let requestId = 0;

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const endpointHost = endpoint => {
  try { return new URL(endpoint).host; } catch { return "invalid-rpc-url"; }
};

async function rpc(method, params) {
  const failures = [];
  for (const endpoint of RPC_URLS) {
    // An archive-state error is specific to that endpoint. Do not retry the same
    // provider or waste time cycling through it as if it were a network timeout.
    const maxAttemptsForEndpoint = 2;
    for (let attempt = 0; attempt < maxAttemptsForEndpoint; attempt++) {
      try {
        const response = await fetch(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: ++requestId, method, params }),
          signal: AbortSignal.timeout(15000)
        });
        if (!response.ok) throw new Error("RPC HTTP " + response.status);
        const payload = await response.json();
        if (payload.error) throw new Error(method + " RPC error: " + JSON.stringify(payload.error));
        if (!("result" in payload)) throw new Error(method + " returned no result");
        return payload.result;
      } catch (error) {
        const message = String(error);
        failures.push(endpointHost(endpoint) + ": " + message);
        if (isArchiveStateUnavailable(error)) break;
        if (!isTransientTransportFailure(error) || attempt === maxAttemptsForEndpoint - 1) break;
        await sleep(500 * (attempt + 1));
      }
    }
  }
  const archiveFailures = failures.filter(item => isArchiveStateUnavailable(item));
  if (method === "eth_getCode" && archiveFailures.length) {
    throw new Error(
      method + " could not read historical state. One or more RPC providers returned a pruned-state/missing-trie error. " +
      "Use a BNB Chain archive endpoint with historical eth_getCode support. Provider diagnostics: " +
      failures.join(" | ")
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
  concurrency: 2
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
