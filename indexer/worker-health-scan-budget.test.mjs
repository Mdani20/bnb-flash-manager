import test from "node:test";
import assert from "node:assert/strict";
import { buildShortfallPriorityQuery, createHealthScanEnv, readPositionsSafely, runIndexingSafely, scanCandidateHealth } from "./worker.js";

const account = "0x1111111111111111111111111111111111111111";
const word = value => BigInt(value).toString(16).padStart(64, "0");
const liquidity = shortfall => "0x" + word(0) + word(0) + word(shortfall);
const emptyAssets = "0x" + word(32) + word(0);
const oneAsset = "0x" + word(32) + word(1) + word(BigInt("0x2222222222222222222222222222222222222222"));

function mockEnv({ shortfall, positionRefreshFails = false }) {
  const calls = [];
  const writes = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const request = JSON.parse(init.body);
    calls.push(request.method === "eth_call" ? request.params[0].data.slice(0, 10) : request.method);
    let result;
    if (request.method === "eth_call" && request.params[0].to?.toLowerCase() === "0xca11bde05977b3631167028862be2a173976ca11") {
      if (positionRefreshFails) {
        return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, error: { code: -32000, message: "Multicall3 unavailable" } }), {
          status: 200, headers: { "content-type": "application/json" }
        });
      }
      throw new Error("Unexpected Multicall3 call in healthy-position mock");
    }
    if (request.method === "eth_chainId") result = "0x38";
    else if (request.method === "eth_blockNumber") result = "0x100";
    else if (request.method === "eth_getBlockByNumber") result = { number: "0xf0" };
    else if (request.method === "eth_call" && request.params[0].data.startsWith("0x5ec88c79")) result = liquidity(shortfall);
    else if (request.method === "eth_call" && request.params[0].data.startsWith("0xabfceffc")) result = positionRefreshFails ? oneAsset : emptyAssets;
    else throw new Error("Unexpected RPC request: " + request.method);
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: request.id, result }), {
      status: 200, headers: { "content-type": "application/json" }
    });
  };
  const db = {
    prepare(sql) {
      return {
        bind(...values) {
          return {
            async all() { return { results: [{ address: account }] }; },
            async run() { writes.push({ sql, values }); return { meta: { changes: 1 } }; }
          };
        }
      };
    }
  };
  return {
    env: { DB: db, BSC_RPC_URL: "https://health-scan-budget-test.example" },
    calls, writes,
    restore() { globalThis.fetch = originalFetch; }
  };
}

test("health scans use a separate latest-state RPC pool, not the archive endpoint", () => {
  const env = {
    SOLIDRPC_BSC_RPC_URL: "https://archive.example",
    BSC_RPC_URL: "https://quicknode.example",
    BSC_RPC_URLS: "https://old-fallback.example",
    HEALTH_SCAN_RPC_URL: "https://bsc-dataseed.binance.org",
    HEALTH_SCAN_RPC_URLS: "https://bsc-dataseed1.binance.org,https://bsc-dataseed2.binance.org,https://bsc-rpc.publicnode.com,https://bsc.api.pocket.network"
  };
  const healthEnv = createHealthScanEnv(env);
  assert.equal(healthEnv.SOLIDRPC_BSC_RPC_URL, "");
  assert.equal(healthEnv.BSC_RPC_URL, "https://bsc-dataseed.binance.org");
  assert.equal(healthEnv.BSC_RPC_URLS, "https://bsc-dataseed1.binance.org,https://bsc-dataseed2.binance.org,https://bsc-rpc.publicnode.com,https://bsc.api.pocket.network");
  assert.equal(env.SOLIDRPC_BSC_RPC_URL, "https://archive.example");
});

test("archive indexing failures are captured so the scheduled health scan can continue", async () => {
  const result = await runIndexingSafely(async () => { throw new Error("RPC HTTP 429"); });
  assert.equal(result.status, "deferred");
  assert.equal(result.result, null);
  assert.match(result.error, /429/);
});

test("Shortfall priority query rechecks large stale accounts without starving the round-robin scan", () => {
  const sql = buildShortfallPriorityQuery();
  assert.match(sql, /health_status='shortfall'/);
  assert.match(sql, /julianday\(scanned_at\) <= julianday\('now', '-10 minutes'\)/);
  assert.match(sql, /ORDER BY length\(shortfall_raw\) DESC, shortfall_raw DESC, scanned_at ASC, address ASC/);
  assert.match(sql, /LIMIT \?/);
});

test("position refresh errors are isolated from the successful health read", async () => {
  const result = await readPositionsSafely(async () => { throw new Error("Multicall3 unavailable"); });
  assert.equal(result.snapshot, null);
  assert.match(result.error, /Multicall3 unavailable/);
});

test("healthy accounts skip expensive accrued market-position RPC reads", async () => {
  const mock = mockEnv({ shortfall: 0 });
  try {
    const result = await scanCandidateHealth(mock.env, 1, 0);
    assert.equal(result.scanned, 1);
    assert.equal(result.rpcErrors, 0);
    assert.equal(result.positionDetailsScanned, 0);
    assert.equal(mock.calls.filter(call => call === "0x5ec88c79").length, 1);
    assert.equal(mock.calls.filter(call => call === "0xabfceffc").length, 0);
    assert.equal(mock.writes.filter(write => write.sql.includes("indexed_account_positions")).length, 0);
    assert.equal(mock.writes.filter(write => write.sql.includes("indexed_account_health")).length, 1);
  } finally {
    mock.restore();
  }
});

test("shortfall accounts still receive accrued position details", async () => {
  const mock = mockEnv({ shortfall: 1 });
  try {
    const result = await scanCandidateHealth(mock.env, 1, 0);
    assert.equal(result.scanned, 1);
    assert.equal(result.shortfallAccounts, 1);
    assert.equal(result.positionDetailsScanned, 1);
    assert.equal(mock.calls.filter(call => call === "0x5ec88c79").length, 1);
    assert.equal(mock.calls.filter(call => call === "0xabfceffc").length, 1);
    assert.equal(mock.writes.filter(write => write.sql.includes("indexed_account_positions")).length, 1);
    assert.equal(mock.writes.filter(write => write.sql.includes("indexed_account_health")).length, 1);
  } finally {
    mock.restore();
  }
});


test("Shortfall health status persists when Multicall3 position refresh fails", async () => {
  const mock = mockEnv({ shortfall: 1, positionRefreshFails: true });
  try {
    const result = await scanCandidateHealth(mock.env, 1, 0);
    assert.equal(result.scanned, 1);
    assert.equal(result.rpcErrors, 0);
    assert.equal(result.shortfallAccounts, 1);
    assert.equal(result.positionDetailsScanned, 0);
    assert.equal(result.positionRefreshErrors, 1);
    assert.equal(result.positionRefreshErrorSamples[0].address, account);
    assert.equal(mock.writes.filter(write => write.sql.includes("indexed_account_positions")).length, 0);
    assert.equal(mock.writes.filter(write => write.sql.includes("indexed_account_health")).length, 1);
  } finally {
    mock.restore();
  }
});

