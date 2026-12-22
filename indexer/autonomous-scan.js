// Deterministic round-robin windows for scheduled candidate and opportunity scans.
export function getNextHealthScanWindow({ total, offset = 0, batchSize = 25 }) {
  if (!Number.isSafeInteger(total) || total < 0) throw new Error("total must be a non-negative safe integer");
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error("offset must be a non-negative safe integer");
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 100) {
    throw new Error("batchSize must be an integer from 1 to 100");
  }
  if (total === 0) return { offset: 0, limit: 0, nextOffset: 0 };
  const start = offset % total;
  const limit = Math.min(batchSize, total - start);
  const nextOffset = start + limit >= total ? 0 : start + limit;
  return { offset: start, limit, nextOffset };
}

/**
 * Put known Shortfall accounts first, then fill the same bounded batch from
 * the round-robin window. Duplicate addresses are evaluated only once.
 */
export function mergeHealthScanCandidates({ priorityAddresses = [], roundRobinAddresses = [], batchSize = 5 }) {
  if (!Array.isArray(priorityAddresses) || !Array.isArray(roundRobinAddresses)) {
    throw new Error("Health scan candidate lists must be arrays");
  }
  if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 100) {
    throw new Error("batchSize must be an integer from 1 to 100");
  }
  const candidates = [];
  const seen = new Set();
  for (const value of [...priorityAddresses, ...roundRobinAddresses]) {
    const address = String(value || "").toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(address)) throw new Error("Health scan candidate address is invalid");
    if (seen.has(address)) continue;
    seen.add(address);
    candidates.push(address);
    if (candidates.length >= batchSize) break;
  }
  return candidates;
}


/**
 * Do not checkpoint past a health-scan batch when any account RPC evaluation
 * failed. Successful rows are idempotently persisted and safely re-read when
 * the same batch is retried.
 */
export function getNextHealthScanOffset({ window, rpcErrors = 0 }) {
  if (!window || !Number.isSafeInteger(window.offset) || window.offset < 0 ||
      !Number.isSafeInteger(window.nextOffset) || window.nextOffset < 0) {
    throw new Error("A valid health scan window is required");
  }
  if (!Number.isSafeInteger(rpcErrors) || rpcErrors < 0) {
    throw new Error("rpcErrors must be a non-negative safe integer");
  }
  return rpcErrors === 0 ? window.nextOffset : window.offset;
}
