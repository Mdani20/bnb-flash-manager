import { EVENT_TOPICS } from "./vtoken-events.js";

const markets = [
  "0x95c78222b3d6e262426483d42cfa53685a67ab9d", // vBUSD
  "0xfd5840cd36d94d7229439859c0112a4185bc0255", // vUSDT
  "0x2ff3d0f6990a40261c66e1ff2017acbc282eb6d0", // vSXP
  "0x151b1e2635a717bcdc836ecd6fbb62b674fe3e1d", // vXVS
  "0xeca88125a5adbe82614ffc12d0db554e2e2867c8", // vUSDC
  "0xa07c5b74c9b40447a954e1466938b865b6bbea36", // vBNB
  "0x882c173bc7ff3b7786ca16dfed3dfffb9ee7847b", // vBTC
  "0xf508fcd89b8bd15579dc79a6827cb4686a3592c8", // vETH
  "0xb248a295732e0225acd3337607cc01068e3b9c10", // vXRP
  "0x57a5297f2cb2c0aac9d554660acd6d385ab50c6b"  // vLTC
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
    for (const [label, address] of [["single-market", markets[0]], ["ten-markets", markets]]) {
      for (const span of spans) {
        const started = Date.now();
        try {
          const logs = await rpc(url, "eth_getLogs", [{
            address, fromBlock: hex(historicalToBlock - span + 1),
            toBlock: hex(historicalToBlock), topics
          }]);
          if (!Array.isArray(logs)) throw new Error("non-array eth_getLogs result");
          item.probes.push({ span, addressMode: label, addressCount: Array.isArray(address) ? address.length : 1, status: "success", logCount: logs.length, elapsedMs: Date.now() - started });
        } catch (error) {
          item.probes.push({ span, addressMode: label, addressCount: Array.isArray(address) ? address.length : 1, status: "error", detail: String(error?.message || error).slice(0, 300), elapsedMs: Date.now() - started });
          break;
        }
      }
      if (item.probes.some(x => x.addressMode === label && x.status === "error")) break;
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
  note: "At most nine sequential read-only JSON-RPC requests. Verifies a market contract with eth_getCode, then probes eth_getLogs without relying on a potentially incompatible Unitroller selector. No D1 writes, deployment, secrets, or transactions."
}, null, 2));
