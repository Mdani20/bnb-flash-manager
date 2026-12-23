import { writeFileSync } from "node:fs";
import { EVENT_TOPICS } from "./indexer/vtoken-events.js";

const TARGET_BLOCK = 2_763_647;
const MARKET = "0xeca88125a5adbe82614ffc12d0db554e2e2867c8";
const TOPICS = [Object.values(EVENT_TOPICS).filter(topic => topic !== "0")];
const ENDPOINTS = [
  { name: "binance-dataseed", url: "https://bsc-dataseed.binance.org" },
  { name: "binance-dataseed-1", url: "https://bsc-dataseed1.binance.org" },
  { name: "publicnode", url: "https://bsc-rpc.publicnode.com" },
  { name: "pocket", url: "https://bsc.api.pocket.network" },
  { name: "1rpc", url: "https://1rpc.io/bnb" }
];
const SPANS = [1, 5, 25, 100, 500, 1000, 5000];

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function safeMessage(value) {
  return String(value || "unknown error")
    .replace(/https?:\\/\\/[^\\s]+/gi, "[endpoint-redacted]")
    .replace(/0x[0-9a-f]{40}/gi, "[address-redacted]")
    .slice(0, 220);
}
async function rpc(url, method, params) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(15000)
  });
  const body = await response.text();
  let payload;
  try { payload = JSON.parse(body); }
  catch { throw new Error(method + " non-JSON HTTP " + response.status); }
  if (!response.ok) throw new Error(method + " HTTP " + response.status);
  if (payload?.error) throw new Error(method + " RPC " + payload.error.code + ": " + payload.error.message);
  if (payload?.result === undefined) throw new Error(method + " missing result");
  return payload.result;
}

async function main() {
  const results = [];
  for (const endpoint of ENDPOINTS) {
    const item = { endpoint: endpoint.name, chainId: null, headBlock: null, probes: [] };
    try {
      item.chainId = Number(BigInt(await rpc(endpoint.url, "eth_chainId", [])));
      if (item.chainId !== 56) {
        item.status = "wrong_chain";
        results.push(item);
        continue;
      }
      item.headBlock = Number(BigInt(await rpc(endpoint.url, "eth_blockNumber", [])));
      for (const span of SPANS) {
        const fromBlock = TARGET_BLOCK - span + 1;
        const started = Date.now();
        try {
          const logs = await rpc(endpoint.url, "eth_getLogs", [{
            address: MARKET,
            fromBlock: "0x" + fromBlock.toString(16),
            toBlock: "0x" + TARGET_BLOCK.toString(16),
            topics: TOPICS
          }]);
          if (!Array.isArray(logs)) throw new Error("non-array logs response");
          item.probes.push({ span, status: "success", logCount: logs.length, elapsedMs: Date.now() - started });
        } catch (error) {
          item.probes.push({ span, status: "error", message: safeMessage(error), elapsedMs: Date.now() - started });
          break;
        }
        await sleep(200);
      }
      item.status = item.probes.length === SPANS.length && item.probes.every(x => x.status === "success")
        ? "all_ranges_passed" : "range_limited";
    } catch (error) {
      item.status = "endpoint_failed";
      item.message = safeMessage(error);
    }
    results.push(item);
  }
  const summary = {
    mode: "read-only-free-public-bnb-rpc-range-matrix",
    chainId: 56,
    targetBlock: TARGET_BLOCK,
    marketCount: 1,
    spans: SPANS,
    endpointsTested: results.length,
    results,
    execution: "disabled",
    persistence: "none",
    note: "A successful historical eth_getLogs response is only a provider capability probe; it does not prove complete archive coverage or guarantee production indexing throughput."
  };
  writeFileSync("free-public-rpc-range-matrix.json", JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
  if (!results.some(x => x.probes?.some(p => p.status === "success"))) process.exitCode = 1;
}
main().catch(error => {
  console.error("Public RPC matrix failed:", safeMessage(error));
  process.exitCode = 1;
});
