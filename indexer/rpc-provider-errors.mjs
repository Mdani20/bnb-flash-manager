export function terminalProviderStopReason(httpStatus) {
  if (httpStatus === 401 || httpStatus === 403) return "provider requires archive authorization; larger probes skipped";
  if (httpStatus === 413) return "provider rejected this range size; larger probes skipped";
  if (httpStatus === 429) return "provider throttled requests; larger probes skipped";
  return null;
}
