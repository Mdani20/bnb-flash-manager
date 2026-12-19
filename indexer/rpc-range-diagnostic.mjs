import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";

const endpoint = process.env.BSC_RPC_URL;
const manifestPath = process.argv[2] || "artifacts/venus-market-deployment-manifest.json";
if (!endpoint) throw new Error("BSC_RPC_URL is required");
const spans = [1, 10, 100, 500, 2000];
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
  if (!response.ok) throw new Error(method + " HTTP " + response.status + ": " + text.replace(/\\s+/g, " ").slice(0, 180));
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
      topics: [[
        "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef",
        "0xe1fffcc4923d04b559f4d29a8bfc6cda04eb5b0d7c8e1f9e3e6f7e4f6f6f6f6f"
      ]]
    }]);
    return { spanRequested: span, fromBlock, toBlock, status: "success", logCount: Array.isArray(logs) ? logs.length : null, elapsedMs: Date.now() - started };
  } catch (error) {
    const message = String(error?.message || error);
    const http = message.match(/HTTP (\\d{3})/);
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
const latest = Number(BigInt(await rpc("eth_blockNumber", [])));
let safeBlock;
try {
  const finalized = await rpc("eth_getBlockByNumber", ["finalized", false]);
  safeBlock = finalized?.number ? Number(BigInt(finalized.number)) : NaN;
} catch { safeBlock = NaN; }
if (!Number.isSafeInteger(safeBlock)) safeBlock = Math.max(0, latest - 30);
if (safeBlock > latest || safeBlock < market.deploymentBlock) throw new Error("No valid safe block for selected market");

const results = [];
let stopReason = null;
for (const span of spans) {
  const result = await probe(market, safeBlock, span);
  results.push(result);
  if (result.httpStatus === 429) { stopReason = "provider throttled requests; larger probes skipped"; break; }
  if (result.httpStatus === 413) { stopReason = "provider rejected this range size; larger probes skipped"; break; }
  await sleep(1000);
}
const report = {
  mode: "bounded-read-only-eth_getLogs-diagnostic",
  chainId: 56, market: { address: market.address, symbol: market.symbol, deploymentBlock: market.deploymentBlock },
  latestBlock: latest, safeBlock, probes: results, stopReason,
  completeHistoricalCoverage: false,
  note: "At most five sequential eth_getLogs probes against one verified market. No recursive splitting, retries, checkpoint writes, D1 writes, Worker deployment, or transactions."
};
await mkdir("artifacts", { recursive: true });
await writeFile("artifacts/venus-rpc-range-diagnostic.json", JSON.stringify(report, null, 2) + "\\n");
console.log(JSON.stringify(report, null, 2));
