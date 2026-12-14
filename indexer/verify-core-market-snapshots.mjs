import { decodeUint256 } from "../abi-validation.js";
import { venusKeccak256Hex } from "./keccak256.js";

const rpcUrl = process.env.BSC_ARCHIVE_RPC_URL;
if (!rpcUrl) throw new Error("BSC_ARCHIVE_RPC_URL secret is not configured");

const toHex = value => "0x" + Array.from(new TextEncoder().encode(value), byte =>
  byte.toString(16).padStart(2, "0")
).join("");
const selector = signature => venusKeccak256Hex(toHex(signature)).slice(0, 10);
const selectors = {
  underlying: selector("underlying()"),
  symbol: selector("symbol()"),
  cash: selector("getCash()"),
  borrows: selector("totalBorrows()"),
  reserves: selector("totalReserves()"),
  totalSupply: selector("totalSupply()"),
  decimals: selector("decimals()")
};
const unitroller = "0xfd36e2c2a6789db23113685031d7f16329158384";
const maxDisplay = 1e15;
let requestId = 0;
let lastRequestAt = 0;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function rpc(method, params) {
  const wait = Math.max(0, lastRequestAt + 600 - Date.now());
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

async function call(to, data, blockTag) {
  return rpc("eth_call", [{ to, data }, blockTag]);
}
function uint(value, label) {
  try { return decodeUint256(value); }
  catch (error) { throw new Error(label + ": " + String(error?.message || error)); }
}
function address(value) {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error("Invalid underlying() ABI result");
  }
  const result = "0x" + value.slice(-40).toLowerCase();
  return /^0x0{40}$/.test(result) ? null : result;
}
function decodeString(value) {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]+$/.test(value)) throw new Error("Invalid symbol() ABI result");
  const hex = value.slice(2);
  try {
    const offset = Number(BigInt("0x" + hex.slice(0, 64))) * 2;
    if (Number.isSafeInteger(offset) && offset >= 0 && offset + 64 <= hex.length) {
      const length = Number(BigInt("0x" + hex.slice(offset, offset + 64)));
      const start = offset + 64;
      const end = start + length * 2;
      if (Number.isSafeInteger(length) && length >= 0 && end <= hex.length) {
        const bytes = new Uint8Array(length);
        for (let i = 0; i < length; i++) bytes[i] = parseInt(hex.slice(start + i * 2, start + i * 2 + 2), 16);
        const text = new TextDecoder().decode(bytes).replace(/\0/g, "").trim();
        if (text) return text;
      }
    }
  } catch {}
  const bytes = hex.slice(0, 64).match(/.{2}/g) || [];
  return bytes.map(byte => parseInt(byte, 16)).filter(byte => byte !== 0)
    .map(byte => String.fromCharCode(byte)).join("").trim();
}
function formatRaw(raw, decimals) {
  const base = 10n ** BigInt(decimals);
  const whole = raw / base;
  const fraction = (raw % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return fraction ? whole.toString() + "." + fraction : whole.toString();
}
function assertDisplayable(value, label) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0 || number > maxDisplay) {
    throw new Error(label + " is outside the safe display range");
  }
  return number;
}

const chainId = await rpc("eth_chainId", []);
if (chainId !== "0x38") throw new Error("Configured archive RPC is not BNB Chain");
const latest = BigInt(await rpc("eth_blockNumber", []));
const blockTag = "0x" + latest.toString(16);

const apiResponse = await fetch("https://api.venus.io/markets?chainId=56&limit=100&page=0", {
  signal: AbortSignal.timeout(20000)
});
if (!apiResponse.ok) throw new Error("Venus API HTTP " + apiResponse.status);
const apiPayload = await apiResponse.json();
const apiRows = Array.isArray(apiPayload) ? apiPayload : apiPayload.result;
if (!Array.isArray(apiRows)) throw new Error("Venus API returned an invalid market list");
const markets = apiRows.filter(m =>
  /^0x[a-fA-F0-9]{40}$/.test(m.address || "") &&
  String(m.chainId ?? "56") === "56" &&
  String(m.poolComptrollerAddress || "").toLowerCase() === unitroller &&
  m.isListed !== false
);
if (markets.length === 0) {
  throw new Error("Venus API returned no current Core markets");
}

const results = [];
const failures = [];
for (const market of markets) {
  try {
    const marketAddress = market.address.toLowerCase();
    const underlyingAddress = address(await call(marketAddress, selectors.underlying, blockTag));
    const vTokenSymbol = decodeString(await call(marketAddress, selectors.symbol, blockTag));
    const cash = uint(await call(marketAddress, selectors.cash, blockTag), "getCash");
    const borrows = uint(await call(marketAddress, selectors.borrows, blockTag), "totalBorrows");
    const reserves = uint(await call(marketAddress, selectors.reserves, blockTag), "totalReserves");
    const vTokenSupply = uint(await call(marketAddress, selectors.totalSupply, blockTag), "totalSupply");
    const vTokenDecimals = Number(uint(await call(marketAddress, selectors.decimals, blockTag), "vToken decimals"));

    let underlyingSymbol = vTokenSymbol;
    let underlyingDecimals = 18;
    if (underlyingAddress) {
      underlyingSymbol = decodeString(await call(underlyingAddress, selectors.symbol, blockTag));
      underlyingDecimals = Number(uint(await call(underlyingAddress, selectors.decimals, blockTag), "underlying decimals"));
    }
    if (!Number.isInteger(underlyingDecimals) || underlyingDecimals < 0 || underlyingDecimals > 36) {
      throw new Error("Invalid underlying decimals " + underlyingDecimals);
    }
    if (!Number.isInteger(vTokenDecimals) || vTokenDecimals < 0 || vTokenDecimals > 36) {
      throw new Error("Invalid vToken decimals " + vTokenDecimals);
    }
    if (reserves > cash + borrows) throw new Error("Reserves exceed cash plus borrows");
    const supply = cash + borrows - reserves;
    const values = {
      cash: assertDisplayable(formatRaw(cash, underlyingDecimals), "cash"),
      borrows: assertDisplayable(formatRaw(borrows, underlyingDecimals), "borrows"),
      reserves: assertDisplayable(formatRaw(reserves, underlyingDecimals), "reserves"),
      supply: assertDisplayable(formatRaw(supply, underlyingDecimals), "supply")
    };
    const isResolvedSymbol = value => typeof value === "string" &&
      value.trim().length > 0 && value.trim().toUpperCase() !== "UNKNOWN";
    const symbol = isResolvedSymbol(underlyingSymbol)
      ? underlyingSymbol.trim()
      : isResolvedSymbol(vTokenSymbol) ? vTokenSymbol.trim()
      : isResolvedSymbol(market.symbol) ? market.symbol.trim() : "UNKNOWN";
    if (symbol === "UNKNOWN") throw new Error("Could not resolve market symbol");
    results.push({ address: marketAddress, symbol, underlyingAddress, underlyingDecimals, vTokenDecimals, ...values });
  } catch (error) {
    failures.push({ address: market.address, symbol: market.symbol || null, reason: String(error?.message || error) });
  }
}

const report = {
  status: failures.length === 0 && results.length === markets.length ? "all_core_market_snapshots_valid" : "core_market_snapshot_failures",
  chainId: 56,
  pinnedBlock: latest.toString(),
  providerHost: new URL(rpcUrl).host,
  coreMarkets: markets.length,
  validSnapshots: results.length,
  failedSnapshots: failures.length,
  failures,
  sample: results.slice(0, 5),
  note: "Read-only pinned-block validation. No D1 writes or transaction submissions."
};
console.log(JSON.stringify(report, null, 2));
if (failures.length) process.exitCode = 2;
