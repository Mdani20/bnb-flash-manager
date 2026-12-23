import { EVENT_TOPICS } from "./vtoken-events.js";

const markets = [
  "0x08ceb3f4a7ed3500ca0982bcd0fc7816688084c3",
  "0x0c1da220d301155b87318b90692da8dc43b67340",
  "0x151b1e2635a717bcdc836ecd6fbb62b674fe3e1d",
  "0x1610bc33319e9398de5f57b33a5b184c806ad217",
  "0x26da28954763b92139ed49283625cecaf52c6f94",
  "0x27ff564707786720c71a2e5c1490a63266683612",
  "0x2ff3d0f6990a40261c66e1ff2017acbc282eb6d0",
  "0x334b3ecb4dca3593bccc3c7ebd1a1c1d1780fbf1",
  "0x3d5e269787d562b74acc55f18bd26c5d09fa245e",
  "0x3e281461efb3d53ec20db207674373ed8ef3bba9"
];
const historicalToBlock = 2763647;
const spans = [2000, 500, 100];
const topics = [Object.values(EVENT_TOPICS).filter(x => x !== "0")];
const providers = [
  ["Pocket", "https://bsc.api.pocket.network"]
];
const hex = n => "0x" + n.toString(16);
async function rpc(url, method, params) {
  const response = await fetch(url, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(15000)
  });
  const body = await response.text();
  let payload;
  try { payload = JSON.parse(body); } catch { throw new Error(method + " HTTP " + response.status + " non-JSON response"); }
  if (!response.ok) throw new Error(method + " HTTP " + response.status + ": " + body.slice(0, 300));
  if (payload.error) throw new Error(method + " RPC " + payload.error.code + ": " + String(payload.error.message || "").slice(0, 180));
  return payload.result;
}
const results = [];
for (const [name, url] of providers) {
  const item = { provider: name, chainId: null, probes: [] };
  try {
    item.chainId = Number(BigInt(await rpc(url, "eth_chainId", [])));
    if (item.chainId !== 56) throw new Error("wrong chainId " + item.chainId);
    const latestBlock = await rpc(url, "eth_blockNumber", []);
    item.latestBlock = Number(BigInt(latestBlock));
    const code = await rpc(url, "eth_getCode", [markets[0], latestBlock]);
    if (typeof code !== "string" || !/^0x[0-9a-f]+$/i.test(code) || /^0x0*$/i.test(code)) {
      throw new Error("eth_getCode did not confirm runtime code at the reference Venus market");
    }
    item.referenceMarketCodeBytes = (code.length - 2) / 2;
    for (const span of spans) {
      const started = Date.now();
      try {
        const logs = await rpc(url, "eth_getLogs", [{
          address: markets[0], fromBlock: hex(historicalToBlock - span + 1),
          toBlock: hex(historicalToBlock), topics
        }]);
        if (!Array.isArray(logs)) throw new Error("non-array eth_getLogs result");
        item.probes.push({ span, addressCount: 1, status: "success", logCount: logs.length, elapsedMs: Date.now() - started });
      } catch (error) {
        item.probes.push({ span, addressCount: 1, status: "error", detail: String(error?.message || error).slice(0, 300), elapsedMs: Date.now() - started });
        break;
      }
    }
    if (item.probes.length === spans.length && item.probes.every(x => x.status === "success")) {
      const started = Date.now();
      try {
        const logs = await rpc(url, "eth_getLogs", [{
          address: markets, fromBlock: hex(historicalToBlock - 99),
          toBlock: hex(historicalToBlock), topics
        }]);
        if (!Array.isArray(logs)) throw new Error("non-array eth_getLogs result");
        item.probes.push({ span: 100, addressCount: markets.length, status: "success", logCount: logs.length, elapsedMs: Date.now() - started });
      } catch (error) {
        item.probes.push({ span: 100, addressCount: markets.length, status: "error", detail: String(error?.message || error).slice(0, 300), elapsedMs: Date.now() - started });
      }
    }
  } catch (error) {
    item.status = "endpoint_failed";
    item.detail = String(error?.message || error).slice(0, 220);
  }
  results.push(item);
}
console.log(JSON.stringify({
  mode: "bounded-read-only-pocket-bnb-archive-log-range-diagnostic-v2",
  chainId: 56, marketsTested: markets.length, historicalToBlock, spans, providersTested: providers.length,
  results, execution: "disabled", persistence: "none",
  note: "At most eight sequential read-only JSON-RPC requests. Verifies a market contract with eth_getCode, then probes eth_getLogs without relying on a potentially incompatible Unitroller selector. No D1 writes, deployment, secrets, or transactions."
}, null, 2));
