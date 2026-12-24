const MAX_TOKEN_DECIMALS = 36;
const WAD = 10n ** 18n;

/** Convert raw ERC-20/native units to USD wad using a USD-wad oracle price. */
export function amountToUsdWad(amountRaw, tokenDecimals, priceUsdWad) {
  const amount = BigInt(amountRaw);
  const price = BigInt(priceUsdWad);
  const decimals = Number(tokenDecimals);
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > MAX_TOKEN_DECIMALS) {
    throw new RangeError("tokenDecimals must be an integer from 0 to 36");
  }
  if (amount < 0n || price < 0n) throw new RangeError("amount and price must be non-negative");
  return amount * price / (10n ** BigInt(decimals));
}

export { WAD };
