import { classifyRpcFailure } from "./rpc-provider-errors.mjs";

/**
 * Retry only provider rate-limit responses. Historical-state errors, EVM
 * reverts, authorization failures, and deterministic RPC errors are terminal.
 */
export async function withRpcRateLimitRetry(operation, {
  method,
  maxRetries = 2,
  baseDelayMs = 750,
  sleep = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds)),
  onRetry = () => {}
} = {}) {
  if (typeof operation !== "function") throw new Error("RPC operation must be a function");
  if (!Number.isSafeInteger(maxRetries) || maxRetries < 0 || maxRetries > 4) {
    throw new Error("maxRetries must be an integer from 0 to 4");
  }
  if (!Number.isSafeInteger(baseDelayMs) || baseDelayMs < 1 || baseDelayMs > 10000) {
    throw new Error("baseDelayMs must be an integer from 1 to 10000");
  }
  let attempt = 0;
  while (true) {
    try {
      return await operation();
    } catch (error) {
      const detail = String(error?.message || error);
      if (classifyRpcFailure(method, detail) !== "rate_limited" || attempt >= maxRetries) {
        throw error;
      }
      const waitMs = baseDelayMs * (2 ** attempt);
      attempt++;
      onRetry({ method, attempt, waitMs, error: detail });
      await sleep(waitMs);
    }
  }
}
