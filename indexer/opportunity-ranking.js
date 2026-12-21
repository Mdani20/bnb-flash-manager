// Deterministic ranking of independently verified simulation results.
// Ranking never upgrades a screening result into execution authorization.
export function rankVerifiedOpportunities(candidates, limit = 10) {
  if (!Array.isArray(candidates)) throw new Error("candidates must be an array");
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) throw new Error("limit must be from 1 to 100");
  const accepted = [], rejected = [];
  for (const candidate of candidates) {
    const reasons = [];
    if (candidate?.eligibilityVerified !== true) reasons.push("liquidation eligibility is not verified");
    if (candidate?.simulationVerified !== true) reasons.push("transaction simulation is not verified");
    let profit = 0n;
    try {
      if (candidate?.netProfitRaw === undefined || candidate?.netProfitRaw === null) throw new Error();
      profit = BigInt(candidate.netProfitRaw);
      if (profit <= 0n) reasons.push("net profit is not positive");
    } catch { reasons.push("netProfitRaw is missing or invalid"); }
    if (reasons.length) { rejected.push({ candidateId: candidate?.candidateId ?? null, reasons }); continue; }
    const risk = Number(candidate.riskScore);
    if (!Number.isFinite(risk) || risk < 0 || risk > 100) {
      rejected.push({ candidateId: candidate?.candidateId ?? null, reasons: ["riskScore must be between 0 and 100"] });
      continue;
    }
    accepted.push({ ...candidate, _profit: profit, _risk: risk });
  }
  accepted.sort((a,b) => a._profit === b._profit
    ? a._risk - b._risk
    : (a._profit > b._profit ? -1 : 1));
  return {
    ranked: accepted.slice(0, limit).map(({ _profit, _risk, ...candidate }, index) => ({
      rank: index + 1, ...candidate
    })),
    rejected,
    eligibleCount: accepted.length,
    execution: "disabled",
    note: "Ranking is advisory only. Candidates require independent on-chain and transaction-level verification; no transaction is submitted."
  };
}
