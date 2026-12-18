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
const configured = (process.env.BSC_RPC_URLS || process.env.BSC_RPC_URL || "").split(",").map(value => value.trim()).filter(Boolean);
const RPC_URLS = [...new Set([...configured, ...DEFAULT_RPC_URLS])];
let endpointCursor = 0;
let requestId = 0;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const transient = error => /HTTP (429|500|502|503|504)|rate.?limit|limit exceeded|timeout|temporar|overload|ECONNRESET|fetch failed|missing trie node|historical state unavailable|historical state.*not available|archive.*required|public endpoint only serves recent blocks|pruned/i.test(String(error));

async function rpc(method, params) {
  let lastError;
  const maxAttempts = Math.max(4, RPC_URLS.length * 2);
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const endpoint = RPC_URLS[endpointCursor++ % RPC_URLS.length];
    try {
      const response = await fetch(endpoint, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ jsonrpc: "2.0", id: ++requestId, method, params }), signal: AbortSignal.timeout(15000) });
      if (!response.ok) throw new Error("RPC HTTP " + response.status);
      const payload = await response.json();
      if (payload.error) throw new Error(method + " RPC error: " + JSON.stringify(payload.error));
      if (!("result" in payload)) throw new Error(method + " returned no result");
      return payload.result;
    } catch (error) {
      lastError = error;
      if (!transient(error) || attempt === maxAttempts - 1) break;
      await sleep(Math.min(1000 * 2 ** Math.floor(attempt / 2), 8000));
    }
  }
  throw new Error(method + " failed across configured RPC endpoints: " + String(lastError));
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
const boundaries = await discoverMarketDeploymentBlocks({ rpc, markets, latestBlock: pinnedBlock, concurrency: 2 });
const manifest = { status: "verified", chainId: 56, unitroller: UNITROLLER, pinnedBlock, pinMethod, marketDiscoverySource: "BNB Core Unitroller getAllMarkets() at pinned block; VToken symbols read at same block", deploymentBoundaryMethod: "binary-search eth_getCode with verification at deploymentBlock and deploymentBlock-1", marketsDiscovered: boundaries.length, markets: boundaries };
console.log(JSON.stringify(manifest, null, 2));
