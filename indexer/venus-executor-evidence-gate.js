const ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const HASH_RE = /^0x[0-9a-fA-F]{64}$/;

function positiveInteger(value) {
  try { return BigInt(value) > 0n; } catch { return false; }
}

function nonNegativeInteger(value) {
  try { return BigInt(value) >= 0n; } catch { return false; }
}

/**
 * Evaluate post-deployment evidence without performing RPC calls or transactions.
 * Every protocol observation must refer to the same pinned block. Profit is
 * recomputed from gross proceeds and itemized costs; caller-supplied net profit
 * is deliberately ignored.
 */
export function evaluateVenusExecutorEvidence(evidence) {
  const failures = [];
  const fail = (code) => failures.push(code);

  if (!evidence || typeof evidence !== "object") {
    return { status: "BLOCKED", passed: false, failures: ["evidence_missing"] };
  }

  if (evidence.chainId !== 56) fail("wrong_chain");
  const observations = evidence.observations;
  if (!Array.isArray(observations) || observations.length === 0) {
    fail("pinned_observations_missing");
  } else {
    const blocks = new Set(observations.map((item) => String(item?.blockNumber ?? "")));
    const hashes = new Set(observations.map((item) => String(item?.blockHash ?? "").toLowerCase()));
    if (observations.some((item) => !positiveInteger(item?.blockNumber) || !HASH_RE.test(item?.blockHash ?? ""))) {
      fail("pinned_observation_incomplete");
    }
    if (blocks.size !== 1 || hashes.size !== 1) fail("mixed_pinned_blocks");
  }

  const executor = evidence.executor ?? {};
  if (!ADDRESS_RE.test(executor.address ?? "") || /^0x0{40}$/i.test(executor.address ?? "")) fail("executor_address_missing");
  if (executor.runtimeCodePresent !== true) fail("executor_runtime_missing");
  if (!HASH_RE.test(executor.runtimeHash ?? "") ||
      !HASH_RE.test(executor.expectedArtifactRuntimeHash ?? "") ||
      executor.runtimeHash?.toLowerCase() !== executor.expectedArtifactRuntimeHash?.toLowerCase()) {
    fail("executor_runtime_mismatch");
  }

  const venus = evidence.venus ?? {};
  for (const [field, code] of [
    ["flashLoanFacetRuntimeMatch", "flashloan_facet_runtime_unverified"],
    ["liquidatorRuntimeMatch", "liquidator_runtime_unverified"],
    ["marketFacetRuntimeMatch", "market_facet_runtime_unverified"],
    ["executorAuthorized", "executor_not_authorized"],
    ["borrowerAllowed", "borrower_not_allowed"],
    ["actualCallerAuthorized", "actual_caller_not_authorized"],
    ["marketConfigReadable", "market_config_unreadable"],
    ["marketFlashLoanEnabled", "market_flashloan_disabled"],
  ]) if (venus[field] !== true) fail(code);
  if (venus.globalFlashLoanPaused !== false) fail("global_flashloan_paused_or_unknown");

  const assets = evidence.repayment?.assets;
  if (!Array.isArray(assets) || assets.length === 0) {
    fail("repayment_evidence_missing");
  } else {
    for (const [index, asset] of assets.entries()) {
      if (!positiveInteger(asset?.principal) || !nonNegativeInteger(asset?.premium) ||
          !positiveInteger(asset?.requiredRepayment) || !positiveInteger(asset?.actualRepayment)) {
        fail(`repayment_amount_invalid_${index}`);
        continue;
      }
      if (BigInt(asset.requiredRepayment) !== BigInt(asset.principal) + BigInt(asset.premium) ||
          BigInt(asset.actualRepayment) < BigInt(asset.requiredRepayment)) {
        fail(`full_repayment_not_proven_${index}`);
      }
    }
  }

  const gas = evidence.gas ?? {};
  if (!positiveInteger(gas.estimatedGas) || !positiveInteger(gas.gasPriceWei) ||
      !positiveInteger(gas.nativeCostWei) ||
      (positiveInteger(gas.estimatedGas) && positiveInteger(gas.gasPriceWei) &&
       BigInt(gas.nativeCostWei ?? 0) !== BigInt(gas.estimatedGas) * BigInt(gas.gasPriceWei))) {
    fail("exact_gas_estimate_missing");
  }

  const profit = evidence.profit ?? {};
  if (typeof profit.currency !== "string" || !profit.currency.trim() ||
      !nonNegativeInteger(profit.grossAmount) || !nonNegativeInteger(profit.minimumNetAmount) ||
      !Array.isArray(profit.costs) || profit.costs.length === 0) {
    fail("profit_accounting_incomplete");
  }

  let netAmount = null;
  if (typeof profit.currency === "string" && nonNegativeInteger(profit.grossAmount) &&
      nonNegativeInteger(profit.minimumNetAmount) && Array.isArray(profit.costs) && profit.costs.length > 0) {
    let totalCosts = 0n;
    let gasCostCount = 0;
    for (const [index, cost] of profit.costs.entries()) {
      if (cost?.currency !== profit.currency || !nonNegativeInteger(cost?.amount)) {
        fail(`cost_invalid_or_currency_mismatch_${index}`);
        continue;
      }
      if (cost.kind === "gas") {
        gasCostCount += 1;
        if (!positiveInteger(gas.nativeCostWei) ||
            String(cost.nativeCostWei) !== String(gas.nativeCostWei) ||
            !positiveInteger(cost.valuationRateNumerator) ||
            !positiveInteger(cost.valuationRateDenominator)) {
          fail("gas_cost_conversion_unverified");
        } else {
          const numerator = BigInt(gas.nativeCostWei) * BigInt(cost.valuationRateNumerator);
          const denominator = BigInt(cost.valuationRateDenominator);
          const converted = (numerator + denominator - 1n) / denominator;
          if (BigInt(cost.amount) !== converted) fail("gas_cost_conversion_mismatch");
        }
      }
      totalCosts += BigInt(cost.amount);
    }
    if (gasCostCount !== 1) fail("gas_cost_not_itemized_exactly_once");
    netAmount = (BigInt(profit.grossAmount) - totalCosts).toString();
    if (BigInt(netAmount) <= BigInt(profit.minimumNetAmount)) fail("net_profit_below_required_minimum");
  }

  return {
    status: failures.length === 0 ? "PASS" : "BLOCKED",
    passed: failures.length === 0,
    failures,
    computedNetAmount: netAmount,
    currency: typeof profit.currency === "string" ? profit.currency : null,
  };
}
