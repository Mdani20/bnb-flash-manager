import test from "node:test";
import assert from "node:assert/strict";
import { runTenEnginePipeline, getTenEngineStageDefinitions } from "./ten-engine-pipeline.js";

const ids = getTenEngineStageDefinitions().map(stage => stage.id);
const successfulAdapters = Object.fromEntries(ids.map(id => [id, async () => ({ status: "success" })]));

test("defines all ten engines in dependency order", () => {
  assert.equal(ids.length, 10);
  assert.equal(new Set(ids).size, 10);
  assert.equal(ids[0], "historical_discovery");
  assert.equal(ids[9], "alerts");
});

test("all ten stages run only when adapters explicitly return success", async () => {
  const result = await runTenEnginePipeline({ adapters: successfulAdapters });
  assert.equal(result.status, "complete");
  assert.equal(result.counts.success, 10);
  assert.equal(result.execution, "disabled");
  assert.equal(result.transactionSubmitted, false);
});

test("missing adapter blocks dependent stages rather than fabricating success", async () => {
  const adapters = { ...successfulAdapters };
  delete adapters.live_rpc_monitor;
  const result = await runTenEnginePipeline({ adapters });
  assert.equal(result.stages[0].status, "success");
  assert.equal(result.stages[1].status, "not_configured");
  assert.equal(result.stages[2].status, "blocked");
  assert.equal(result.status, "incomplete");
});

test("unverified screening output cannot unlock downstream stages", async () => {
  const adapters = { ...successfulAdapters,
    net_profit_gate: async () => ({ status: "screened_profitable", verified: false })
  };
  const result = await runTenEnginePipeline({ adapters });
  assert.equal(result.stages[6].status, "not_verified");
  assert.equal(result.stages[7].status, "blocked");
  assert.equal(result.stages[8].status, "blocked");
  assert.equal(result.stages[9].status, "blocked");
});

test("exceptions fail closed and prevent later stages", async () => {
  const adapters = { ...successfulAdapters,
    liquidation_policy: async () => { throw new Error("policy RPC unavailable"); }
  };
  const result = await runTenEnginePipeline({ adapters });
  assert.equal(result.stages[3].status, "failed");
  assert.equal(result.stages[4].status, "blocked");
  assert.match(result.stages[3].error, /policy RPC unavailable/);
});

test("stage adapters receive context and prior stage outputs", async () => {
  let observed;
  const adapters = { ...successfulAdapters,
    live_rpc_monitor: async input => {
      observed = input;
      return { status: "success", block: 123 };
    }
  };
  await runTenEnginePipeline({ adapters, context: { network: "bsc" } });
  assert.equal(observed.context.network, "bsc");
  assert.equal(observed.previous.historical_discovery.status, "success");
});
