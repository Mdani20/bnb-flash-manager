import { appendFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const UNITROLLER = "0xfd36e2c2a6789db23113685031d7f16329158384";
const DEFAULT_BLOCK = 139323868;

export async function probeArchiveRpc({ rpcUrl, blockNumber = DEFAULT_BLOCK, fetchImpl = fetch }) {
  const endpoints = [...new Set(String(rpcUrl || "").split(",").map(value => value.trim()).filter(Boolean))];
  if (!endpoints.length) throw new Error("At least one archive RPC endpoint is required");
  if (!Number.isSafeInteger(blockNumber) || blockNumber < 1) throw new Error("Historical probe block must be a positive safe integer");

  const verified = [];
  const failures = [];
  let requestId = 0;

  for (const endpoint of endpoints) {
    let parsed;
    try {
      parsed = new URL(endpoint);
      if (parsed.protocol !== "https:" && parsed.protocol !== "http:") throw new Error("RPC endpoint must use HTTP or HTTPS");
    } catch (error) {
      failures.push(String(error?.message || error));
      continue;
    }
    const host = parsed.host;
    const request = async (method, params) => {
      let response;
      try {
        response = await fetchImpl(endpoint, {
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
        throw new Error(host + " " + method + " failed: " + detail.replaceAll(endpoint, host + "/[redacted]"));
      }
      if (!Object.hasOwn(payload, "result")) throw new Error(host + " returned no result for " + method);
      return payload.result;
    };

    try {
      const chainId = await request("eth_chainId", []);
      if (typeof chainId !== "string" || BigInt(chainId) !== 56n) throw new Error(host + " is not BNB Chain (expected chainId 56)");
      const blockTag = "0x" + blockNumber.toString(16);
      const code = await request("eth_getCode", [UNITROLLER, blockTag]);
      if (typeof code !== "string" || !/^0x[0-9a-f]*$/i.test(code)) {
        throw new Error(host + " returned malformed eth_getCode data at block " + blockNumber);
      }
      if (/^0x0*$/i.test(code)) {
        throw new Error(host + " returned empty Unitroller code at block " + blockNumber + "; historical state is not verified");
      }
      // Historical state access alone is insufficient: the borrower indexer
      // depends on eth_getLogs, which some public RPCs throttle independently.
      // Require a successful historical log query at the same block before
      // allowing this endpoint into the scan pool. An empty array is valid.
      const logs = await request("eth_getLogs", [{
        address: UNITROLLER,
        fromBlock: blockTag,
        toBlock: blockTag
      }]);
      if (!Array.isArray(logs)) {
        throw new Error(host + " returned malformed eth_getLogs data at block " + blockNumber);
      }
      verified.push({ url: endpoint, host, codeBytes: (code.length - 2) / 2 });
    } catch (error) {
      failures.push(String(error?.message || error));
    }
  }

  if (!verified.length) throw new Error("No configured RPC endpoint verified archive state: " + failures.join(" | "));
  return {
    status: "archive_state_verified",
    host: verified[0].host,
    hosts: verified.map(item => item.host),
    verifiedRpcUrls: verified.map(item => item.url),
    chainId: 56,
    blockNumber,
    contract: UNITROLLER,
    codeBytes: verified[0].codeBytes,
    // Report provider-local failures without ever returning endpoint URLs or credentials.
    rejected: failures
  };
}

async function main() {
  const rpcUrl = process.env.BSC_ARCHIVE_RPC_URLS || process.env.BSC_ARCHIVE_RPC_URL || process.env.BSC_RPC_URL;
  const blockNumber = Number(process.env.BSC_ARCHIVE_PROBE_BLOCK || DEFAULT_BLOCK);
  const result = await probeArchiveRpc({ rpcUrl, blockNumber });
  if (process.env.GITHUB_ENV) {
    await appendFile(process.env.GITHUB_ENV, "BSC_VERIFIED_RPC_URLS=" + result.verifiedRpcUrls.join(",") + "\n");
  }
  const { verifiedRpcUrls, ...safeResult } = result;
  process.stdout.write(JSON.stringify(safeResult, null, 2) + "\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => {
    process.stderr.write(String(error?.message || error) + "\n");
    process.exitCode = 1;
  });
}
