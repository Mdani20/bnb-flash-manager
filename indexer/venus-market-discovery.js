import { venusLiquidatorSelector as selector } from "./venus-liquidator-verifier.js";

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ZERO = "0x0000000000000000000000000000000000000000";

function words(data) {
  if (typeof data !== "string" || !/^0x(?:[0-9a-fA-F]{64})+$/.test(data)) {
    throw new Error("Malformed ABI return data");
  }
  return data.slice(2).match(/.{64}/g) || [];
}

export function decodeAddressArray(data, maximum = 200) {
  const values = words(data);
  if (!values.length) throw new Error("Empty getAllMarkets return data");
  const offsetBytes = BigInt("0x" + values[0]);
  if (offsetBytes % 32n !== 0n) throw new Error("Unaligned getAllMarkets array offset");
  const offset = Number(offsetBytes / 32n);
  if (!Number.isSafeInteger(offset) || offset < 1 || offset >= values.length) throw new Error("Invalid getAllMarkets array offset");
  const length = Number(BigInt("0x" + values[offset]));
  if (!Number.isSafeInteger(length) || length < 1 || length > maximum || offset + length >= values.length + 1) {
    throw new Error("Invalid getAllMarkets array length");
  }
  const result = [], seen = new Set();
  for (let i = 0; i < length; i++) {
    const value = values[offset + 1 + i];
    if (!/^0{24}[0-9a-fA-F]{40}$/.test(value)) throw new Error("Malformed market address in getAllMarkets");
    const address = "0x" + value.slice(-40).toLowerCase();
    if (address === ZERO || seen.has(address)) throw new Error("Zero or duplicate market in getAllMarkets");
    seen.add(address);
    result.push(address);
  }
  return result;
}

export function decodeAbiString(data, maximumBytes = 96) {
  const values = words(data);
  if (!values.length) throw new Error("Empty symbol return data");
  const offsetBytes = BigInt("0x" + values[0]);
  if (offsetBytes % 32n !== 0n) throw new Error("Unaligned symbol string offset");
  const offset = Number(offsetBytes / 32n);
  if (!Number.isSafeInteger(offset) || offset < 1 || offset >= values.length) throw new Error("Invalid symbol string offset");
  const length = Number(BigInt("0x" + values[offset]));
  if (!Number.isSafeInteger(length) || length < 1 || length > maximumBytes) throw new Error("Invalid symbol string length");
  const encoded = values.slice(offset + 1).join("");
  if (encoded.length < length * 2) throw new Error("Truncated symbol string");
  const bytes = new Uint8Array(length);
  for (let i = 0; i < length; i++) bytes[i] = Number.parseInt(encoded.slice(i * 2, i * 2 + 2), 16);
  const symbol = new TextDecoder().decode(bytes).replace(/\0/g, "").trim();
  if (!symbol || /[\u0000-\u001f]/.test(symbol)) throw new Error("Invalid market symbol");
  return symbol;
}

export async function getCoreMarketAddressesFromComptroller({ rpc, comptroller, blockTag }) {
  if (typeof rpc !== "function" || !ADDRESS.test(comptroller || "") || !/^0x[0-9a-f]+$/i.test(blockTag || "")) {
    throw new Error("Pinned RPC, Comptroller and blockTag are required");
  }
  const encoded = await rpc("eth_call", [{ to: comptroller, data: selector("getAllMarkets()") }, blockTag]);
  return decodeAddressArray(encoded);
}

export async function getCoreMarketsFromComptroller({ rpc, db, comptroller, blockTag, concurrency = 5 }) {
  if (typeof rpc !== "function" || !db || !ADDRESS.test(comptroller || "") || !/^0x[0-9a-f]+$/i.test(blockTag || "")) {
    throw new Error("Pinned RPC, D1, Comptroller and blockTag are required");
  }
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 10) {
    throw new Error("Market symbol concurrency must be between 1 and 10");
  }
  const addresses = await getCoreMarketAddressesFromComptroller({ rpc, comptroller, blockTag });
  const cachedRows = await db.prepare("SELECT address,symbol FROM indexed_markets").all();
  const cache = new Map((cachedRows.results || []).map(row => [String(row.address).toLowerCase(), String(row.symbol || "")]));
  const result = new Array(addresses.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, addresses.length) }, async () => {
    while (next < addresses.length) {
      const index = next++;
      const address = addresses[index];
      const cachedSymbol = cache.get(address);
      if (cachedSymbol && cachedSymbol !== "UNKNOWN" && !cachedSymbol.startsWith("UNKNOWN_")) {
        result[index] = { address, symbol: cachedSymbol };
        continue;
      }
      try {
        const symbolData = await rpc("eth_call", [{ to: address, data: selector("symbol()") }, blockTag]);
        result[index] = { address, symbol: decodeAbiString(symbolData) };
      } catch {
        result[index] = { address, symbol: "UNKNOWN_" + address.slice(-6) };
      }
    }
  });
  await Promise.all(workers);
  const changedMarkets = result.filter(({ address, symbol }) => cache.get(address) !== symbol);
  // Preserve the public array shape for existing callers/tests while exposing
  // only rows that actually need an indexed_markets upsert.
  Object.defineProperty(result, "changedMarkets", {
    value: changedMarkets,
    enumerable: false,
    configurable: false,
    writable: false
  });
  return result;
}
