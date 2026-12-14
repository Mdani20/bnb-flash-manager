import { decodeUint256 } from "../abi-validation.js";
import { venusKeccak256Hex } from "./keccak256.js";

const rpcUrl = process.env.BSC_ARCHIVE_RPC_URL;
const workerUrl = process.env.WORKER_URL || "https://purple-resonance-8bf6.mohsendani20.workers.dev";
if (!rpcUrl) throw new Error("BSC_ARCHIVE_RPC_URL secret is not configured");

const markets = [
  { symbol: "DOT", address: "0x1610bc33319e9398de5f57b33a5b184c806ad217" },
  { symbol: "XVS", address: "0x151b1e2635a717bcdc836ecd6fbb62b674fe3e1d" }
];
const toHex = value => "0x" + Array.from(new TextEncoder().encode(value), byte =>
  byte.toString(16).padStart(2, "0")
).join("");
const selectors = {
  underlying: venusKeccak256Hex(toHex("underlying()")).slice(0, 10),
  cash: venusKeccak256Hex(toHex("getCash()")).slice(0, 10),
  borrows: venusKeccak256Hex(toHex("totalBorrows()")).slice(0, 10),
  reserves: venusKeccak256Hex(toHex("totalReserves()")).slice(0, 10),
  totalSupply: venusKeccak256Hex(toHex("totalSupply()")).slice(0, 10),
  decimals: venusKeccak256Hex(toHex("decimals()")).slice(0, 10)
};
let requestId = 0;
let lastRequestAt = 0;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function rpc(method, params) {
  const wait = Math.max(0, lastRequestAt + 450 - Date.now());
  if (wait) await sleep(wait);
  lastRequestAt = Date.now();
  const response = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++requestId, method, params }),
    signal: AbortSignal.timeout(20000)
  });
  if (!response.ok) throw new Error(method + " HTTP " + response.status);
  const payload = await response.json();
  if (payload.error) throw new Error(method + " RPC error: " + JSON.stringify(payload.error));
  if (!("result" in payload)) throw new Error(method + " returned no result");
  return payload.result;
}
const asUint = (name, value) => {
  try {
    return decodeUint256(value);
  } catch (error) {
    throw new Error(name + " ABI result invalid; selector=" +
      (selectors[name] || "n/a") + "; hexLength=" +
      (typeof value === "string" ? value.length : "non-string") +
      "; words=" + (typeof value === "string" && value.startsWith("0x")
        ? (value.slice(2).match(/.{1,64}/g) || []).join("|") : "n/a") +
      "; reason=" + String(error?.message || error));
  }
};
const call = async (to, data, blockTag) => rpc("eth_call", [{ to, data }, blockTag]);
const formatRaw = (raw, decimals) => {
  const base = 10n ** BigInt(decimals);
  const whole = raw / base;
  const fraction = (raw % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return fraction ? whole.toString() + "." + fraction : whole.toString();
};
const chainId = await rpc("eth_chainId", []);
if (chainId !== "0x38") throw new Error("Configured RPC is not BNB Chain");
const block = BigInt(await rpc("eth_blockNumber", []));
const blockTag = "0x" + block.toString(16);
const d1 = await (await fetch(workerUrl + "/markets?limit=100&page=0")).json();
if (d1.status !== "success") throw new Error("Could not read D1 market rows");
const d1ByAddress = new Map((d1.markets || []).map(row => [String(row.address).toLowerCase(), row]));

const results = [];
for (const market of markets) {
  const underlyingResult = await call(market.address, selectors.underlying, blockTag);
  if (typeof underlyingResult !== "string" || !/^0x[0-9a-f]{64}$/i.test(underlyingResult)) {
    throw new Error(market.symbol + " underlying() returned invalid ABI data");
  }
  const underlying = "0x" + underlyingResult.slice(-40).toLowerCase();
  if (/^0x0{40}$/.test(underlying)) throw new Error(market.symbol + " unexpectedly has zero underlying address");

  const cashHex = await call(market.address, selectors.cash, blockTag);
  const borrowsHex = await call(market.address, selectors.borrows, blockTag);
  const reservesHex = await call(market.address, selectors.reserves, blockTag);
  const supplyHex = await call(market.address, selectors.totalSupply, blockTag);
  const vTokenDecimalsHex = await call(market.address, selectors.decimals, blockTag);
  const underlyingDecimalsHex = await call(underlying, selectors.decimals, blockTag);
  const cash = asUint("cash", cashHex);
  const borrows = asUint("borrows", borrowsHex);
  const reserves = asUint("reserves", reservesHex);
  const vTokenDecimals = Number(asUint("decimals", vTokenDecimalsHex));
  const underlyingDecimals = Number(asUint("decimals", underlyingDecimalsHex));
  if (!Number.isInteger(underlyingDecimals) || underlyingDecimals < 0 || underlyingDecimals > 36) {
    throw new Error(market.symbol + " has invalid underlying decimals");
  }
  if (reserves > cash + borrows) throw new Error(market.symbol + " reserves exceed cash plus borrows");
  const supplied = cash + borrows - reserves;
  const d1Row = d1ByAddress.get(market.address.toLowerCase());
  results.push({
    symbol: market.symbol,
    market: market.address,
    underlying,
    block: block.toString(),
    underlyingDecimals,
    vTokenDecimals,
    selectors,
    rawResultLengths: {
      cashHex: cashHex.length,
      borrowsHex: borrowsHex.length,
      reservesHex: reservesHex.length,
      totalSupplyHex: supplyHex.length,
      vTokenDecimalsHex: vTokenDecimalsHex.length,
      underlyingDecimalsHex: underlyingDecimalsHex.length
    },
    onChain: {
      cash: formatRaw(cash, underlyingDecimals),
      borrows: formatRaw(borrows, underlyingDecimals),
      reserves: formatRaw(reserves, underlyingDecimals),
      computedSupply: formatRaw(supplied, underlyingDecimals),
      vTokenTotalSupplyRaw: asUint("totalSupply", supplyHex).toString()
    },
    d1Snapshot: d1Row ? {
      symbol: d1Row.symbol,
      totalBorrows: d1Row.totalBorrows,
      totalSupplyUnderlying: d1Row.totalSupplyUnderlying,
      liquidity: d1Row.liquidity,
      updatedAt: d1Row.updatedAt
    } : null
  });
}
console.log(JSON.stringify({
  status: "read_only_market_values_verified",
  chainId: 56,
  pinnedBlock: block.toString(),
  providerHost: new URL(rpcUrl).host,
  results,
  note: "Direct pinned-block eth_call only. No D1 writes or transaction submissions."
}, null, 2));
