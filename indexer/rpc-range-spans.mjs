export const DEFAULT_DIAGNOSTIC_SPANS = Object.freeze([1, 10, 100, 500, 2000]);
export const MAX_DIAGNOSTIC_SPANS = 5;
export const MAX_DIAGNOSTIC_SPAN_BLOCKS = 100000;

export function parseDiagnosticSpans(value) {
  if (value == null || value.trim() === "") return [...DEFAULT_DIAGNOSTIC_SPANS];
  const parts = value.split(",").map(part => part.trim());
  if (parts.length > MAX_DIAGNOSTIC_SPANS) throw new Error("At most five RPC diagnostic spans are allowed");
  const spans = parts.map(part => {
    if (!/^\d+$/.test(part)) throw new Error("RPC diagnostic spans must be positive integers");
    const number = Number(part);
    if (!Number.isSafeInteger(number) || number < 1 || number > MAX_DIAGNOSTIC_SPAN_BLOCKS) {
      throw new Error("RPC diagnostic spans must be between 1 and 100000 blocks");
    }
    return number;
  });
  if (spans.some((span, index) => index > 0 && span <= spans[index - 1])) {
    throw new Error("RPC diagnostic spans must be unique and strictly ascending");
  }
  return spans;
}

/**
 * Prefer the provider's finalized block only when it is a valid, current
 * block at or above the selected market's deployment. Some public RPCs
 * return an unsupported/null finalized tag; in that case use a conservative
 * latest-minus-confirmations fallback.
 */
export function selectDiagnosticSafeBlock({ latestBlock, finalizedBlock, deploymentBlock, confirmationDepth = 30 }) {
  for (const [name, value] of Object.entries({ latestBlock, deploymentBlock, confirmationDepth })) {
    if (!Number.isSafeInteger(value) || value < 0) throw new Error(`Invalid ${name}: ${value}`);
  }
  if (latestBlock < deploymentBlock) {
    throw new Error(`Latest block ${latestBlock} is before market deployment block ${deploymentBlock}`);
  }
  if (Number.isSafeInteger(finalizedBlock) &&
      finalizedBlock >= deploymentBlock &&
      finalizedBlock <= latestBlock) return finalizedBlock;
  const fallback = Math.max(0, latestBlock - confirmationDepth);
  if (fallback < deploymentBlock) {
    throw new Error(`No safe diagnostic block: latest=${latestBlock}, finalized=${finalizedBlock}, deployment=${deploymentBlock}, fallback=${fallback}`);
  }
  return fallback;
}
