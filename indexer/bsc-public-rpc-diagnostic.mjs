import { EVENT_TOPICS } from "./vtoken-events.js";

const market = "0xeca88125a5adbe82614ffc12d0db554e2e2867c8";
const historicalToBlock = 2763647;
const topics = Object.entries(EVENT_TOPICS).filter(([, topic]) => topic !== "0");
const providers = [
  ["BNBChain-Dataseed-1", "https://bsc-dataseed1.bnbchain.org"],
  ["BNBChain-Dataseed-2", "https://bsc-dataseed2.bnbchain.org"],
  ["BNBChain-Dataseed-3", "https://bsc-dataseed3.bnbchain.org"],
  ["BNBChain-Dataseed-4", "https://bsc-dataseed4.bnbchain.org"],
  ["Defibit", "https://bsc-dataseed1.defibit.io"],
  ["Ninicoin", "https://bsc-dataseed1.ninicoin.io"]
];
const hex = n => "0x" + n.toString(16);
async function rpc(url, method, params) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(10000)
  });
  const body = await response.text();
  let payload;
  try { payload = JSON.parse(body); } catch { throw new Error(method + " HTTP " + response.status + " non-JSON response"); }
  if (!response.ok) throw new Error(method + " HTTP " + response.status);
  if (payload.error) throw new Error(method + " RPC " + payload.error.code + ": " + String(payload.error.message || "").slice(0, 140));
  return payload.result;
}
const results = [];
for (const [name, url] of providers) {
  const item = { provider: name, chainId: null, probes: [] };
  try {
    item.chainId = Number(BigInt(await rpc(url, "eth_chainId", [])));
    if (item.chainId !== 56) throw new Error("wrong chainId " + item.chainId);
    for (const [event, topic] of topics) {
      const started = Date.now();
      try {
        const logs = await rpc(url, "eth_getLogs", [{
          address: market, fromBlock: hex(historicalToBlock), toBlock: hex(historicalToBlock), topics: [topic]
        }]);
        if (!Array.isArray(logs)) throw new Error("non-array eth_getLogs result");
        item.probes.push({ event, status: "success", logCount: logs.length, elapsedMs: Date.now() - started });
      } catch (error) {
        item.probes.push({ event, status: "error", detail: String(error?.message || error).slice(0, 200), elapsedMs: Date.now() - started });
      }
    }
  } catch (error) {
    item.status = "endpoint_failed";
    item.detail = String(error?.message || error).slice(0, 200);
  }
  results.push(item);
}
console.log(JSON.stringify({
  mode: "bounded-read-only-public-bnb-rpc-fallback-diagnostic",
  chainId: 56, market, historicalToBlock, eventTopicsTested: topics.map(([event]) => event), providersTested: providers.length,
  results, execution: "disabled", persistence: "none",
  note: "Sequential read-only probes only; at most 36 JSON-RPC calls. No D1 writes, deployment, secrets, or transactions."
}, null, 2));
