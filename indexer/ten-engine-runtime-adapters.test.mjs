import test from "node:test";
import assert from "node:assert/strict";
import { runTenEngineRuntime, createTenEngineRuntimeAdapters } from "./ten-engine-runtime-adapters.js";

function fakeDb() {
  const calls = [];
  return {
    calls,
    prepare(sql) {
      return {
        bind() { return this; },
        async first() {
          calls.push(["first", sql]);
          return null;
        },
        async all() {
          calls.push(["all", sql]);
          if (sql.includes("FROM indexer_state")) {
            return { results: [{ key: "cursor_block", value: "100" }, { key: "start_block", value: "50" }] };
          }
          return { results: [] };
        }
      };
    }
  };
}

test("runtime connects read-only history, RPC and health adapters; later stages fail closed", async () => {
  const DB = fakeDb();
  const rpcCalls = [];
  const rpc = async (method, params) => {
    rpcCalls.push([method, params]);
    if (method === "eth_chainId") return "0x38";
    if (method === "eth_blockNumber") return "0x64";
    if (method === "eth_getBlockByNumber") return { number: "0x60" };
    throw new Error("Unexpected RPC method " + method);
  };
  const result = await runTenEngineRuntime({ env: { DB }, rpc });
  assert.equal(result.status, "incomplete");
  assert.equal(result.stages[0].status, "success");
  assert.equal(result.stages[0].output.indexedThroughBlock, 100);
  assert.equal(DB.calls.filter(([kind, sql]) => kind === "all" && sql.includes("FROM indexer_state")).length, 1);
  assert.ok(DB.calls.every(([, sql]) => !/COUNT\s*\(\*\)/i.test(sql)));
  assert.equal(result.stages[1].status, "success");
  assert.equal(result.stages[1].output.blockTag, "0x60");
  assert.equal(result.stages[2].status, "success");
  assert.equal(result.stages[2].output.shortfallAccountsWithAccruedDebtAndCollateral, 0);
  assert.equal(result.stages[3].status, "not_configured");
  assert.equal(result.stages[6].status, "blocked");
  assert.equal(result.execution, "disabled");
  assert.equal(result.transactionSubmitted, false);
  assert.ok(rpcCalls.some(([method]) => method === "eth_chainId"));
  assert.ok(DB.calls.every(([kind]) => kind !== "run" && kind !== "batch"));
});

test("runtime rejects missing DB or RPC rather than fabricating a result", async () => {
  await assert.rejects(() => runTenEngineRuntime({ env: {}, rpc: async () => "0x38" }), /D1 binding and RPC adapter are required/);
  await assert.rejects(() => runTenEngineRuntime({ env: { DB: fakeDb() } }), /D1 binding and RPC adapter are required/);
});


test("partial account-health RPC failures are never marked verified", async () => {
  const DB = {
    prepare(sql) {
      return {
        bind() { return this; },
        async first() { return null; },
        async all() {
          if (sql.includes("FROM indexed_accounts")) {
            return { results: [{ address: "0x1111111111111111111111111111111111111111" }] };
          }
          return { results: [] };
        }
      };
    }
  };
  const rpc = async (method) => {
    if (method === "eth_chainId") return "0x38";
    if (method === "eth_blockNumber") return "0x64";
    if (method === "eth_getBlockByNumber") return { number: "0x60" };
    throw new Error("simulated RPC read failure");
  };
  const adapters = createTenEngineRuntimeAdapters({ env: { DB }, rpc });
  await adapters.live_rpc_monitor();
  const result = await adapters.account_health();
  assert.equal(result.status, "not_verified");
  assert.equal(result.verified, false);
  assert.equal(result.rpcErrors, 1);
  assert.equal(result.shortfallAccountsWithAccruedDebtAndCollateral, 0);
});


test("live health scan prioritizes previously recorded shortfall accounts", async () => {
  const priorityAddress = "0x1111111111111111111111111111111111111111";
  const queries = [];
  const DB = {
    prepare(sql) {
      return {
        bind(...args) { this.args = args; return this; },
        async first() { return null; },
        async all() {
          queries.push(sql);
          if (sql.includes("FROM indexed_account_health")) {
            return { results: [{ address: priorityAddress }] };
          }
          if (sql.includes("FROM indexed_accounts")) {
            throw new Error("recent-account fallback should not run when priority fills the batch");
          }
          return { results: [] };
        }
      };
    }
  };
  const rpc = async (method) => {
    if (method === "eth_chainId") return "0x38";
    if (method === "eth_blockNumber") return "0x64";
    if (method === "eth_getBlockByNumber") return { number: "0x60" };
    if (method === "eth_call") throw new Error("simulated live account read failure");
    throw new Error("Unexpected RPC method " + method);
  };
  const adapters = createTenEngineRuntimeAdapters({ env: { DB }, rpc, maxCandidates: 1 });
  await adapters.live_rpc_monitor();
  const result = await adapters.account_health();
  assert.equal(result.status, "not_verified");
  assert.equal(result.rpcErrors, 1);
  assert.ok(queries.some(sql => sql.includes("FROM indexed_account_health")));
  assert.ok(!queries.some(sql => sql.includes("FROM indexed_accounts")));
});
