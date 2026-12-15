const ARCHIVE_STATE_PATTERNS = [
  /missing trie node/i,
  /historical state (?:is )?(?:unavailable|not available)/i,
  /state (?:is )?pruned/i,
  /archive node required/i,
  /historical data unavailable/i
];

const TRANSIENT_TRANSPORT_PATTERNS = [
  /HTTP (?:429|500|502|503|504)/i,
  /rate.?limit/i,
  /limit exceeded/i,
  /timeout/i,
  /temporar/i,
  /overload/i,
  /ECONNRESET/i,
  /fetch failed/i,
  /connection reset/i
];

export function isArchiveStateUnavailable(error) {
  return ARCHIVE_STATE_PATTERNS.some(pattern => pattern.test(String(error)));
}

export function isTransientTransportFailure(error) {
  return TRANSIENT_TRANSPORT_PATTERNS.some(pattern => pattern.test(String(error)));
}
