export function terminalProviderStopReason(httpStatus, detail = "") {
  if (httpStatus === 401 || httpStatus === 403 || /unauthori[sz]ed|archive.{0,30}(required|access|auth)|access.{0,20}denied/i.test(detail)) {
    return "provider requires archive authorization; larger probes skipped";
  }
  if (httpStatus === 413 || /payload too large|request entity too large|range.{0,30}(too large|limit)|block range limit/i.test(detail)) {
    return "provider rejected this range size; larger probes skipped";
  }
  if (httpStatus === 429 || /rate.?limit|too many requests|daily request limit|quota exceeded|request limit exceeded|\b-32005\b/i.test(detail)) {
    return "provider throttled or quota-limited requests; larger probes skipped";
  }
  return null;
}
