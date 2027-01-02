const ADDRESS = /^0x[a-fA-F0-9]{40}$/;

export function parseCandidateList(raw, { min = 1, max = 50 } = {}) {
  if (typeof raw !== "string" || raw.length === 0) {
    throw new Error("Candidate list JSON is required");
  }
  let parsed;
  try { parsed = JSON.parse(raw); }
  catch { throw new Error("Candidate list must be valid JSON"); }
  if (!Array.isArray(parsed) || parsed.length < min || parsed.length > max) {
    throw new Error(`Candidate list must contain ${min}-${max} addresses`);
  }
  const unique = [];
  const seen = new Set();
  for (const address of parsed) {
    if (typeof address !== "string" || !ADDRESS.test(address)) {
      throw new Error("Candidate list contains an invalid EVM address");
    }
    const key = address.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      unique.push(key);
    }
  }
  if (unique.length < min) throw new Error("Candidate list has no unique addresses");
  return unique;
}
