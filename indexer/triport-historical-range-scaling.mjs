import { writeFileSync } from "node:fs";
import { getCoreMarketAddressesFromComptroller } from "./venus-market-discovery.js";
import { VENUS_LIQUIDATOR_ADDRESSES } from "./venus-liquidator-verifier.js";
import { EVENT_TOPICS } from "./vtoken-events.js";

const ENDPOINT = "https://triport.io/public/bsc";
const TARGET_BLOCK = 2_944_324;
const SPANS = [500, 1000, 2000, 5000, 10000, 30000];
const REPEAT_500 = 5;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function safeMessage(value) {
  return String(value || "unknown error")
    .replace(/https?:\/\/[^\s]+/gi, "[endpoint-redacted]")
    .replace(/0x[0-9a-f]{40}/gi, "[address-redacted]")
    .replace(/0x[0-9a-f]{64}/gi, "[hash-redacted]")
    .slice(0, 220);
}
async function rpc(method, params) {
  const response = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(30000)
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
async function queryLogs(addresses, span) {
  const fromBlock = TARGET_BLOCK - span + 1;
  const started = Date.now();
  try {
    const logs = await rpc("eth_getLogs", [{
      address: addresses, fromBlock: hex(fromBlock), toBlock: hex(TARGET_BLOCK),
      topics: [Object.values(EVENT_TOPICS)]
    }]);
    if (!Array.isArray(logs)) throw new Error("non-array logs response");
    return { status: "success", span, logCount: logs.length, elapsedMs: Date.now() - started, firstLog: logs[0] || null };
  } catch (error) {
    return { status: "error", span, error: safeMessage(error), elapsedMs: Date.now() - started };
  }
}
async function main() {
  const chainId = Number(BigInt(await rpc("eth_chainId", [])));
  if (chainId !== 56) throw new Error("wrong chain ID");
  const headBlock = Number(BigInt(await rpc("eth_blockNumber", [])));
  const markets = await getCoreMarketAddressesFromComptroller({
    rpc, comptroller: VENUS_LIQUIDATOR_ADDRESSES.comptroller, blockTag: hex(headBlock)
  });
  if (markets.length !== 55) throw new Error("Expected 55 Core markets");
  const repeated500 = [];
  for (let i = 1; i <= REPEAT_500; i++) {
    const row = await queryLogs(markets, 500);
    repeated500.push({ pass: i, ...row, firstLog: undefined });
    await sleep(1000);
  }
  const scaling = [];
  for (const span of SPANS) {
    const row = await queryLogs(markets, span);
    scaling.push({ ...row, firstLog: undefined });
    await sleep(1000);
  }
  const sample = scaling.find(x => x.status === "success" && x.firstLog) ||
    repeated500.find(x => x.status === "success" && x.firstLog);
  let receiptCheck = null;
  if (sample?.firstLog) {
    const log = sample.firstLog;
    try {
      const receipt = await rpc("eth_getTransactionReceipt", [log.transactionHash]);
      const matched = Array.isArray(receipt?.logs) && receipt.logs.some(item =>
        String(item.transactionHash || "").toLowerCase() === String(log.transactionHash).toLowerCase() &&
        String(item.logIndex || "").toLowerCase() === String(log.logIndex).toLowerCase() &&
        String(item.address || "").toLowerCase() === String(log.address).toLowerCase() &&
        String(item.data || "").toLowerCase() === String(log.data || "").toLowerCase() &&
        JSON.stringify(item.topics || []).toLowerCase() === JSON.stringify(log.topics || []).toLowerCase()
      );
      receiptCheck = { status: matched ? "matched" : "mismatch", receiptStatus: receipt?.status ?? null, logCount: Array.isArray(receipt?.logs) ? receipt.logs.length : null };
    } catch (error) {
      receiptCheck = { status: "error", error: safeMessage(error) };
    }
  }
  const report = {
    mode: "read-only-triport-historical-range-scaling",
    chainId, headBlock, targetBlock: TARGET_BLOCK, marketCount: markets.length,
    repeated500, scaling, receiptCheck,
    summary: {
      repeat500Successes: repeated500.filter(x => x.status === "success").length,
      spansSucceeded: scaling.filter(x => x.status === "success").map(x => x.span),
      maxSuccessfulSpan: scaling.filter(x => x.status === "success").reduce((m, x) => Math.max(m, x.span), 0)
    },
    d1Access: "none", cursorAdvance: "none", workerDeployment: "none", transactions: "none",
    note: "A successful response is an RPC capability result only. It does not establish historical completeness, sustained rate limits, or suitability for production indexing."
  };
  writeFileSync("triport-historical-range-scaling.json", JSON.stringify(report, null, 2));
  console.log(JSON.stringify(report, null, 2));
  if (!receiptCheck || receiptCheck.status !== "matched") process.exitCode = 1;
}
main().catch(error => {
  console.error("Triport scaling diagnostic failed:", safeMessage(error));
  process.exitCode = 1;
});
