import { inspectBStockLiquidator } from "./bstock-liquidator-verifier.js";

const RPC_URL = process.env.BSC_RPC_URL || "https://bsc-dataseed.binance.org";
let requestId = 0;
async function rpc(method, params) {
  const response = await fetch(RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++requestId, method, params }),
    signal: AbortSignal.timeout(15000)
  });
  if (!response.ok) throw new Error("RPC HTTP " + response.status);
  const payload = await response.json();
  if (payload.error) throw new Error(method + " RPC error: " + JSON.stringify(payload.error));
  if (!("result" in payload)) throw new Error(method + " returned no result");
  return payload.result;
}
const chainId = await rpc("eth_chainId", []);
if (chainId !== "0x38") throw new Error("Expected BNB Chain 56, received " + chainId);
const latest = BigInt(await rpc("eth_blockNumber", []));
const confirmations = 15n;
if (latest <= confirmations) throw new Error("Insufficient block height for confirmation offset");
const blockTag = "0x" + (latest - confirmations).toString(16);
let routerProbeAddresses = [];
if (process.env.BSTOCK_ROUTER_PROBE_ADDRESSES_JSON) {
  try {
    routerProbeAddresses = JSON.parse(process.env.BSTOCK_ROUTER_PROBE_ADDRESSES_JSON);
  } catch {
    throw new Error("BSTOCK_ROUTER_PROBE_ADDRESSES_JSON must be valid JSON");
  }
}
const report = await inspectBStockLiquidator({
  rpc,
  blockTag,
  operatorProbeAddress: process.env.BSTOCK_OPERATOR_PROBE_ADDRESS || null,
  routerProbeAddresses
});
console.log(JSON.stringify({
  ...report,
  latestBlock: latest.toString(),
  confirmationOffset: confirmations.toString(),
  rpcEndpoint: new URL(RPC_URL).host
}, null, 2));
