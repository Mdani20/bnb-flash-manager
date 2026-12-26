import { getCoreMarketAddressesFromComptroller, decodeAbiString } from "./venus-market-discovery.js";
import { venusLiquidatorSelector as selector } from "./venus-liquidator-verifier.js";
import { fingerprintRuntimeCode, decodeRuntimeAddress, decodeFacetAddressResult } from "./venus-runtime-fingerprint.js";

const UNITROLLER = "0xfd36e2c2a6789db23113685031d7f16329158384";
const LIQUIDATOR = "0x0870793286aada55d39ce7f82fb2766e8004cf43";
const EXECUTE_FLASH_LOAN_SELECTOR = "0x5544ed9c";
const LIQUIDATION_SEIZE_SELECTOR = selector("liquidateCalculateSeizeTokens(address,address,address,uint256)");
const EIP1967_IMPLEMENTATION_SLOT = "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const DEFAULT_RPC_URLS = [
  "https://bsc-dataseed.binance.org",
  "https://bsc-dataseed1.binance.org",
  "https://bsc-dataseed2.binance.org",
  "https://bsc-dataseed3.binance.org"
];
const configured = (process.env.BSC_RPC_URLS || process.env.BSC_RPC_URL || "")
  .split(",").map(value => value.trim()).filter(Boolean);
const RPC_URLS = [...new Set([...configured, ...DEFAULT_RPC_URLS])];
let endpointIndex = 0;
let requestId = 0;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function rpc(method, params) {
  let lastError;
  const attempts = Math.max(4, RPC_URLS.length * 2);
  for (let attempt = 0; attempt < attempts; attempt++) {
    const endpoint = RPC_URLS[endpointIndex++ % RPC_URLS.length];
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
      lastError = error;
      const transient = /HTTP (429|500|502|503|504)|rate.?limit|limit exceeded|timeout|temporar|overload|ECONNRESET|fetch failed/i.test(String(error));
      if (!transient || attempt === attempts - 1) break;
      await sleep(Math.min(1000 * 2 ** Math.floor(attempt / 2), 8000));
    }
  }
  throw new Error(method + " failed across configured BNB RPC endpoints: " + String(lastError));
}

async function codeFingerprint(address, blockTag) {
  const code = await rpc("eth_getCode", [address, blockTag]);
  if (typeof code !== "string" || code === "0x") throw new Error("No runtime bytecode at " + address);
  return { address: address.toLowerCase(), ...fingerprintRuntimeCode(code) };
}
async function call(to, data, blockTag) {
  return rpc("eth_call", [{ to, data }, blockTag]);
}
async function readImplementation(address, blockTag) {
  const data = await call(address, selector("implementation()"), blockTag);
  return decodeRuntimeAddress(data, "implementation");
}
async function boundedMap(items, limit, fn) {
  const output = new Array(items.length);
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      output[index] = await fn(items[index], index);
    }
  }));
  return output;
}

const chainId = await rpc("eth_chainId", []);
if (chainId !== "0x38") throw new Error("Expected BNB Chain 56, received " + chainId);
const latest = BigInt(await rpc("eth_blockNumber", []));
const confirmations = 15n;
if (latest <= confirmations) throw new Error("Insufficient BNB block height");
const blockTag = "0x" + (latest - confirmations).toString(16);

// All runtime code, routing and implementation pointers in this report use this exact block.
const unitrollerRuntime = await codeFingerprint(UNITROLLER, blockTag);
const unitrollerImplementationWord = await rpc("eth_getStorageAt", [UNITROLLER, "0x" + "0".repeat(63) + "2", blockTag]);
const diamondImplementation = decodeRuntimeAddress(unitrollerImplementationWord, "comptrollerImplementation");
const diamondRuntime = await codeFingerprint(diamondImplementation, blockTag);
const facetWord = await call(UNITROLLER, "0xcdffacc6" + EXECUTE_FLASH_LOAN_SELECTOR.slice(2).padEnd(64, "0"), blockTag);
const facetRoute = decodeFacetAddressResult(facetWord);
const flashLoanFacet = facetRoute.facetAddress;
const flashLoanFacetRuntime = await codeFingerprint(flashLoanFacet, blockTag);
const marketFacetWord = await call(UNITROLLER, "0xcdffacc6" + LIQUIDATION_SEIZE_SELECTOR.slice(2).padEnd(64, "0"), blockTag);
const marketFacetRoute = decodeFacetAddressResult(marketFacetWord);
const marketFacetRuntime = await codeFingerprint(marketFacetRoute.facetAddress, blockTag);

const liquidatorProxyRuntime = await codeFingerprint(LIQUIDATOR, blockTag);
const liquidatorSlot = await rpc("eth_getStorageAt", [LIQUIDATOR, EIP1967_IMPLEMENTATION_SLOT, blockTag]);
if (typeof liquidatorSlot !== "string" || !/^0x[0-9a-f]{64}$/i.test(liquidatorSlot)) {
  throw new Error("Malformed Liquidator EIP-1967 implementation slot");
}
const liquidatorImplementation = decodeRuntimeAddress("0x" + liquidatorSlot.slice(-64), "Liquidator implementation");
const liquidatorImplementationRuntime = await codeFingerprint(liquidatorImplementation, blockTag);

const marketAddresses = await getCoreMarketAddressesFromComptroller({ rpc, comptroller: UNITROLLER, blockTag });
const markets = await boundedMap(marketAddresses, 4, async address => {
  const [symbolResult, proxyRuntime] = await Promise.all([
    call(address, selector("symbol()"), blockTag).catch(() => null),
    codeFingerprint(address, blockTag)
  ]);
  let symbol = "unknown";
  if (symbolResult) {
    try { symbol = decodeAbiString(symbolResult); } catch { symbol = "symbol_decode_failed"; }
  }
  if (symbol.toLowerCase() === "vbnb") {
    return { address: address.toLowerCase(), symbol, marketType: "standalone_VBNB", proxyRuntime };
  }
  try {
    const implementation = await readImplementation(address, blockTag);
    const implementationRuntime = await codeFingerprint(implementation, blockTag);
    return { address: address.toLowerCase(), symbol, marketType: "VBep20Delegator", proxyRuntime, implementationRuntime };
  } catch (error) {
    return {
      address: address.toLowerCase(), symbol, marketType: "implementation_unresolved",
      proxyRuntime, implementationStatus: String(error).slice(0, 220)
    };
  }
});

const uniqueDelegates = new Map();
for (const market of markets) {
  if (market.implementationRuntime) uniqueDelegates.set(market.implementationRuntime.address, market.implementationRuntime);
}
console.log(JSON.stringify({
  status: "runtime_fingerprints_captured",
  chainId: "56",
  blockTag,
  latestBlock: latest.toString(),
  confirmationOffset: confirmations.toString(),
  rpcHosts: [...new Set(RPC_URLS.map(url => new URL(url).host))],
  unitroller: { proxyRuntime: unitrollerRuntime, diamondImplementation, diamondRuntime },
  flashLoanFacet: { selector: EXECUTE_FLASH_LOAN_SELECTOR, address: flashLoanFacet, selectorPosition: facetRoute.selectorPosition, runtime: flashLoanFacetRuntime },
  marketFacet: { selector: LIQUIDATION_SEIZE_SELECTOR, address: marketFacetRoute.facetAddress, selectorPosition: marketFacetRoute.selectorPosition, runtime: marketFacetRuntime },
  liquidator: { proxyRuntime: liquidatorProxyRuntime, implementation: liquidatorImplementation, implementationRuntime: liquidatorImplementationRuntime },
  markets: {
    discoveredCount: markets.length,
    vTokenMarkets: markets,
    uniqueDelegateImplementations: [...uniqueDelegates.values()]
  },
  limitations: [
    "Runtime hashes are fingerprints only. They are not a source verification or a match to a reproducible compiler artifact.",
    "The report does not prove callback ABI, Venus authorization for a future project Executor, liquidation eligibility, gas, or profitability.",
    "All observations in this report share one pinned block, but each address still requires an independently reproducible source/build comparison.",
    "VBNB is a standalone contract; ERC-20 VBep20Delegator markets expose implementation(). Any unresolved implementation must remain a hard blocker.",
    "This script uses eth_chainId, eth_blockNumber, eth_getCode, eth_getStorageAt and eth_call only. It never signs or submits a transaction."
  ]
}, null, 2));
