// Shared, paced RPC client for archive-heavy BNB discovery.
// A 429 cools down the affected provider instead of immediately hammering it again.
export function isTransientRpcError(error) {
  return /HTTP (408|425|429|500|502|503|504)|rate.?limit|too many requests|timeout|temporar|overload|ECONNRESET|fetch failed/i.test(String(error));
}

export function isPermanentlyUnavailableRpcError(error) {
  return /RPC HTTP (401|402|403|404) from |daily limit|daily quota|quota exceeded|usage limit|missing trie node|historical state unavailable/i.test(String(error));
}

export function nextRpcEndpoint(urls, unavailableUrls, failedUrl) {
  const available = urls.filter(url => !unavailableUrls.has(url));
  if (available.length === 0) return null;
  if (available.length === 1) return available[0];
  const failedIndex = available.indexOf(failedUrl);
  return available[(failedIndex < 0 ? 0 : failedIndex + 1) % available.length];
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

function retryAfterMs(response) {
  const raw = response?.headers?.get?.("retry-after");
  if (!raw) return 0;
  const seconds = Number(raw);
  if (Number.isFinite(seconds) && seconds >= 0) return Math.min(seconds * 1000, 120000);
  const date = Date.parse(raw);
  return Number.isFinite(date) ? Math.max(0, Math.min(date - Date.now(), 120000)) : 0;
}

export function createRpcRequester({
  urls, fetchImpl = fetch, minIntervalMs = 300, maxAttempts = 6, timeoutMs = 15000,
  rateLimitBaseMs = 5000, rateLimitMaxMs = 60000
}) {
  const endpoints = [...new Set((urls || []).map(value => String(value).trim()).filter(Boolean))];
  if (!endpoints.length) throw new Error("At least one RPC endpoint is required");
  const cooldownUntil = new Map(endpoints.map(url => [url, 0]));
  const failures = new Map(endpoints.map(url => [url, 0]));
  let cursor = 0;
  let requestId = 0;
  let nextRequestAt = 0;

  return async function rpc(method, params) {
    const errors = [];
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      const now = Date.now();
      const ordered = endpoints.map((url, index) => ({url,index}))
        .sort((a,b) => {
          const da = Math.max(cooldownUntil.get(a.url), nextRequestAt);
          const db = Math.max(cooldownUntil.get(b.url), nextRequestAt);
          return da - db || ((a.index - cursor + endpoints.length) % endpoints.length) -
            ((b.index - cursor + endpoints.length) % endpoints.length);
        });
      const endpoint = ordered[0].url;
      cursor = (endpoints.indexOf(endpoint) + 1) % endpoints.length;
      const waitUntil = Math.max(cooldownUntil.get(endpoint), nextRequestAt);
      if (waitUntil > now) await sleep(waitUntil - now);
      nextRequestAt = Date.now() + minIntervalMs;

      try {
        const response = await fetchImpl(endpoint, {
          method: "POST",
          headers: {"content-type":"application/json"},
          body: JSON.stringify({jsonrpc:"2.0",id:++requestId,method,params}),
          signal: AbortSignal.timeout(timeoutMs)
        });
        if (!response.ok) {
          const error = new Error("RPC HTTP " + response.status);
          if (response.status === 429) {
            const count = (failures.get(endpoint) || 0) + 1;
            failures.set(endpoint, count);
            const backoff = Math.min(rateLimitBaseMs * (2 ** (count - 1)), rateLimitMaxMs);
            cooldownUntil.set(endpoint, Date.now() + Math.max(backoff, retryAfterMs(response)));
          }
          if (!isTransientRpcError(error) || attempt === maxAttempts - 1) {
            errors.push(new URL(endpoint).host + ": " + error.message);
            break;
          }
          errors.push(new URL(endpoint).host + ": " + error.message);
          continue;
        }
        const payload = await response.json();
        if (payload.error) throw new Error(method + " RPC error: " + (payload.error.message || JSON.stringify(payload.error)));
        if (!("result" in payload)) throw new Error(method + " returned no result");
        failures.set(endpoint, 0);
        cooldownUntil.set(endpoint, 0);
        return payload.result;
      } catch (error) {
        errors.push(new URL(endpoint).host + ": " + String(error).slice(0,180));
        // Missing historical trie state is a provider-local capability failure,
        // not a reason to abort while another configured archive endpoint may work.
        if (isPermanentlyUnavailableRpcError(error)) {
          if (endpoints.length === 1 || attempt === maxAttempts - 1) break;
          cooldownUntil.set(endpoint, Date.now() + 60000);
          continue;
        }
        if (!isTransientRpcError(error) || attempt === maxAttempts - 1) break;
        if (!cooldownUntil.get(endpoint) || cooldownUntil.get(endpoint) < Date.now()) {
          cooldownUntil.set(endpoint, Date.now() + Math.min(1000 * (2 ** attempt), 10000));
        }
      }
    }
    throw new Error(method + " failed across configured RPC endpoints: " + errors.join(" | "));
  };
}
