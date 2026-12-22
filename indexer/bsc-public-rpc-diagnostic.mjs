import { EVENT_TOPICS } from "./vtoken-events.js";

const market = "0xeca88125a5adbe82614ffc12d0db554e2e2867c8";
const historicalToBlock = 2763647;
const spans = [1, 5000, 30000];
const topics = [Object.values(EVENT_TOPICS).filter(x => x !== "0")];
const providers = [
  ["1rpc", "https://1rpc.io/bnb"],
  ["OnFinality", "https://bnb.api.onfinality.io/public"],
  ["BlastAPI", "https://bsc-mainnet.public.blastapi.io"],
  ["MeowRPC", "https://bsc.meowrpc.com"],
  ["dRPC", "https://bsc.drpc.org"],
  ["BNBChain-Dataseed", "https://bsc-dataseed.bnbchain.org"]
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
    for (const span of spans) {
      const fromBlock = historicalToBlock - span + 1;
      const started = Date.now();
      try {
        const logs = await rpc(url, "eth_getLogs", [{
          address: market, fromBlock: hex(fromBlock), toBlock: hex(historicalToBlock), topics
        }]);
        if (!Array.isArray(logs)) throw new Error("non-array eth_getLogs result");
        item.probes.push({ span, status: "success", logCount: logs.length, elapsedMs: Date.now() - started });
      } catch (error) {
        item.probes.push({ span, status: "error", detail: String(error?.message || error).slice(0, 200), elapsedMs: Date.now() - started });
        break;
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
  chainId: 56, market, historicalToBlock, spans, providersTested: providers.length,
  results, execution: "disabled", persistence: "none",
  note: "Sequential read-only probes only; at most 24 JSON-RPC calls. No D1 writes, deployment, secrets, or transactions."
}, null, 2));
