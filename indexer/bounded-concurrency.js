// Bounded, order-preserving async fan-out for independent read-only work.
// Each task settles independently; one provider failure never drops other results.
export async function runBounded(items, worker, concurrency = 4) {
  if (!Array.isArray(items)) throw new Error("items must be an array");
  if (typeof worker !== "function") throw new Error("worker must be a function");
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 32) {
    throw new Error("concurrency must be an integer from 1 to 32");
  }
  const results = new Array(items.length);
  let cursor = 0;
  async function consume() {
    while (true) {
      const index = cursor++;
      if (index >= items.length) return;
      try {
        results[index] = { status: "fulfilled", value: await worker(items[index], index) };
      } catch (error) {
        results[index] = {
          status: "rejected",
          error: String(error?.message || error).slice(0, 400)
        };
      }
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, consume));
  return results;
}
