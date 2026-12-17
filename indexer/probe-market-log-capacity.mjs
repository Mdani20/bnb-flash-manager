import { readFile, appendFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { EVENT_TOPICS } from "./vtoken-events.js";

const RANGES = [100000, 50000, 25000, 10000, 5000, 1000];
const DEFAULT_MANIFEST = "artifacts/venus-market-deployment-manifest.json";
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function probeMarketLogCapacity({
  rpcUrls, manifest, probeRanges = RANGES, fetchImpl = fetch
}) {
  const endpoints = [...new Set(String(rpcUrls || "").split(",").map(x => x.trim()).filter(Boolean))];
  if (!endpoints.length) throw new Error("At least one preflight-verified RPC endpoint is required");
  if (manifest?.chainId !== 56 || !Number.isSafeInteger(manifest.pinnedBlock) ||
      !Array.isArray(manifest.markets) || !manifest.markets.length) {
    throw new Error("A verified BNB market manifest with pinnedBlock is required");
  }
  // Probe the oldest verified market so the requested ranges measure the
  // broadest available historical window rather than depending on API order.
  const market = manifest.markets
    .filter(x =>
      /^0x[a-fA-F0-9]{40}$/.test(String(x?.address || "")) &&
      Number.isSafeInteger(x.deploymentBlock) && x.deploymentBlock > 0 &&
      x.deploymentBlock <= manifest.pinnedBlock
    )
    .sort((a, b) => a.deploymentBlock - b.deploymentBlock ||
      String(a.address).localeCompare(String(b.address)))[0];
  if (!market) throw new Error("Manifest contains no market with a valid deployment boundary");
  if (!Array.isArray(probeRanges) || !probeRanges.length ||
      probeRanges.some(n => !Number.isSafeInteger(n) || n < 1) ||
      [...probeRanges].sort((a,b)=>b-a).some((n,i,a)=>i && n >= a[i-1])) {
    throw new Error("probeRanges must be positive, unique and strictly descending");
  }

  const results = [];
  for (const endpoint of endpoints) {
    let host = "invalid-endpoint";
    try { host = new URL(endpoint).host; } catch {}
    const record = { host, maxRangeBlocks: 0, testedRanges: [], failures: [] };
    for (const range of probeRanges) {
      const toBlock = manifest.pinnedBlock;
      const fromBlock = Math.max(market.deploymentBlock, toBlock - range + 1);
      const actualRange = toBlock - fromBlock + 1;
      if (actualRange < 1) continue;
      try {
        const response = await fetchImpl(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0", id: 1, method: "eth_getLogs",
            params: [{
              address: market.address,
              fromBlock: "0x" + fromBlock.toString(16),
              toBlock: "0x" + toBlock.toString(16),
              topics: [[EVENT_TOPICS.Borrow, EVENT_TOPICS.RepayBorrow]]
            }]
          }),
          signal: AbortSignal.timeout(20000)
        });
        if (!response.ok) throw new Error("HTTP " + response.status);
        const payload = await response.json();
        if (payload.error) throw new Error(String(payload.error.message || "JSON-RPC error").slice(0,180));
        if (!Array.isArray(payload.result)) throw new Error("eth_getLogs returned a non-array result");
        record.maxRangeBlocks = Math.max(record.maxRangeBlocks, actualRange);
        record.testedRanges.push({ requested: range, actual: actualRange, status: "success", logs: payload.result.length });
        break;
      } catch (error) {
        record.testedRanges.push({ requested: range, actual: actualRange, status: "failed" });
        record.failures.push(String(error?.message || error).slice(0,180));
        await sleep(100);
      }
    }
    results.push(record);
  }
  const verified = results.filter(x => x.maxRangeBlocks > 0).sort((a,b)=>b.maxRangeBlocks-a.maxRangeBlocks);
  if (!verified.length) {
    throw new Error("No RPC passed a historical market-level Borrow/RepayBorrow eth_getLogs range probe");
  }
  return {
    status: "market_log_capacity_verified",
    chainId: 56,
    pinnedBlock: manifest.pinnedBlock,
    market: market.address,
    symbol: market.symbol || "unknown",
    deploymentBlock: market.deploymentBlock,
    topicSet: "Borrow,RepayBorrow",
    verifiedRpcUrls: verified.map(x => endpoints[results.indexOf(x)]),
    endpoints: results
  };
}

async function main() {
  const rpcUrls = process.env.BSC_VERIFIED_RPC_URLS || "";
  const manifestPath = process.env.VENUS_MARKET_MANIFEST || DEFAULT_MANIFEST;
  const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
  const result = await probeMarketLogCapacity({ rpcUrls, manifest });
  if (process.env.GITHUB_ENV) {
    await appendFile(process.env.GITHUB_ENV,
      "BSC_MARKET_VERIFIED_RPC_URLS=" + result.verifiedRpcUrls.join(",") + "\n");
  }
  const { verifiedRpcUrls, ...safeResult } = result;
  process.stdout.write(JSON.stringify(safeResult, null, 2) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    process.stderr.write(String(error?.message || error) + "\n");
    process.exitCode = 1;
  });
}
