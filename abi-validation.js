export function decodeUint256(value) {
  if (typeof value !== "string" || !/^0x(?:[0-9a-fA-F]{64})+$/.test(value)) {
    throw new Error("Invalid uint256 ABI word sequence");
  }
  const words = value.slice(2).match(/.{64}/g) || [];
  if (words.length === 0 || words.slice(1).some(word => !/^0{64}$/.test(word))) {
    throw new Error("Unexpected non-zero trailing ABI words in uint256 result");
  }
  return BigInt("0x" + words[0]);
}
