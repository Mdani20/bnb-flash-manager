import { readFile, writeFile, mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { EVENT_TOPICS } from "./vtoken-events.js";
import { parseDiagnosticSpans, selectDiagnosticSafeBlock } from "./rpc-range-spans.mjs";
import { terminalProviderStopReason } from "./rpc-provider-errors.mjs";

const endpoint = process.env.BSC_RPC_URL;
const manifestPath = process.argv[2] || "artifacts/venus-market-deployment-manifest.json";
if (!endpoint) throw new Error("BSC_RPC_URL is required");
const spans = parseDiagnosticSpans(process.env.RPC_DIAGNOSTIC_SPANS);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const hex = n => "0x" + n.toString(16);

async function rpc(method, params) {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(20000)
  });
  const text = await response.text();
  let payload = null;
  try { payload = JSON.parse(text); } catch {}
  if (!response.ok) throw new Error(method + " HTTP " + response.status + ": " + text.replace(/\s+/g, " ").slice(0, 180));
  if (payload?.error) throw new Error(method + " RPC " + payload.error.code + ": " + String(payload.error.message || "").slice(0, 180));
  return payload?.result;
}

async function probe(market, safeBlock, span) {
  const fromBlock = Math.max(market.deploymentBlock, safeBlock - span + 1);
  const toBlock = safeBlock;
  const started = Date.now();
  try {
    const logs = await rpc("eth_getLogs", [{
      address: market.address,
      fromBlock: hex(fromBlock),
      toBlock: hex(toBlock),
      topics: [Object.values(EVENT_TOPICS)]
    }]);
    if (!Array.isArray(logs)) throw new Error("eth_getLogs returned a non-array result");
    return { spanRequested: span, fromBlock, toBlock, status: "success", logCount: logs.length, elapsedMs: Date.now() - started };
  } catch (error) {
    const message = String(error?.message || error);
    const http = message.match(/HTTP (\d{3})/);
    return {
      spanRequested: span, fromBlock, toBlock,
      status: "error", httpStatus: http ? Number(http[1]) : null,
      detail: message.slice(0, 240), elapsedMs: Date.now() - started
    };
  }
}

const manifest = JSON.parse(await readFile(resolve(manifestPath), "utf8"));
if (manifest.status !== "verified" || manifest.chainId !== 56 || !Array.isArray(manifest.markets) || !manifest.markets.length) {
  throw new Error("A verified BNB market deployment manifest is required");
}
const market = manifest.markets[0];
if (!/^0x[a-fA-F0-9]{40}$/.test(market.address) || !Number.isSafeInteger(market.deploymentBlock)) {
  throw new Error("First manifest market is invalid");
}
if (BigInt(await rpc("eth_chainId", [])) !== 56n) throw new Error("RPC endpoint is not BNB Chain");
const latestRaw = await rpc("eth_blockNumber", []);
const latest = Number(BigInt(latestRaw));
let finalizedBlock = NaN;
let finalizedError = null;
try {
  const finalized = await rpc("eth_getBlockByNumber", ["finalized", false]);
  if (finalized?.number != null) finalizedBlock = Number(BigInt(finalized.number));
  else finalizedError = "finalized block response had no number";
} catch (error) {
  finalizedError = String(error?.message || error).slice(0, 180);
}
const manifestPinnedBlock = Number.isSafeInteger(manifest.pinnedBlock) ? manifest.pinnedBlock : null;
const providerHeadLagBlocks = manifestPinnedBlock != null && latest < manifestPinnedBlock ? manifestPinnedBlock - latest : 0;
const safeBlock = selectDiagnosticSafeBlock({
  latestBlock: latest,
  finalizedBlock,
  deploymentBlock: market.deploymentBlock
});
console.log(JSON.stringify({
  blockSelection: "validated-finalized-or-latest-minus-30",
  latestBlock: latest,
  finalizedBlock: Number.isSafeInteger(finalizedBlock) ? finalizedBlock : null,
  finalizedError,
  safeBlock,
  marketDeploymentBlock: market.deploymentBlock,
  manifestPinnedBlock,
  providerHeadLagBlocks
}));

const results = [];
let stopReason = null;
for (const span of spans) {
  const result = await probe(market, safeBlock, span);
  results.push(result);
  const terminalReason = terminalProviderStopReason(result.httpStatus, result.detail);
  if (terminalReason) { stopReason = terminalReason; break; }
  await sleep(1000);
}
const report = {
  mode: "bounded-read-only-eth_getLogs-diagnostic",
  chainId: 56, market: { address: market.address, symbol: market.symbol, deploymentBlock: market.deploymentBlock },
  latestBlock: latest, safeBlock, manifestPinnedBlock, providerHeadLagBlocks, probes: results, stopReason,
  completeHistoricalCoverage: false,
  note: "At most five sequential eth_getLogs probes against one verified market. Stops on provider authorization, payload, or throttling errors. No recursive splitting, retries, checkpoint writes, D1 writes, Worker deployment, or transactions."
};
await mkdir("artifacts", { recursive: true });
await writeFile("artifacts/venus-rpc-range-diagnostic.json", JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify(report, null, 2));
