import { mkdir, writeFile } from "node:fs/promises";

const endpoint = process.env.BSC_RPC_URL;
const token = process.env.PUBLICNODE_TOKEN;
if (!endpoint || !token) throw new Error("BSC_RPC_URL and ALLNODES_PUBLICNODE_TOKEN are required");
const parsed = new URL(endpoint);
if (parsed.protocol !== "https:" || parsed.hostname !== "bsc-rpc.publicnode.com" || parsed.search || parsed.username || parsed.password || parsed.pathname !== "/") {
  throw new Error("RPC endpoint must be the clean HTTPS PublicNode BNB endpoint");
}

const market = "0xeca88125a5adbe82614ffc12d0db554e2e2867c8";
const deploymentBlock = 2472670;
const hex = value => "0x" + BigInt(value).toString(16);
const redact = value => String(value ?? "")
  .replaceAll(token, "[REDACTED]")
  .replaceAll(encodeURIComponent(token), "[REDACTED]")
  .slice(0, 180);

async function rpc(method, params, requestUrl = endpoint, extraHeaders = {}) {
  const response = await fetch(requestUrl, {
    method: "POST",
    headers: { "content-type": "application/json", ...extraHeaders },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(20000)
  });
  let payload = null;
  try { payload = await response.json(); } catch {}
  if (!response.ok || payload?.error) {
    const error = new Error("RPC request rejected");
    error.httpStatus = response.status;
    error.rpcCode = payload?.error?.code ?? null;
    error.rpcMessage = redact(payload?.error?.message);
    throw error;
  }
  if (!payload || !Object.hasOwn(payload, "result")) throw new Error("RPC response omitted result");
  return payload.result;
}

const pathUrl = new URL(endpoint);
pathUrl.pathname = `${pathUrl.pathname.replace(/\/$/, "")}/${encodeURIComponent(token)}`;
const transports = [
  { name: "authorization-bearer", url: endpoint, headers: { authorization: "Bearer " + token } },
  { name: "x-api-key", url: endpoint, headers: { "x-api-key": token } },
  { name: "token-in-url-path", url: pathUrl.toString(), headers: {} }
];

const report = {
  mode: "bounded-read-only-publicnode-archive-auth-probe",
  rpcHost: parsed.hostname,
  chainId: null,
  latestBlock: null,
  historicalBlock: deploymentBlock,
  archiveAccess: "not-verified",
  credentialAttempts: [],
  historicalLogs: "not-tested"
};

const chainId = await rpc("eth_chainId", []);
if (BigInt(chainId) !== 56n) throw new Error("PublicNode did not return BNB Chain chainId 56");
report.chainId = 56;
report.latestBlock = BigInt(await rpc("eth_blockNumber", [])).toString();

const historicalBlock = await rpc("eth_getBlockByNumber", [hex(deploymentBlock), false]);
if (!historicalBlock?.number || BigInt(historicalBlock.number) !== BigInt(deploymentBlock)) {
  throw new Error("Historical block lookup failed");
}

let accepted = null;
let historicalCode = null;
for (const transport of transports) {
  try {
    const code = await rpc("eth_getCode", [market, hex(deploymentBlock)], transport.url, transport.headers);
    if (typeof code !== "string" || !/^0x[0-9a-f]+$/i.test(code) || /^0x0*$/i.test(code)) {
      throw new Error("Historical contract code was empty or malformed");
    }
    accepted = transport;
    historicalCode = code;
    break;
  } catch (error) {
    report.credentialAttempts.push({
      transport: transport.name,
      httpStatus: error.httpStatus ?? null,
      rpcCode: error.rpcCode ?? null,
      rpcMessage: redact(error.rpcMessage)
    });
  }
}

if (accepted) {
  const previousCode = await rpc("eth_getCode", [market, hex(deploymentBlock - 1)], accepted.url, accepted.headers);
  if (!/^0x0*$/i.test(previousCode)) throw new Error("Contract code unexpectedly exists before the verified deployment block");
  report.archiveAccess = "verified";
  report.acceptedCredentialTransport = accepted.name;
  report.contractCodeBytes = (historicalCode.length - 2) / 2;
  report.codeAbsentAtPreviousBlock = true;
}

try {
  const logs = await rpc("eth_getLogs", [{
    address: market,
    fromBlock: hex(deploymentBlock),
    toBlock: hex(deploymentBlock + 99)
  }], accepted?.url ?? endpoint, accepted?.headers ?? {});
  if (!Array.isArray(logs)) throw new Error("eth_getLogs returned a non-array result");
  report.historicalLogs = { status: "success", fromBlock: deploymentBlock, toBlock: deploymentBlock + 99, count: logs.length };
} catch (error) {
  report.historicalLogs = {
    status: "error",
    httpStatus: error.httpStatus ?? null,
    rpcCode: error.rpcCode ?? null,
    rpcMessage: redact(error.rpcMessage)
  };
}

await mkdir("artifacts", { recursive: true });
await writeFile("artifacts/venus-publicnode-archive-diagnostic.json", JSON.stringify(report, null, 2) + "\n");
console.log(JSON.stringify(report, null, 2));
if (!accepted) throw new Error("No tested token transport unlocked historical eth_getCode; credential value was never logged");
