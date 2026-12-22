// Read-only Multicall3 batching for BNB Smart Chain (chainId 56).
// Calls are executed inside one eth_call at the caller's pinned block.
export const MULTICALL3_ADDRESS = "0xca11bde05977b3631167028862be2a173976ca11";
const AGGREGATE3_SELECTOR = "0x82ad56cb";
const MAX_CALLS_PER_BATCH = 40;
const word = value => BigInt(value).toString(16).padStart(64, "0");
const padBytes = hex => hex.padEnd(Math.ceil(hex.length / 64) * 64, "0");

function encodeCall(call) {
  const target = String(call?.to || "").toLowerCase();
  const data = String(call?.data || "").toLowerCase();
  if (!/^0x[0-9a-f]{40}$/.test(target) || !/^0x(?:[0-9a-f]{2})*$/.test(data)) {
    throw new Error("Multicall3 received an invalid target or calldata");
  }
  const bytes = data.slice(2);
  return target.slice(2).padStart(64, "0") + word(0) + word(96) +
    word(bytes.length / 2) + padBytes(bytes);
}

export function encodeAggregate3CallData(calls) {
  if (!Array.isArray(calls) || !calls.length) throw new Error("Multicall3 requires at least one call");
  const tuples = calls.map(encodeCall);
  const headSize = tuples.length * 32;
  let offset = headSize;
  const offsets = [];
  for (const tuple of tuples) {
    offsets.push(word(offset));
    offset += tuple.length / 2;
  }
  const array = word(tuples.length) + offsets.join("") + tuples.join("");
  return AGGREGATE3_SELECTOR + word(32) + array;
}

function readWord(hex, byteOffset) {
  const start = byteOffset * 2;
  const value = hex.slice(start, start + 64);
  if (value.length !== 64) throw new Error("Multicall3 returned truncated ABI data");
  return BigInt("0x" + value);
}

export function decodeAggregate3Result(result, expectedCount) {
  if (typeof result !== "string" || !/^0x[0-9a-f]*$/i.test(result)) {
    throw new Error("Multicall3 returned malformed ABI data");
  }
  const hex = result.slice(2);
  const arrayStart = Number(readWord(hex, 0));
  const count = Number(readWord(hex, arrayStart));
  if (!Number.isSafeInteger(count) || count !== expectedCount) {
    throw new Error("Multicall3 returned an unexpected result count");
  }
  const offsetsStart = arrayStart + 32;
  const results = [];
  for (let i = 0; i < count; i++) {
    const tupleStart = offsetsStart + Number(readWord(hex, offsetsStart + i * 32));
    const success = readWord(hex, tupleStart) === 1n;
    const dataOffset = Number(readWord(hex, tupleStart + 32));
    const dataStart = tupleStart + dataOffset;
    const length = Number(readWord(hex, dataStart));
    if (!Number.isSafeInteger(length) || length < 0 || length > 1_000_000) {
      throw new Error("Multicall3 returned an invalid bytes length");
    }
    const data = hex.slice((dataStart + 32) * 2, (dataStart + 32 + length) * 2);
    if (data.length !== length * 2) throw new Error("Multicall3 returned truncated call data");
    if (!success) throw new Error("Multicall3 subcall " + i + " failed");
    results.push("0x" + data);
  }
  return results;
}

export async function multicall3(rpc, calls, blockTag) {
  if (typeof rpc !== "function") throw new Error("Multicall3 requires an RPC function");
  if (typeof blockTag !== "string" || !/^0x[0-9a-f]+$/i.test(blockTag)) {
    throw new Error("Multicall3 requires a fixed blockTag");
  }
  if (!Array.isArray(calls) || !calls.length) return [];
  const output = [];
  for (let offset = 0; offset < calls.length; offset += MAX_CALLS_PER_BATCH) {
    const batch = calls.slice(offset, offset + MAX_CALLS_PER_BATCH);
    const data = encodeAggregate3CallData(batch);
    const result = await rpc("eth_call", [{ to: MULTICALL3_ADDRESS, data }, blockTag]);
    output.push(...decodeAggregate3Result(result, batch.length));
  }
  return output;
}
