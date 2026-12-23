const UINT = /^(0|[1-9][0-9]*)$/;

function positiveInteger(value) {
  if (typeof value === "bigint") return value > 0n;
  if (typeof value === "number") return Number.isSafeInteger(value) && value > 0;
  return typeof value === "string" && UINT.test(value) && BigInt(value) > 0n;
}

function blockAge(currentBlock, candidateBlock) {
  const current = Number(currentBlock);
  const candidate = Number(candidateBlock);
  if (!Number.isSafeInteger(current) || !Number.isSafeInteger(candidate) ||
      current < 0 || candidate < 0 || candidate > current) return null;
  return current - candidate;
}

/**
 * Conservative triage layer. It never upgrades a quote/screening result into
 * an executable opportunity. Only an explicit successful fork result with a
 * positive measured net profit can reach fork_positive.
 */
export function classifyOpportunityEvidence(candidate, {
  currentBlock,
  maxBlockAge = 20,
  minimumNetProfitUsdWad = "1"
} = {}) {
  if (!candidate || typeof candidate !== "object") {
    return { classification: "insufficient_evidence", rank: 0, reasons: ["candidate_missing"] };
  }
  const reasons = [];
  const age = blockAge(currentBlock, candidate.blockNumber ?? candidate.evaluatedAtBlock);
  if (age === null) reasons.push("valid_current_and_candidate_block_required");
  else if (!Number.isSafeInteger(maxBlockAge) || maxBlockAge < 0 || age > maxBlockAge) {
    reasons.push("candidate_block_stale");
  }

  const net = candidate.netProfitUsdWad ?? candidate.net_profit_usd_wad;
  const forkPassed = candidate.forkSimulation?.status === "passed" ||
    candidate.forkSimulationStatus === "passed";
  const forkNet = candidate.forkSimulation?.netProfitUsdWad ??
    candidate.forkNetProfitUsdWad;

  if (candidate.status === "rejected" || candidate.status === "screened_not_profitable" ||
      candidate.status === "policy_denied") {
    return { classification: "rejected", rank: 0, blockAge: age, reasons: ["candidate_rejected_by_upstream_gate", ...reasons] };
  }
  if (reasons.length) {
    return { classification: "recheck_required", rank: 1, blockAge: age, reasons };
  }

  // Fork evidence is authoritative for the fork-positive classification;
  // it must not depend on a separate screening estimate being present.
  if (forkPassed && positiveInteger(forkNet)) {
    if (BigInt(forkNet) >= BigInt(minimumNetProfitUsdWad)) {
      return {
        classification: "fork_positive",
        rank: 3,
        blockAge: age,
        netProfitUsdWad: String(forkNet),
        reasons: ["positive_net_profit_confirmed_by_fork_simulation"],
        execution: "disabled"
      };
    }
    return {
      classification: "below_minimum_profit",
      rank: 1,
      blockAge: age,
      reasons: ["fork_net_profit_below_configured_minimum"]
    };
  }

  if (!positiveInteger(net)) {
    return {
      classification: "insufficient_evidence",
      rank: 1,
      blockAge: age,
      reasons: ["positive_net_profit_not_proven"]
    };
  }
  if (BigInt(net) < BigInt(minimumNetProfitUsdWad)) {
    return {
      classification: "below_minimum_profit",
      rank: 1,
      blockAge: age,
      reasons: ["net_profit_below_configured_minimum"]
    };
  }

  return {
    classification: "fork_simulation_required",
    rank: 2,
    blockAge: age,
    estimatedNetProfitUsdWad: String(net),
    reasons: ["screening_estimate_is_not_execution_proof"],
    execution: "disabled"
  };
}

/** Stable descending priority; input objects are not mutated. */
export function rankOpportunityEvidence(candidates, options = {}) {
  if (!Array.isArray(candidates)) throw new Error("candidates must be an array");
  return candidates.map((candidate, index) => ({
    candidate,
    sourceIndex: index,
    ...classifyOpportunityEvidence(candidate, options)
  })).sort((a, b) => b.rank - a.rank ||
    (a.blockAge ?? Number.MAX_SAFE_INTEGER) - (b.blockAge ?? Number.MAX_SAFE_INTEGER) ||
    a.sourceIndex - b.sourceIndex);
}
