import test from "node:test";
import assert from "node:assert/strict";
import { probeArchiveRpc } from "./archive-rpc-preflight.mjs";

function mockFetch(results) {
  const calls = [];
  const fetchImpl = async (_url, options) => {
    const body = JSON.parse(options.body);
    calls.push(body);
    const result = results.shift();
    return { ok: true, status: 200, json: async () => result };
  };
  return { fetchImpl, calls };
}

test("archive preflight verifies BNB chain and historical Unitroller code", async () => {
  const { fetchImpl, calls } = mockFetch([
    { jsonrpc: "2.0", id: 1, result: "0x38" },
    { jsonrpc: "2.0", id: 2, result: "0x60016000" },
    { jsonrpc: "2.0", id: 3, result: [] }
  ]);
  const result = await probeArchiveRpc({
    rpcUrl: "https://example.invalid/secret-token/",
    blockNumber: 139323868,
    fetchImpl
  });
  assert.equal(result.status, "archive_state_verified");
  assert.equal(result.host, "example.invalid");
  assert.equal(result.codeBytes, 4);
  assert.deepEqual(calls.map(call => call.method), ["eth_chainId", "eth_getCode", "eth_getLogs"]);
  assert.equal(calls[1].params[1], "0x84de9dc");
});

test("archive preflight rejects a non-BNB endpoint", async () => {
  const { fetchImpl } = mockFetch([{ jsonrpc: "2.0", id: 1, result: "0x1" }]);
  await assert.rejects(
    probeArchiveRpc({ rpcUrl: "https://example.invalid/token", fetchImpl }),
    /expected chainId 56/
  );
});

test("archive preflight rejects missing historical state", async () => {
  const { fetchImpl } = mockFetch([
    { jsonrpc: "2.0", id: 1, result: "0x38" },
    { jsonrpc: "2.0", id: 2, result: "0x" }
  ]);
  await assert.rejects(
    probeArchiveRpc({ rpcUrl: "https://example.invalid/token", fetchImpl }),
    /historical state is not verified/
  );
});

test("archive preflight does not print or include endpoint credentials in errors", async () => {
  const secretUrl = "https://example.invalid/super-secret-token/";
  const { fetchImpl } = mockFetch([
    { jsonrpc: "2.0", id: 1, result: "0x38" },
    { jsonrpc: "2.0", id: 2, error: { code: -32000, message: "missing trie node" } }
  ]);
  await assert.rejects(
    probeArchiveRpc({ rpcUrl: secretUrl, fetchImpl }),
    error => {
      assert.match(error.message, /missing trie node/);
      assert.doesNotMatch(error.message, /super-secret-token/);
      return true;
    }
  );
});


test("archive preflight skips a throttled endpoint and verifies a fallback archive provider", async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    const body = JSON.parse(options.body);
    calls.push({ url, method: body.method });
    if (url.includes("quicknode")) return { ok: false, status: 429, json: async () => ({}) };
    return {
      ok: true,
      status: 200,
      json: async () => body.method === "eth_chainId"
        ? { jsonrpc: "2.0", id: body.id, result: "0x38" }
            : body.method === "eth_getCode"
          ? { jsonrpc: "2.0", id: body.id, result: "0x60016000" }
          : { jsonrpc: "2.0", id: body.id, result: [] }
    };
  };
  const result = await probeArchiveRpc({
    rpcUrl: "https://quicknode.example/secret-token,https://archive.example/public",
    blockNumber: 139323868,
    fetchImpl
  });
  assert.equal(result.status, "archive_state_verified");
  assert.deepEqual(result.hosts, ["archive.example"]);
  assert.deepEqual(result.verifiedRpcUrls, ["https://archive.example/public"]);
  assert.deepEqual(calls.map(call => call.url), [
    "https://quicknode.example/secret-token",
    "https://archive.example/public",
    "https://archive.example/public",
    "https://archive.example/public"
  ]);
});
