import { discoverMarketDeploymentBlocks } from "./market-start-blocks.js";
import { createRpcRequester } from "./rpc-retry-policy.mjs";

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
// If an archive endpoint is explicitly configured, keep historical eth_getCode
// on that endpoint only. Mixing pruned public RPCs into the failover pool can
// turn a valid archive setup into a false failure (missing trie node).
const RPC_URLS = configured.length ? [...new Set(configured)] : DEFAULT_RPC_URLS;
const rpc = createRpcRequester({
  urls: RPC_URLS,
  // Archive endpoints commonly enforce per-second limits. Pace all discovery
  // requests and cool down a throttled host before sending it another request.
  minIntervalMs: 350,
  maxAttempts: Math.max(6, RPC_URLS.length * 3),
  timeoutMs: 15000
});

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
  // Each market boundary requires ~log2(chain height) historical reads.
  // A small bounded pool avoids serializing dozens of markets while limiting RPC pressure.
  // Deployment boundaries are RPC-intensive; serialize reads to avoid archive-provider 429 bursts.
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
