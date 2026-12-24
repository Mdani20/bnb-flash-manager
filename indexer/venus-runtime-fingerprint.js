import { venusKeccak256Hex } from "./venus-liquidator-verifier.js";

export function fingerprintRuntimeCode(code) {
  if (typeof code !== "string" || !/^0x(?:[0-9a-fA-F]{2})+$/.test(code)) {
    throw new Error("Runtime bytecode must be non-empty, even-length 0x-prefixed hex");
  }
  return {
    codeBytes: (code.length - 2) / 2,
    keccak256: venusKeccak256Hex(code).toLowerCase()
  };
}

export function decodeRuntimeAddress(data, label = "implementation") {
  if (typeof data !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(data)) {
    throw new Error("Malformed " + label + "() ABI return data");
  }
  const value = BigInt(data);
  if (value >= (1n << 160n)) throw new Error("Malformed " + label + " address word");
  const address = "0x" + value.toString(16).padStart(40, "0");
  if (address === "0x" + "0".repeat(40)) throw new Error("Zero " + label + " address");
  return address;
}
