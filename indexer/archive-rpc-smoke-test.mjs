const rpcUrl = process.env.BSC_ARCHIVE_RPC_URL;
if (!rpcUrl) throw new Error("BSC_ARCHIVE_RPC_URL secret is not configured");

let endpointHost = "unknown";
try { endpointHost = new URL(rpcUrl).host; }
catch { throw new Error("BSC_ARCHIVE_RPC_URL is not a valid URL"); }

let requestId = 0;
async function rpc(method, params) {
  const response = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++requestId, method, params }),
    signal: AbortSignal.timeout(20000)
  });
  if (!response.ok) throw new Error(method + " HTTP " + response.status);
  const payload = await response.json();
  if (payload.error) {
    throw new Error(method + " JSON-RPC " + JSON.stringify(payload.error));
  }
  if (!("result" in payload)) throw new Error(method + " returned no result");
  return payload.result;
}

const chainId = await rpc("eth_chainId", []);
if (chainId !== "0x38") throw new Error("Wrong chain ID from " + endpointHost + ": " + chainId);

const latest = BigInt(await rpc("eth_blockNumber", []));
const probeBlock = latest > 1000000n ? latest - 1000000n : latest / 2n;
const latestTag = "0x" + latest.toString(16);
const historicalTag = "0x" + probeBlock.toString(16);
const unitroller = "0xfd36e2c2a6789db23113685031d7f16329158384";

const [latestCode, historicalCode] = await Promise.all([
  rpc("eth_getCode", [unitroller, latestTag]),
  rpc("eth_getCode", [unitroller, historicalTag])
]);

if (typeof latestCode !== "string" || !/^0x[0-9a-f]+$/i.test(latestCode) || latestCode === "0x") {
  throw new Error("Unitroller has no code at latest block from " + endpointHost);
}
if (typeof historicalCode !== "string" || !/^0x[0-9a-f]+$/i.test(historicalCode) || historicalCode === "0x") {
  throw new Error("Historical eth_getCode returned no contract code at block " + probeBlock + " from " + endpointHost);
}

console.log(JSON.stringify({
  status: "archive_state_verified",
  chainId: 56,
  providerHost: endpointHost,
  latestBlock: latest.toString(),
  historicalProbeBlock: probeBlock.toString(),
  unitrollerCodeBytesLatest: (latestCode.length - 2) / 2,
  unitrollerCodeBytesHistorical: (historicalCode.length - 2) / 2
}, null, 2));
