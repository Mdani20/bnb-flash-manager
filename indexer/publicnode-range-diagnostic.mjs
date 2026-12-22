import { EVENT_TOPICS } from "./vtoken-events.js";

const market = {
  address: "0xeca88125a5adbe82614ffc12d0db554e2e2867c8",
  symbol: "vUSDC",
  deploymentBlock: 2472670
};
const historicalToBlock = 2763770;
const spans = [5000, 30000];
const topics = [Object.values(EVENT_TOPICS).filter(x => x !== "0")];
const hex = n => "0x" + n.toString(16);
const providers = [
  { name: "PublicNode configured endpoint", url: process.env.PUBLICNODE_BSC_RPC_URL || "https://bsc-rpc.publicnode.com" },
  ...(process.env.SOLIDRPC_BSC_RPC_URL ? [{ name: "SolidRPC configured endpoint", url: process.env.SOLIDRPC_BSC_RPC_URL }] : []),
  { name: "OnFinality public endpoint", url: "https://bnb.api.onfinality.io/public" },
  { name: "BlockReq public endpoint", url: "https://bsc-rpc.blockreq.com/v1/rpc/public" },
  { name: "Blockmachine public endpoint", url: "https://rpc-bsc.blockmachine.io" }
];

async function rpc(endpoint, method, params) {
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

const results = [];
for (const provider of providers) {
  const item = { provider: provider.name, chainId: null, probes: [] };
  try {
    item.chainId = Number(BigInt(await rpc(provider.url, "eth_chainId", [])));
    if (item.chainId !== 56) throw new Error("endpoint is not BNB Chain");
    for (const span of spans) {
      const fromBlock = Math.max(market.deploymentBlock, historicalToBlock - span + 1);
      const started = Date.now();
      try {
        const logs = await rpc(provider.url, "eth_getLogs", [{
          address: market.address,
          fromBlock: hex(fromBlock),
          toBlock: hex(historicalToBlock),
          topics
        }]);
        if (!Array.isArray(logs)) throw new Error("eth_getLogs returned a non-array result");
        item.probes.push({ spanRequested: span, fromBlock, toBlock: historicalToBlock, status: "success", logCount: logs.length, elapsedMs: Date.now() - started });
      } catch (error) {
        const message = String(error?.message || error);
        const http = message.match(/HTTP (\d{3})/);
        item.probes.push({ spanRequested: span, fromBlock, toBlock: historicalToBlock, status: "error", httpStatus: http ? Number(http[1]) : null, detail: message.slice(0, 240), elapsedMs: Date.now() - started });
        break;
      }
    }
  } catch (error) {
    item.error = String(error?.message || error).slice(0, 240);
  }
  results.push(item);
}
console.log(JSON.stringify({
  mode: "bounded-read-only-multi-provider-bnb-historical-log-diagnostic",
  chainId: 56,
  market,
  historicalToBlock,
  providersTested: results.length,
  results,
  note: "At most three requests per provider (chainId plus two historical eth_getLogs probes). No retries, D1 writes, Worker deployment, secret values in output, or transactions."
}, null, 2));
