import test from "node:test";
import assert from "node:assert/strict";
import { rpc } from "./worker.js";

const env = {
  BSC_RPC_URLS: "https://rpc-a.example,https://rpc-b.example"
};

test("does not rotate RPC endpoints for deterministic JSON-RPC errors", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    return new Response(JSON.stringify({
      jsonrpc: "2.0", id: 1,
      error: { code: -32602, message: "invalid params" }
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    await assert.rejects(() => rpc(env, "eth_call", []), /invalid params/);
    assert.equal(calls, 1, "deterministic errors must not be sent to another provider");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("rotates providers when one endpoint lacks the requested historical trie state", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    if (calls === 1) {
      return new Response(JSON.stringify({
        jsonrpc: "2.0", id: 1,
        error: { code: -32000, message: "missing trie node" }
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x1234" }), {
      status: 200, headers: { "content-type": "application/json" }
    });
  };
  try {
    assert.equal(await rpc(env, "eth_call", [{}, "0x1234"]), "0x1234");
    assert.equal(calls, 2, "the same pinned-block request should try the next provider");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("rotates to the next provider for transient rate-limit errors", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = async () => {
    calls++;
    if (calls === 1) {
      return new Response(JSON.stringify({
        jsonrpc: "2.0", id: 1,
        error: { code: -32005, message: "rate limit exceeded" }
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x38" }), {
      status: 200, headers: { "content-type": "application/json" }
    });
  };
  try {
    assert.equal(await rpc(env, "eth_chainId", []), "0x38");
    assert.equal(calls, 2, "transient provider errors should still fail over");
  } finally {
    globalThis.fetch = originalFetch;
  }
});


test("uses the explicitly configured Triport endpoint only after existing RPC fallbacks", async () => {
  const originalFetch = globalThis.fetch;
  const seen = [];
  const fallbackEnv = {
    SOLIDRPC_BSC_RPC_URL: "https://solid.example",
    BSC_RPC_URL: "https://primary.example",
    BSC_RPC_URLS: "https://public-a.example,https://public-b.example",
    TRIPORT_BSC_RPC_URL: "https://triport.io/public/bsc"
  };
  globalThis.fetch = async (url) => {
    seen.push(String(url));
    if (String(url) !== "https://triport.io/public/bsc") {
      return new Response(JSON.stringify({
        jsonrpc: "2.0", id: 1,
        error: { code: -32005, message: "rate limit exceeded" }
      }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x38" }), {
      status: 200, headers: { "content-type": "application/json" }
    });
  };
  try {
    assert.equal(await rpc(fallbackEnv, "eth_chainId", []), "0x38");
    assert.deepEqual(seen, [
      "https://solid.example",
      "https://primary.example",
      "https://public-a.example",
      "https://public-b.example",
      "https://triport.io/public/bsc"
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("does not use Triport unless the Preview configuration explicitly enables it", async () => {
  const originalFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url) => {
    seen.push(String(url));
    return new Response(JSON.stringify({
      jsonrpc: "2.0", id: 1,
      error: { code: -32000, message: "missing trie node" }
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  try {
    await assert.rejects(() => rpc({ BSC_RPC_URL: "https://primary.example" }, "eth_call", []), /missing trie node/);
    assert.deepEqual(seen, ["https://primary.example"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});
