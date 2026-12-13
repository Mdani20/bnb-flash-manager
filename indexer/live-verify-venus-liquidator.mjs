import { verifyVenusLiquidator } from "./venus-liquidator-verifier.js";

const RPC_URL = process.env.BSC_RPC_URL || "https://bsc-dataseed.binance.org";
let requestId = 0;

async function rpc(method, params) {
  const response = await fetch(RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++requestId, method, params })
  });
  if (!response.ok) throw new Error("RPC HTTP " + response.status);
  const payload = await response.json();
  if (payload.error) throw new Error(method + " RPC error: " + JSON.stringify(payload.error));
  if (!("result" in payload)) throw new Error(method + " returned no result");
  return payload.result;
}

const chainId = await rpc("eth_chainId", []);
if (chainId !== "0x38") throw new Error("Expected BNB Chain 56, got " + chainId);
const latestHex = await rpc("eth_blockNumber", []);
const latest = BigInt(latestHex);
const confirmations = 15n;
if (latest <= confirmations) throw new Error("Latest block is too low for finality offset");
const blockTag = "0x" + (latest - confirmations).toString(16);

const report = await verifyVenusLiquidator({ rpc, blockTag });
console.log(JSON.stringify({
  ...report,
  latestBlock: latest.toString(),
  confirmationOffset: confirmations.toString(),
  rpcEndpoint: new URL(RPC_URL).host
}, null, 2));
