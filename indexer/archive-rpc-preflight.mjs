import { pathToFileURL } from "node:url";

const UNITROLLER = "0xfd36e2c2a6789db23113685031d7f16329158384";
const DEFAULT_BLOCK = 139323868;

export async function probeArchiveRpc({ rpcUrl, blockNumber = DEFAULT_BLOCK, fetchImpl = fetch }) {
  if (typeof rpcUrl !== "string" || !rpcUrl.trim()) throw new Error("BSC_ARCHIVE_RPC_URL is required");
  if (!Number.isSafeInteger(blockNumber) || blockNumber < 1) throw new Error("Historical probe block must be a positive safe integer");
  const parsed = new URL(rpcUrl);
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("RPC endpoint must use HTTP or HTTPS");
  const host = parsed.host;
  let requestId = 0;

  const request = async (method, params) => {
    let response;
    try {
      response = await fetchImpl(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++requestId, method, params }),
        signal: AbortSignal.timeout(15000)
      });
    } catch {
      throw new Error(host + " transport failure during " + method + "; endpoint URL is intentionally redacted");
    }
    if (!response.ok) throw new Error(host + " returned HTTP " + response.status + " during " + method);
    const payload = await response.json();
    if (payload.error) {
      const detail = String(payload.error.message || "JSON-RPC error").slice(0, 220);
      throw new Error(host + " " + method + " failed: " + detail);
    }
    if (!Object.hasOwn(payload, "result")) throw new Error(host + " returned no result for " + method);
    return payload.result;
  };

  const chainId = await request("eth_chainId", []);
  if (typeof chainId !== "string" || BigInt(chainId) !== 56n) {
    throw new Error(host + " is not BNB Chain (expected chainId 56)");
  }
  const blockTag = "0x" + blockNumber.toString(16);
  const code = await request("eth_getCode", [UNITROLLER, blockTag]);
  if (typeof code !== "string" || !/^0x[0-9a-f]*$/i.test(code)) {
    throw new Error(host + " returned malformed eth_getCode data at block " + blockNumber);
  }
  if (/^0x0*$/i.test(code)) {
    throw new Error(host + " returned empty Unitroller code at block " + blockNumber + "; historical state is not verified");
  }
  return {
    status: "archive_state_verified",
    host,
    chainId: 56,
    blockNumber,
    contract: UNITROLLER,
    codeBytes: (code.length - 2) / 2
  };
}

async function main() {
  const rpcUrl = process.env.BSC_ARCHIVE_RPC_URL || process.env.BSC_RPC_URL;
  const blockNumber = Number(process.env.BSC_ARCHIVE_PROBE_BLOCK || DEFAULT_BLOCK);
  const result = await probeArchiveRpc({ rpcUrl, blockNumber });
  process.stdout.write(JSON.stringify(result, null, 2) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    process.stderr.write(String(error?.message || error) + "\n");
    process.exitCode = 1;
  });
}
