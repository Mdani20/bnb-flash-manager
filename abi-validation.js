export function decodeUint256(value) {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(value)) {
    throw new Error("Invalid uint256 ABI word length");
  }
  return BigInt(value);
}
