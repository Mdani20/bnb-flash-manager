import { multicall3 } from "./multicall3.js";

const endpoint = process.env.POCKET_HEALTH_RPC_URL || "https://bsc.api.pocket.network";
const unitroller = "0xfd36e2c2a6789db23113685031d7f16329158384";
const borrower = "0x5d1124fb77c539ec92e3ef853053bbce1e98271b";
const selector = "0x5ec88c79"; // getAccountLiquidity(address)
let requestId = 0;

async function rpc(method, params) {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: ++requestId,
      method,
      params
    })
  });
  if (!response.ok) throw new Error(`RPC HTTP ${response.status}`);
  const payload = await response.json();
  if (payload.error) throw new Error(payload.error.message || "JSON-RPC error");
  return payload.result;
}

const chainId = await rpc("eth_chainId", []);
if (chainId !== "0x38") throw new Error(`Unexpected chainId: ${chainId}`);
const latestBlockHex = await rpc("eth_blockNumber", []);
const latestBlock = Number(BigInt(latestBlockHex));
const safeBlock = latestBlock - 200;
const blockTag = "0x" + safeBlock.toString(16);
const accountData = selector + borrower.slice(2).toLowerCase().padStart(64, "0");
const direct = await rpc("eth_call", [{ to: unitroller, data: accountData }, blockTag]);
if (typeof direct !== "string" || direct.length < 194) {
  throw new Error("Pocket RPC returned truncated getAccountLiquidity result");
}
const errorCode = BigInt("0x" + direct.slice(2, 66));
const liquidity = BigInt("0x" + direct.slice(66, 130));
const shortfall = BigInt("0x" + direct.slice(130, 194));
let batch = null;
let multicallError = "";
try {
  batch = await multicall3(rpc, [{ to: unitroller, data: accountData }], blockTag);
} catch (error) {
  multicallError = String(error?.message || error).slice(0, 240);
}
const multicallSuccess = Boolean(batch?.length === 1 && batch[0].success && batch[0].returnData.length >= 194);
const storage = await rpc("eth_getStorageAt", [unitroller, "0x18", blockTag]);
console.log(JSON.stringify({
  provider: "Pocket BNB public RPC",
  chainId: 56,
  latestBlock,
  safeBlock,
  directCallBytes: (direct.length - 2) / 2,
  errorCode: errorCode.toString(),
  liquidityRaw: liquidity.toString(),
  shortfallRaw: shortfall.toString(),
  multicall3Success: multicallSuccess,
  multicall3Error: multicallError,
  multicall3ReturnBytes: batch?.[0]?.returnData ? (batch[0].returnData.length - 2) / 2 : 0,
  unitrollerStorageReadable: typeof storage === "string" && storage.length === 66,
  execution: "disabled"
}, null, 2));
