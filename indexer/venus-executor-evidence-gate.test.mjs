import test from "node:test";
import assert from "node:assert/strict";
import { evaluateVenusExecutorEvidence } from "./venus-executor-evidence-gate.js";

const goodEvidence = () => ({
  chainId: 56,
  observations: [
    { name: "unitroller", blockNumber: 141354089, blockHash: "0x" + "a".repeat(64) },
    { name: "executor", blockNumber: 141354089, blockHash: "0x" + "a".repeat(64) },
    { name: "market", blockNumber: 141354089, blockHash: "0x" + "a".repeat(64) },
  ],
  executor: {
    address: "0x1234567890123456789012345678901234567890",
    runtimeCodePresent: true,
    runtimeHash: "0x" + "b".repeat(64),
    expectedArtifactRuntimeHash: "0x" + "b".repeat(64),
  },
  venus: {
    flashLoanFacetRuntimeMatch: true,
    liquidatorRuntimeMatch: true,
    marketFacetRuntimeMatch: true,
    executorAuthorized: true,
    borrowerAllowed: true,
    actualCallerAuthorized: true,
    marketConfigReadable: true,
    marketFlashLoanEnabled: true,
    globalFlashLoanPaused: false,
  },
  repayment: {
    assets: [{ principal: "1000", premium: "5", requiredRepayment: "1005", actualRepayment: "1005" }],
  },
  gas: { estimatedGas: "300000", gasPriceWei: "3000000000", nativeCostWei: "900000000000000" },
  profit: {
    currency: "USD_MICRO",
    grossAmount: "1000000",
    minimumNetAmount: "10000",
    costs: [
      { kind: "gas", currency: "USD_MICRO", amount: "100000", nativeCostWei: "900000000000000", valuationRateNumerator: "1", valuationRateDenominator: "9000000000" },
      { kind: "flash_premium", currency: "USD_MICRO", amount: "50000" },
      { kind: "dex_fees_slippage_reserve", currency: "USD_MICRO", amount: "100000" },
    ],
  },
});

test("passes only when same-block deployment, authorization, repayment, gas and net-profit evidence is complete", () => {
  const result = evaluateVenusExecutorEvidence(goodEvidence());
  assert.equal(result.status, "PASS");
  assert.equal(result.computedNetAmount, "750000");
});

test("fails closed when observations mix block numbers or hashes", () => {
  const evidence = goodEvidence();
  evidence.observations[2].blockNumber += 1;
  assert.ok(evaluateVenusExecutorEvidence(evidence).failures.includes("mixed_pinned_blocks"));
  const otherHash = goodEvidence();
  otherHash.observations[1].blockHash = "0x" + "c".repeat(64);
  assert.ok(evaluateVenusExecutorEvidence(otherHash).failures.includes("mixed_pinned_blocks"));
});

test("fails closed without an actual deployed Executor address and matching runtime", () => {
  const evidence = goodEvidence();
  evidence.executor.address = "0x0000000000000000000000000000000000000000";
  evidence.executor.runtimeCodePresent = false;
  evidence.executor.runtimeHash = "0x" + "d".repeat(64);
  const failures = evaluateVenusExecutorEvidence(evidence).failures;
  assert.ok(failures.includes("executor_address_missing"));
  assert.ok(failures.includes("executor_runtime_missing"));
  assert.ok(failures.includes("executor_runtime_mismatch"));
});

test("fails closed when project Executor authorization or borrower policy is absent", () => {
  const evidence = goodEvidence();
  evidence.venus.executorAuthorized = false;
  evidence.venus.borrowerAllowed = false;
  evidence.venus.actualCallerAuthorized = false;
  const failures = evaluateVenusExecutorEvidence(evidence).failures;
  assert.ok(failures.includes("executor_not_authorized"));
  assert.ok(failures.includes("borrower_not_allowed"));
  assert.ok(failures.includes("actual_caller_not_authorized"));
});

test("rejects partial repayment even when other evidence passes", () => {
  const evidence = goodEvidence();
  evidence.repayment.assets[0].actualRepayment = "1004";
  assert.ok(evaluateVenusExecutorEvidence(evidence).failures.includes("full_repayment_not_proven_0"));
});

test("requires explicit exact gas estimate and an itemized gas cost", () => {
  const evidence = goodEvidence();
  evidence.gas.estimatedGas = "0";
  evidence.profit.costs = evidence.profit.costs.filter((cost) => cost.kind !== "gas");
  const failures = evaluateVenusExecutorEvidence(evidence).failures;
  assert.ok(failures.includes("exact_gas_estimate_missing"));
  assert.ok(failures.includes("gas_cost_not_itemized_exactly_once"));
});

test("recomputes net profit and rejects non-positive or below-threshold outcomes", () => {
  const evidence = goodEvidence();
  evidence.profit.grossAmount = "250000";
  assert.ok(evaluateVenusExecutorEvidence(evidence).failures.includes("net_profit_below_required_minimum"));
  evidence.profit.grossAmount = "1000000";
  evidence.profit.costs[0].currency = "EUR_MICRO";
  assert.ok(evaluateVenusExecutorEvidence(evidence).failures.some((failure) => failure.startsWith("cost_invalid_or_currency_mismatch")));
});

test("never trusts caller-supplied net profit and rejects missing evidence", () => {
  assert.equal(evaluateVenusExecutorEvidence(null).status, "BLOCKED");
  const evidence = goodEvidence();
  evidence.profit.netAmount = "999999999";
  evidence.profit.grossAmount = "100";
  assert.ok(evaluateVenusExecutorEvidence(evidence).failures.includes("net_profit_below_required_minimum"));
});
