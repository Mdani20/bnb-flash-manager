import test from "node:test";
import assert from "node:assert/strict";
import { runTenEnginePipeline, getTenEngineStageDefinitions } from "./ten-engine-pipeline.js";
const ids = getTenEngineStageDefinitions().map(stage => stage.id);
const allSuccess = Object.fromEntries(ids.map(id => [id, async () => {
  if (id === "net_profit_gate" || id === "fork_simulation") return { status: "success", verified: true, netProfitUsdWad: "99" };
  if (id === "opportunity_ranking") return { status: "success", verified: true, classification: "fork_positive" };
  if (id === "alerts") return { status: "success", deduplicated: true };
  return { status: "success" };
}]));
test("defines ten unique engines in dependency order", () => {
  assert.equal(ids.length, 10); assert.equal(new Set(ids).size, 10);
  assert.equal(ids[0], "historical_discovery"); assert.equal(ids[9], "alerts");
});
test("all explicit successful adapters complete without enabling execution", async () => {
  const result = await runTenEnginePipeline({ adapters: allSuccess });
  assert.equal(result.status, "complete"); assert.equal(result.counts.success, 10);
  assert.equal(result.execution, "disabled"); assert.equal(result.transactionSubmitted, false);
});
test("missing adapter blocks every dependent stage", async () => {
  const adapters = { ...allSuccess }; delete adapters.live_rpc_monitor;
  const result = await runTenEnginePipeline({ adapters });
  assert.equal(result.stages[1].status, "not_configured");
  assert.equal(result.stages[2].status, "blocked"); assert.equal(result.status, "incomplete");
});
test("screening-only output cannot unlock fork or alerts", async () => {
  const adapters = { ...allSuccess, net_profit_gate: async () => ({ status: "screened_profitable", verified: false }) };
  const result = await runTenEnginePipeline({ adapters });
  assert.equal(result.stages[6].status, "not_verified");
  assert.equal(result.stages[7].status, "blocked"); assert.equal(result.stages[9].status, "blocked");
});
test("preserves explicit not_configured adapter status", async () => {
  const adapters = { ...allSuccess, liquidation_policy: async () => ({ status: "not_configured", missing: ["EXECUTOR_ADDRESS"] }) };
  const result = await runTenEnginePipeline({ adapters });
  assert.equal(result.stages[3].status, "not_configured");
  assert.equal(result.stages[4].status, "blocked");
});

test("exceptions fail closed", async () => {
  const adapters = { ...allSuccess, liquidation_policy: async () => { throw new Error("policy RPC unavailable"); } };
  const result = await runTenEnginePipeline({ adapters });
  assert.equal(result.stages[3].status, "failed"); assert.equal(result.stages[4].status, "blocked");
});
test("adapters receive context and prior outputs", async () => {
  let observed;
  const adapters = { ...allSuccess, live_rpc_monitor: async input => { observed = input; return { status: "success" }; } };
  await runTenEnginePipeline({ adapters, context: { network: "bsc" } });
  assert.equal(observed.context.network, "bsc");
  assert.equal(observed.previous.historical_discovery.status, "success");
});
test("positive net-profit and fork stages require explicit verified evidence", async () => {
  const adapters = { ...allSuccess, net_profit_gate: async () => ({ status: "success", netProfitUsdWad: "99" }) };
  const result = await runTenEnginePipeline({ adapters });
  assert.equal(result.stages[6].status, "not_verified"); assert.equal(result.stages[7].status, "blocked");
});
test("ranking requires fork_positive evidence and alerts require deduplication", async () => {
  const adapters = { ...allSuccess, opportunity_ranking: async () => ({ status: "success", verified: true, classification: "fork_simulation_required" }) };
  const result = await runTenEnginePipeline({ adapters });
  assert.equal(result.stages[8].status, "not_verified"); assert.equal(result.stages[9].status, "blocked");
});
