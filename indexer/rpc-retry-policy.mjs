// Retry classification for BNB RPC providers.
// HTTP 429 and rate-limit responses are transient, not permanent provider failures.
export function isTransientRpcError(error) {
  return /HTTP (408|425|429|500|502|503|504)|rate.?limit|limit exceeded|timeout|temporar|overload|ECONNRESET|fetch failed/i.test(String(error));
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
