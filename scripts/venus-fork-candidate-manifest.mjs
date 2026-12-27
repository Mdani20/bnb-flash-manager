const ADDRESS = /^0x[a-fA-F0-9]{40}$/;

function address(value, field) {
  if (typeof value !== "string" || !ADDRESS.test(value)) {
    throw new Error(`Invalid or missing ${field}`);
  }
  return value.toLowerCase();
}

function positiveInteger(value, field) {
  let parsed;
  try { parsed = BigInt(value); } catch { throw new Error(`Invalid ${field}`); }
  if (parsed <= 0n) throw new Error(`Invalid ${field}`);
  return parsed.toString();
}

/**
 * Normalize a single read-only candidate into the exact input contract expected
 * by a generalized local-fork harness. This function never authorizes execution.
 */
export function normalizeVenusForkCandidate(manifest, selector = {}) {
  if (!manifest || manifest.chainId !== 56 || manifest.actionReady !== false) {
    throw new Error("Unsupported manifest: expected chainId 56 and actionReady=false");
  }
  if (!["live_fork_inputs_prepared_not_actionable",
        "partial_live_fork_inputs_prepared_not_actionable"].includes(manifest.status)) {
    throw new Error("Unsupported or actionable manifest status");
  }
  if (!Array.isArray(manifest.candidates) || manifest.candidates.length === 0) {
    throw new Error("Manifest contains no candidates");
  }

  let candidate;
  if (selector.borrower) {
    const wanted = address(selector.borrower, "candidate selector borrower");
    candidate = manifest.candidates.find(item =>
      typeof item.borrower === "string" && item.borrower.toLowerCase() === wanted);
  } else if (selector.index !== undefined) {
    if (!Number.isInteger(selector.index) || selector.index < 0 ||
        selector.index >= manifest.candidates.length) {
      throw new Error("Candidate index is out of range");
    }
    candidate = manifest.candidates[selector.index];
  } else {
    if (manifest.candidates.length !== 1) {
      throw new Error("Multiple candidates require an explicit borrower or index selector");
    }
    candidate = manifest.candidates[0];
  }
  if (!candidate) throw new Error("Selected candidate was not found");

  const evaluatedAtBlock = Number(candidate.evaluatedAtBlock ?? manifest.evaluatedAtBlock);
  if (!Number.isSafeInteger(evaluatedAtBlock) || evaluatedAtBlock <= 0) {
    throw new Error("Invalid pinned evaluatedAtBlock");
  }

  const borrower = address(candidate.borrower, "borrower");
  const debtMarket = address(candidate.debtMarket, "debtMarket");
  const debtUnderlying = address(candidate.debtUnderlying, "debtUnderlying");
  const collateralMarket = address(candidate.collateralMarket, "collateralMarket");
  const collateralUnderlying = address(candidate.collateralUnderlying, "collateralUnderlying");
  const repayAmountRaw = positiveInteger(candidate.repayAmountRaw, "repayAmountRaw");
  const amountOutMinRaw = positiveInteger(candidate.amountOutMinRaw, "amountOutMinRaw");

  if (!Array.isArray(candidate.swapPath) || candidate.swapPath.length < 2 ||
      candidate.swapPath.length > 5) {
    throw new Error("swapPath must contain between 2 and 5 token addresses");
  }
  const swapPath = candidate.swapPath.map((token, index) => address(token, `swapPath[${index}]`));
  if (swapPath[0] !== collateralUnderlying || swapPath[swapPath.length - 1] !== debtUnderlying) {
    throw new Error("swapPath endpoints must match collateralUnderlying and debtUnderlying");
  }
  if (new Set(swapPath).size !== swapPath.length) {
    throw new Error("swapPath must not contain repeated tokens");
  }

  return Object.freeze({
    chainId: 56,
    evaluatedAtBlock,
    borrower,
    debtMarket,
    debtUnderlying,
    collateralMarket,
    collateralUnderlying,
    repayAmountRaw,
    amountOutMinRaw,
    swapPath: Object.freeze(swapPath),
    actionReady: false,
    localOnly: true
  });
}
