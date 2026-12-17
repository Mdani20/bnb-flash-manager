import test from "node:test";
import assert from "node:assert/strict";
import { EVENT_TOPICS } from "./vtoken-events.js";
import { probeMarketLogCapacity } from "./probe-market-log-capacity.mjs";

const manifest = {
  chainId: 56,
  pinnedBlock: 200000,
  markets: [{ address: "0x1111111111111111111111111111111111111111", symbol: "vTEST", deploymentBlock: 100000 }]
};

test("market capacity probe selects the largest successful historical range per endpoint", async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    const body = JSON.parse(options.body);
    const from = Number(BigInt(body.params[0].fromBlock));
    const to = Number(BigInt(body.params[0].toBlock));
    const range = to - from + 1;
    calls.push({ url, range, filter: body.params[0] });
    const limit = url.includes("fast") ? 50000 : 10000;
    return range <= limit
      ? { ok: true, status: 200, json: async () => ({ result: [] }) }
      : { ok: true, status: 200, json: async () => ({ error: { message: "block range too large" } }) };
  };
  const result = await probeMarketLogCapacity({
    rpcUrls: "https://fast.example/token,https://slow.example/token",
    manifest,
    probeRanges: [100000, 50000, 10000],
    fetchImpl
  });
  assert.equal(result.status, "market_log_capacity_verified");
  assert.deepEqual(result.endpoints.map(x => x.maxRangeBlocks), [50000, 10000]);
  assert.deepEqual(result.verifiedRpcUrls, [
    "https://fast.example/token", "https://slow.example/token"
  ]);
  assert.deepEqual(calls[0].filter.topics[0], [EVENT_TOPICS.Borrow, EVENT_TOPICS.RepayBorrow]);
});

test("market capacity probe fails closed when every endpoint rejects all ranges", async () => {
  const fetchImpl = async () => ({
    ok: true, status: 200, json: async () => ({ error: { message: "range too large" } })
  });
  await assert.rejects(
    probeMarketLogCapacity({ rpcUrls: "https://rpc.example/token", manifest, probeRanges: [1000], fetchImpl }),
    /No RPC passed/
  );
});

test("market capacity probe rejects incomplete or invalid manifests", async () => {
  await assert.rejects(
    probeMarketLogCapacity({ rpcUrls: "https://rpc.example/token", manifest: { chainId: 1 }, fetchImpl: async()=>{} }),
    /verified BNB market manifest/
  );
});


test("market capacity probe selects the oldest verified market regardless of manifest order", async () => {
  const later = { address: "0x2222222222222222222222222222222222222222", symbol: "vLATER", deploymentBlock: 190000 };
  const earlier = { address: "0x3333333333333333333333333333333333333333", symbol: "vEARLIER", deploymentBlock: 1000 };
  const result = await probeMarketLogCapacity({
    rpcUrls: "https://rpc.example/token",
    manifest: { ...manifest, markets: [later, earlier] },
    probeRanges: [100000],
    fetchImpl: async (_url, options) => {
      const filter = JSON.parse(options.body).params[0];
      assert.equal(Number(BigInt(filter.fromBlock)), 100001);
      assert.equal(Number(BigInt(filter.toBlock)), 200000);
      assert.equal(filter.address, earlier.address);
      return { ok: true, status: 200, json: async () => ({ result: [] }) };
    }
  });
  assert.equal(result.market, earlier.address);
  assert.equal(result.deploymentBlock, 1000);
  assert.equal(result.endpoints[0].maxRangeBlocks, 100000);
});
