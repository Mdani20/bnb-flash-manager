import test from "node:test";
import assert from "node:assert/strict";
import { runArchiveRpcRangeDiagnostic } from "./archive-rpc-diagnostic.js";

function response(payload, status = 200) {
  return new Response(JSON.stringify(payload), { status, headers: { "content-type": "application/json" } });
}

test("diagnostic tests configured endpoints without returning endpoint URLs", async () => {
  const secretUrl = "https://private.example/rpc?apikey=do-not-leak";
  const calls = [];
  const result = await runArchiveRpcRangeDiagnostic({ BSC_RPC_URLS: secretUrl }, {
    fetchImpl: async (url, init) => {
      calls.push({ url, method: JSON.parse(init.body).method });
      const request = JSON.parse(init.body);
      if (request.method === "eth_chainId") return response({ result: "0x38" });
      return response({ result: [{ blockNumber: "0x2a2a2a" }] });
    }
  });
  assert.equal(result.endpointsTested, 1);
  assert.equal(result.results[0].status, "probes_completed");
  assert.deepEqual(result.results[0].probes.map(probe => probe.spanRequested), [1, 5000, 30000]);
  assert.equal(calls.length, 4);
  assert.equal(JSON.stringify(result).includes("private.example"), false);
  assert.equal(JSON.stringify(result).includes("do-not-leak"), false);
});

test("diagnostic stops larger probes after a range rejection", async () => {
  let logCalls = 0;
  const result = await runArchiveRpcRangeDiagnostic({ BSC_RPC_URL: "https://secret.example/rpc" }, {
    fetchImpl: async (_url, init) => {
      const request = JSON.parse(init.body);
      if (request.method === "eth_chainId") return response({ result: "0x38" });
      logCalls++;
      return response({ error: { code: -32615, message: "range too wide" } });
    }
  });
  assert.equal(logCalls, 1);
  assert.equal(result.results[0].status, "probe_failed");
  assert.equal(result.results[0].probes.length, 1);
});

test("diagnostic reports wrong chain without issuing log queries", async () => {
  let logCalls = 0;
  const result = await runArchiveRpcRangeDiagnostic({ BSC_RPC_URL: "https://secret.example/rpc" }, {
    fetchImpl: async (_url, init) => {
      const request = JSON.parse(init.body);
      if (request.method === "eth_getLogs") logCalls++;
      return response({ result: "0x1" });
    }
  });
  assert.equal(result.results[0].status, "wrong_chain");
  assert.equal(logCalls, 0);
});

test("diagnostic uses a bounded multi-market address filter from Preview D1", async () => {
  const addresses = Array.from({ length: 10 }, (_, index) =>
    "0x" + String(index + 1).padStart(40, "0")
  );
  const logAddressLengths = [];
  const db = {
    prepare(sql) {
      assert.match(sql, /SELECT address FROM indexed_markets/);
      return {
        async all() {
          return { results: addresses.map(address => ({ address })) };
        }
      };
    }
  };
  const result = await runArchiveRpcRangeDiagnostic(
    { DB: db, SOLIDRPC_BSC_RPC_URL: "https://solid-secret.example/rpc" },
    {
      fetchImpl: async (_url, init) => {
        const request = JSON.parse(init.body);
        if (request.method === "eth_chainId") return response({ result: "0x38" });
        logAddressLengths.push(Array.isArray(request.params[0].address) ? request.params[0].address.length : 1);
        return response({ result: [] });
      }
    }
  );
  assert.equal(result.marketCount, 10);
  assert.deepEqual(logAddressLengths, [10, 10, 10]);
});

test("diagnostic rejects when no configured endpoint exists", async () => {
  await assert.rejects(
    runArchiveRpcRangeDiagnostic({}),
    /No BSC_RPC_URLS or BSC_RPC_URL endpoint is configured/
  );
});


test("diagnostic includes the optional SolidRPC endpoint before the single fallback", async () => {
  const calls = [];
  const result = await runArchiveRpcRangeDiagnostic({
    SOLIDRPC_BSC_RPC_URL: "https://solid-secret.example/rpc",
    BSC_RPC_URL: "https://quicknode-secret.example/rpc"
  }, {
    fetchImpl: async (url, init) => {
      const method = JSON.parse(init.body).method;
      calls.push({ url, method });
      return method === "eth_chainId"
        ? response({ result: "0x38" })
        : response({ result: [] });
    }
  });
  assert.equal(result.results.length, 2);
  assert.equal(result.results[0].source, "SOLIDRPC_BSC_RPC_URL");
  assert.equal(result.results[1].source, "BSC_RPC_URL");
  assert.equal(calls[0].url, "https://solid-secret.example/rpc");
  assert.equal(JSON.stringify(result).includes("solid-secret.example"), false);
  assert.equal(JSON.stringify(result).includes("quicknode-secret.example"), false);
});
