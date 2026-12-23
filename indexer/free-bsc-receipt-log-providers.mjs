import { writeFileSync } from "node:fs";
import { getCoreMarketAddressesFromComptroller } from "./venus-market-discovery.js";
import { VENUS_LIQUIDATOR_ADDRESSES, venusLiquidatorSelector } from "./venus-liquidator-verifier.js";
import { EVENT_TOPICS } from "./vtoken-events.js";

const ENDPOINTS = [
  { name: "triport-keyless-public", url: "https://triport.io/public/bsc" },
  { name: "blockreq-public", url: "https://bsc-rpc.blockreq.com/v1/rpc/public" }
];
const PROBE_RANGES = [
  { fromBlock: 2_763_148, toBlock: 2_763_647 },
  { fromBlock: 2_943_825, toBlock: 2_944_324 }
];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function safeMessage(value) {
  return String(value || "unknown error")
    .replace(/https?:\/\/[^\s]+/gi, "[endpoint-redacted]")
    .replace(/0x[0-9a-f]{40}/gi, "[address-redacted]")
    .replace(/0x[0-9a-f]{64}/gi, "[hash-redacted]")
    .slice(0, 220);
}
async function rpc(url, method, params) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(25000)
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
const hex = n => "0x" + n.toString(16);
async function testEndpoint(endpoint) {
  const result = { name: endpoint.name, chainId: null, headBlock: null, marketCount: null, probes: [], receiptChecks: [], status: "failed" };
  try {
    result.chainId = Number(BigInt(await rpc(endpoint.url, "eth_chainId", [])));
    if (result.chainId !== 56) throw new Error("wrong chain id");
    result.headBlock = Number(BigInt(await rpc(endpoint.url, "eth_blockNumber", [])));
    const blockTag = hex(result.headBlock);
    const markets = await getCoreMarketAddressesFromComptroller({
      rpc: (method, params) => rpc(endpoint.url, method, params),
      comptroller: VENUS_LIQUIDATOR_ADDRESSES.comptroller,
      blockTag
    });
    result.marketCount = markets.length;
    if (markets.length < 50) throw new Error("unexpectedly incomplete Core market list");
    for (const range of PROBE_RANGES) {
      const row = { fromBlock: range.fromBlock, toBlock: range.toBlock, logs: null, status: "failed", error: null };
      try {
        const logs = await rpc(endpoint.url, "eth_getLogs", [{
          address: markets,
          fromBlock: hex(range.fromBlock),
          toBlock: hex(range.toBlock),
          topics: [Object.values(EVENT_TOPICS)]
        }]);
        if (!Array.isArray(logs)) throw new Error("non-array logs response");
        row.logs = logs.length;
        row.status = "success";
        if (logs.length) {
          const log = logs[0];
          const receipt = await rpc(endpoint.url, "eth_getTransactionReceipt", [log.transactionHash]);
          const match = Array.isArray(receipt?.logs) && receipt.logs.some(item =>
            String(item.transactionHash || "").toLowerCase() === String(log.transactionHash).toLowerCase() &&
            String(item.logIndex || "").toLowerCase() === String(log.logIndex).toLowerCase() &&
            String(item.address || "").toLowerCase() === String(log.address).toLowerCase() &&
            String(item.data || "").toLowerCase() === String(log.data || "").toLowerCase() &&
            JSON.stringify(item.topics || []).toLowerCase() === JSON.stringify(log.topics || []).toLowerCase()
          );
          result.receiptChecks.push({
            status: match ? "matched" : "mismatch",
            receiptHasLogs: Array.isArray(receipt?.logs),
            receiptStatus: receipt?.status ?? null,
            logCount: Array.isArray(receipt?.logs) ? receipt.logs.length : null
          });
          if (!match) throw new Error("receipt did not contain exact eth_getLogs event");
        }
      } catch (error) {
        row.error = safeMessage(error);
      }
      result.probes.push(row);
      await sleep(350);
    }
    result.status = result.probes.some(p => p.status === "success") ? "rpc_logs_responded" : "failed";
  } catch (error) {
    result.error = safeMessage(error);
  }
  return result;
}
async function main() {
  const endpoints = [];
  for (const endpoint of ENDPOINTS) {
    endpoints.push(await testEndpoint(endpoint));
    await sleep(1000);
  }
  const summary = {
    mode: "read-only-free-public-bsc-receipt-and-log-provider-check",
    endpoints,
    criteria: "A provider is accepted only if it returns chain 56, all Core markets, historical Venus event logs, and a transaction receipt containing an exact matching log. Empty logs or successful RPC handshake alone do not qualify.",
    execution: "disabled",
    persistence: "none",
    d1Access: "none",
    cursorAdvance: "none",
    workerDeployment: "none",
    note: "The historical probes are bounded and read-only. This diagnostic never signs or submits transactions and does not change application state."
  };
  writeFileSync("free-bsc-receipt-log-providers.json", JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
  if (!endpoints.some(e => e.receiptChecks.some(c => c.status === "matched"))) process.exitCode = 1;
}
main().catch(error => {
  console.error("Public BSC provider diagnostic failed:", safeMessage(error));
  process.exitCode = 1;
});
