import { EVENT_TOPICS } from "./vtoken-events.js";

const endpoint = process.env.BSC_RPC_URL || "https://bsc-rpc.publicnode.com";
const market = {
  address: "0xeca88125a5adbe82614ffc12d0db554e2e2867c8",
  symbol: "vUSDC",
  deploymentBlock: 2472670
};
const historicalToBlock = 2763770;
const spans = [1, 5, 10, 50, 100, 500];
const hex = n => "0x" + n.toString(16);

async function rpc(method, params) {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(15000)
  });
  const body = await response.text();
  let payload;
  try { payload = JSON.parse(body); } catch { throw new Error(method + " returned non-JSON HTTP " + response.status); }
  if (!response.ok) throw new Error(method + " HTTP " + response.status + ": " + body.replace(/\s+/g, " ").slice(0, 180));
  if (payload.error) throw new Error(method + " RPC " + payload.error.code + ": " + String(payload.error.message || "").slice(0, 180));
  return payload.result;
}

if (BigInt(await rpc("eth_chainId", [])) !== 56n) throw new Error("PublicNode endpoint is not BNB Chain");
const latestBlock = Number(BigInt(await rpc("eth_blockNumber", [])));
const probes = [];
for (const span of spans) {
  const fromBlock = Math.max(market.deploymentBlock, historicalToBlock - span + 1);
  const started = Date.now();
  try {
    const logs = await rpc("eth_getLogs", [{
      address: market.address,
      fromBlock: hex(fromBlock),
      toBlock: hex(historicalToBlock),
      topics: [Object.values(EVENT_TOPICS).filter(x => x !== "0")]
    }]);
    if (!Array.isArray(logs)) throw new Error("eth_getLogs returned a non-array result");
    probes.push({ spanRequested: span, fromBlock, toBlock: historicalToBlock, status: "success", logCount: logs.length, elapsedMs: Date.now() - started });
  } catch (error) {
    const message = String(error?.message || error);
    const http = message.match(/HTTP (\d{3})/);
    probes.push({ spanRequested: span, fromBlock, toBlock: historicalToBlock, status: "error", httpStatus: http ? Number(http[1]) : null, detail: message.slice(0, 240), elapsedMs: Date.now() - started });
    if (http && [413, 429].includes(Number(http[1]))) break;
  }
}
const report = {
  mode: "bounded-read-only-publicnode-historical-eth_getLogs-range-diagnostic",
  chainId: 56,
  provider: "PublicNode public BNB RPC",
  market,
  latestBlock,
  historicalToBlock,
  probes,
  note: "At most six sequential eth_getLogs requests over a previously indexed historical block region. No recursive splitting, retries, D1 writes, Worker deployment, credentials, or transactions."
};
console.log(JSON.stringify(report, null, 2));
