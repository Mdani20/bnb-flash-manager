export function classifyRpcFailure(method, detail = "") {
  const message = String(detail);
  if (method === "eth_call" && /execution reverted/i.test(message)) return "execution_revert";
  if (/missing trie node|historical state unavailable|state is not available/i.test(message)) return "historical_state_unavailable";
  if (/HTTP 429|rate.?limit|too many requests|quota exceeded|daily request limit|-32005(?:\\b|$)/i.test(message)) return "rate_limited";
  if (/HTTP 401|HTTP 403|unauthori[sz]ed|access denied/i.test(message)) return "authorization";
  if (/HTTP 413|payload too large|range too large|block range limit|too many results/i.test(message)) return "range_limit";
  if (/timeout|timed out|ECONNRESET|fetch failed|overload|temporar/i.test(message)) return "transport_transient";
  if (/Malformed eth_call result/i.test(message)) return "malformed_result";
  return "other";
}

export function terminalProviderStopReason(httpStatus, detail = "") {
  if (httpStatus === 401 || httpStatus === 403 || /unauthori[sz]ed|archive.{0,30}(required|access|auth)|access.{0,20}denied/i.test(detail)) {
    return "provider requires archive authorization; larger probes skipped";
  }
  if (httpStatus === 413 || /payload too large|request entity too large|range.{0,30}(too large|limit)|block range limit/i.test(detail)) {
    return "provider rejected this range size; larger probes skipped";
  }
  if (httpStatus === 429 || /rate.?limit|too many requests|daily request limit|quota exceeded|request limit exceeded|-32005(?:\\b|$)/i.test(detail)) {
    return "provider throttled or quota-limited requests; larger probes skipped";
  }
  return null;
}
