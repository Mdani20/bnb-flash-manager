import test from "node:test";
import assert from "node:assert/strict";
import { buildExecutionReadiness } from "./execution-readiness.mjs";
import { runScheduledScanCycle } from "./worker.js";

test("master ON activates readiness pipeline but never enables live submission", () => {
  const result = buildExecutionReadiness({}, { enabled: true });
  assert.equal(result.pipelineEnabled, true);
  assert.equal(result.pipelineMode, "readiness_pipeline_active");
  assert.equal(result.liveExecutionEnabled, false);
  assert.equal(result.transactionSubmissionEnabled, false);
  assert.equal(result.readyForLiveTrading, false);
  assert.ok(result.blockers.some(item => item.id === "secure_signer"));
});

test("master OFF pauses readiness pipeline", () => {
  const result = buildExecutionReadiness({}, { enabled: false });
  assert.equal(result.pipelineEnabled, false);
  assert.equal(result.pipelineMode, "paused");
});

test("configured inputs are not mistaken for verified on-chain permissions", () => {
  const result = buildExecutionReadiness({
    EXECUTOR_ADDRESS: "0x1111111111111111111111111111111111111111",
    EXECUTOR_CALLER_ADDRESS: "0x2222222222222222222222222222222222222222",
    DEX_ROUTER_ALLOWLIST_JSON: '["0x3333333333333333333333333333333333333333"]',
    MAX_FEE_PER_GAS_WEI: "1",
    MAX_GAS_LIMIT: "1",
    MAX_REPAY_USD_WAD: "1",
    MINIMUM_PROFIT_USD_WAD: "1"
  }, { enabled: true });
  assert.equal(result.stages.find(x => x.id === "executor_address").status, "configured_unverified");
  assert.equal(result.stages.find(x => x.id === "operator").status, "configured_unverified");
  assert.equal(result.stages.find(x => x.id === "dex_router").status, "configured_unverified");
  assert.equal(result.stages.find(x => x.id === "risk_limits").status, "configured");
  assert.equal(result.liveExecutionEnabled, false);
});

test("scheduled scan cycle is stopped before D1 access when master switch is OFF", async () => {
  const result = await runScheduledScanCycle({
    WATCHER_STATE: { async get() { return { monitoringEnabled: false }; } }
  });
  assert.equal(result.status, "paused_by_master_control");
  assert.equal(result.opportunityScreeningEnabled, false);
  assert.equal(result.execution, "disabled");
});
