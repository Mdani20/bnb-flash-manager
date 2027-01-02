const PINNED = {
  borrower: "0xf37a8fad82771ee2c27b698163646cb99e228ca9",
  debtMarket: "0xfd5840cd36d94d7229439859c0112a4185bc0255",
  debtUnderlying: "0x55d398326f99059ff775485246999027b3197955",
  collateralMarket: "0x95c78222b3d6e262426483d42cfa53685a67ab9d",
  collateralUnderlying: "0xe9e7cea3dedca5984780bafc599bd69add087d56",
  path: [
    "0xe9e7cea3dedca5984780bafc599bd69add087d56",
    "0x55d398326f99059ff775485246999027b3197955"
  ]
};

const sameAddress = (a, b) =>
  typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();

/**
 * Reports why a manifest candidate cannot be consumed by the legacy pinned
 * Solidity harness. This is diagnostic only; it does not assert eligibility.
 */
export function inspectPinnedHarnessCompatibility(candidate) {
  const reasons = [];
  if (!sameAddress(candidate?.borrower, PINNED.borrower)) reasons.push("borrower_not_supported_by_pinned_harness");
  if (!sameAddress(candidate?.debtMarket, PINNED.debtMarket)) reasons.push("debt_market_not_supported_by_pinned_harness");
  if (!sameAddress(candidate?.debtUnderlying, PINNED.debtUnderlying)) reasons.push("debt_token_not_supported_by_pinned_harness");
  const isPinnedBusd = sameAddress(candidate?.collateralMarket, PINNED.collateralMarket) &&
    sameAddress(candidate?.collateralUnderlying, PINNED.collateralUnderlying) &&
    Array.isArray(candidate?.swapPath) && candidate.swapPath.length === 2 &&
    sameAddress(candidate.swapPath[0], PINNED.path[0]) &&
    sameAddress(candidate.swapPath[1], PINNED.path[1]);
  const isPinnedXvsDirect =
    sameAddress(candidate?.collateralMarket, "0x151b1e2635a717bcdc836ecd6fbb62b674fe3e1d") &&
    sameAddress(candidate?.collateralUnderlying, "0xcf6bb5389c92bdda8a3747ddb454cb7a64626c63") &&
    Array.isArray(candidate?.swapPath) && candidate.swapPath.length === 2 &&
    sameAddress(candidate.swapPath[0], "0xcf6bb5389c92bdda8a3747ddb454cb7a64626c63") &&
    sameAddress(candidate.swapPath[1], PINNED.debtUnderlying);
  if (!isPinnedBusd && !isPinnedXvsDirect) {
    if (!sameAddress(candidate?.collateralMarket, PINNED.collateralMarket) &&
        !sameAddress(candidate?.collateralMarket, "0x151b1e2635a717bcdc836ecd6fbb62b674fe3e1d")) {
      reasons.push("collateral_market_not_supported_by_pinned_harness");
    }
    if (!sameAddress(candidate?.collateralUnderlying, PINNED.collateralUnderlying) &&
        !sameAddress(candidate?.collateralUnderlying, "0xcf6bb5389c92bdda8a3747ddb454cb7a64626c63")) {
      reasons.push("collateral_token_not_supported_by_pinned_harness");
    }
    reasons.push("swap_path_not_supported_by_pinned_harness");
  }
  return { supported: reasons.length === 0, reasons };
}
