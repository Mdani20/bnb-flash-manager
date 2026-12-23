import test from "node:test";
import assert from "node:assert/strict";
import { classifyOpportunityEvidence, rankOpportunityEvidence } from "./opportunity-intelligence.js";

test("screened positive estimate requires a fork simulation", () => {
  const result = classifyOpportunityEvidence({
    status: "screened_profitable",
    blockNumber: 100,
    net_profit_usd_wad: "250"
  }, { currentBlock: 105, minimumNetProfitUsdWad: "100" });
  assert.equal(result.classification, "fork_simulation_required");
  assert.equal(result.execution, "disabled");
});

test("only positive fork-confirmed net profit reaches fork_positive", () => {
  const result = classifyOpportunityEvidence({
    status: "screened_profitable",
    blockNumber: 100,
    forkSimulation: { status: "passed", netProfitUsdWad: "250" }
  }, { currentBlock: 105, minimumNetProfitUsdWad: "100" });
  assert.equal(result.classification, "fork_positive");
  assert.equal(result.netProfitUsdWad, "250");
  assert.equal(result.execution, "disabled");
});

test("stale candidate must be rechecked even with positive estimate", () => {
  const result = classifyOpportunityEvidence({
    status: "screened_profitable", blockNumber: 10, netProfitUsdWad: "250"
  }, { currentBlock: 100, maxBlockAge: 20 });
  assert.equal(result.classification, "recheck_required");
});

test("zero, negative, and absent net profit never qualify", () => {
  for (const netProfitUsdWad of ["0", "-1", undefined]) {
    const result = classifyOpportunityEvidence({
      status: "screened_profitable", blockNumber: 100, netProfitUsdWad
    }, { currentBlock: 100 });
    assert.notEqual(result.classification, "fork_positive");
  }
});

test("upstream rejections remain rejected", () => {
  const result = classifyOpportunityEvidence({
    status: "screened_not_profitable", blockNumber: 100, netProfitUsdWad: "500"
  }, { currentBlock: 100 });
  assert.equal(result.classification, "rejected");
});

test("ranking prioritizes fork-positive over estimate-only candidates", () => {
  const ranked = rankOpportunityEvidence([
    { status: "screened_profitable", blockNumber: 100, netProfitUsdWad: "500" },
    { status: "screened_profitable", blockNumber: 100, forkSimulationStatus: "passed", forkNetProfitUsdWad: "200" }
  ], { currentBlock: 101 });
  assert.equal(ranked[0].classification, "fork_positive");
  assert.equal(ranked[1].classification, "fork_simulation_required");
});
