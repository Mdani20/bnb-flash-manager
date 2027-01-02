import test from "node:test";
import assert from "node:assert/strict";
import { normalizeRpcEndpoints, selectBestProvider, runRangeDiagnostic } from "./rpc-range-diagnostic.mjs";

test("normalizes archive and fallback RPC endpoint lists without duplicates", () => {
  assert.deepEqual(normalizeRpcEndpoints({
    BSC_ARCHIVE_RPC_URLS: "https://archive-a.example, https://archive-b.example",
    BSC_ARCHIVE_RPC_URL: "https://archive-a.example",
    PUBLICNODE_BSC_RPC_URL: "https://public.example",
    BSC_RPC_URLS: "https://public.example,https://other.example"
  }), [
    "https://archive-a.example",
    "https://archive-b.example",
    "https://public.example",
    "https://other.example",
    "https://rpc-bnb.blockmachine.io"
  ]);
});

test("selects the provider with the largest verified range before comparing latency", () => {
  const selected = selectBestProvider([
    { providerIndex: 0, maxSuccessfulSpan: 5, averageSuccessfulElapsedMs: 20 },
    { providerIndex: 1, maxSuccessfulSpan: 500, averageSuccessfulElapsedMs: 200 },
    { providerIndex: 2, maxSuccessfulSpan: 100, averageSuccessfulElapsedMs: 1 }
  ]);
  assert.equal(selected.providerIndex, 1);
});

test("breaks equal-range ties by latency and then stable provider order", () => {
  const selected = selectBestProvider([
    { providerIndex: 0, maxSuccessfulSpan: 100, averageSuccessfulElapsedMs: 30 },
    { providerIndex: 1, maxSuccessfulSpan: 100, averageSuccessfulElapsedMs: 10 },
    { providerIndex: 2, maxSuccessfulSpan: 100, averageSuccessfulElapsedMs: 10 }
  ]);
  assert.equal(selected.providerIndex, 1);
});

test("does not select providers without a successful historical log range", () => {
  assert.equal(selectBestProvider([
    { providerIndex: 0, maxSuccessfulSpan: 0, averageSuccessfulElapsedMs: 1 },
    { providerIndex: 1, maxSuccessfulSpan: 0, averageSuccessfulElapsedMs: 2 }
  ]), null);
});

test("range diagnostic probes providers, selects the widest accepted range and counts every probe", async () => {
  const report = await runRangeDiagnostic({
    endpoints: ["narrow", "wide"],
    manifest: {
      status: "verified", chainId: 56, pinnedBlock: 1000,
      markets: [{ address: "0x1111111111111111111111111111111111111111", symbol: "vTEST", deploymentBlock: 100 }]
    },
    spans: [1, 5, 10, 100],
    githubEnvPath: null,
    outputPath: null,
    rpcImpl: async (endpoint, method, params) => {
      if (method === "eth_chainId") return "0x38";
      const span = Number(BigInt(params[0].toBlock)) - Number(BigInt(params[0].fromBlock)) + 1;
      if (endpoint === "narrow" && span > 5) throw new Error("RPC HTTP 413");
      if (endpoint === "wide" && span > 100) throw new Error("RPC HTTP 413");
      return [];
    }
  });
  assert.equal(report.selectedProviderIndex, 1);
  assert.equal(report.selectedChunkBlocks, 100);
  assert.equal(report.probeRequests, 9);
  assert.equal(report.completeHistoricalCoverage, false);
});
