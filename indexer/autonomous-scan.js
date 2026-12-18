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
