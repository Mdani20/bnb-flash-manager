// Pure policy helpers for the read-only Venus Core audit.
export const COMPTROLLER_ERROR_NAMES = Object.freeze([
  "NO_ERROR", "UNAUTHORIZED", "COMPTROLLER_MISMATCH", "INSUFFICIENT_SHORTFALL",
  "INSUFFICIENT_LIQUIDITY", "INVALID_CLOSE_FACTOR", "INVALID_COLLATERAL_FACTOR",
  "INVALID_LIQUIDATION_INCENTIVE", "MARKET_NOT_ENTERED", "MARKET_NOT_LISTED",
  "MARKET_ALREADY_LISTED", "MATH_ERROR", "NONZERO_BORROW_BALANCE", "PRICE_ERROR",
  "REJECTION", "SNAPSHOT_ERROR", "TOO_MANY_ASSETS", "TOO_MUCH_REPAY",
  "INSUFFICIENT_BALANCE_FOR_VAI", "MARKET_NOT_COLLATERAL", "INVALID_LIQUIDATION_THRESHOLD"
]);

export function comptrollerErrorName(code) {
  const value = BigInt(code);
  return value >= 0n && value < BigInt(COMPTROLLER_ERROR_NAMES.length)
    ? COMPTROLLER_ERROR_NAMES[Number(value)]
    : "UNKNOWN_COMPTROLLER_ERROR";
}

export function requiresVAIRepaymentFirst({
  forceVAILiquidate, vaiDebtRaw, minLiquidatableVAI, borrowedMarket, vaiController
}) {
  if (typeof forceVAILiquidate !== "boolean") {
    throw new Error("forceVAILiquidate must be a verified boolean");
  }
  const debt = BigInt(vaiDebtRaw);
  const threshold = BigInt(minLiquidatableVAI);
  if (debt < 0n || threshold < 0n) throw new Error("VAI amounts cannot be negative");
  const isVAIRepayment = String(borrowedMarket).toLowerCase() === String(vaiController).toLowerCase();
  return forceVAILiquidate && debt >= threshold && !isVAIRepayment;
}

export function conservativePolicyRepay({
  executableRepayRaw, storedBorrowBalanceRaw, closeFactorMantissa
}) {
  const executable = BigInt(executableRepayRaw);
  const stored = BigInt(storedBorrowBalanceRaw);
  const closeFactor = BigInt(closeFactorMantissa);
  const wad = 10n ** 18n;
  if (executable < 0n || stored < 0n || closeFactor < 0n || closeFactor > wad) {
    throw new Error("Invalid policy repay inputs");
  }
  const storedCloseCap = stored * closeFactor / wad;
  return executable < storedCloseCap ? executable : storedCloseCap;
}
