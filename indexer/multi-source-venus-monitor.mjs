import { getCoreMarketAddressesFromComptroller } from "./venus-market-discovery.js";

const COMPTROLLER = "0xfd36e2c2a6789db23113685031d7f16329158384";

function uniqueEndpoints(value) {
  return [...new Set(String(value || "").split(",").map(x => x.trim()).filter(Boolean))].slice(0, 8);
}

export async function inspectRpcEndpoint({ endpoint, index, fetchImpl = fetch, timeoutMs = 8_000 }) {
  const started = Date.now();
  const request = async (method, params) => {
    const response = await fetchImpl(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!response.ok) throw new Error("HTTP_" + response.status);
    const payload = await response.json();
    if (payload.error) throw new Error("RPC_ERROR");
    if (payload.result === undefined || payload.result === null) throw new Error("EMPTY_RESULT");
    return payload.result;
  };

  try {
    const chainId = await request("eth_chainId", []);
    if (BigInt(chainId) !== 56n) throw new Error("WRONG_CHAIN");
    const [blockHex, markets] = await Promise.all([
      request("eth_blockNumber", []),
      getCoreMarketAddressesFromComptroller({
        rpc: request,
        comptroller: COMPTROLLER,
        blockTag: "latest"
      })
    ]);
    const blockNumber = Number(BigInt(blockHex));
    if (!Number.isSafeInteger(blockNumber) || blockNumber < 1) throw new Error("INVALID_BLOCK");
    return {
      provider: "rpc-" + (index + 1),
      status: "healthy",
      chainId: 56,
      blockNumber,
      marketCount: markets.length,
      marketSetHash: [...markets].sort().join(","),
      latencyMs: Date.now() - started
    };
  } catch (error) {
    const message = String(error?.message || error);
    const code = /WRONG_CHAIN|INVALID_BLOCK|HTTP_\\d+|EMPTY_RESULT|RPC_ERROR/.exec(message)?.[0] || "PROVIDER_UNAVAILABLE";
    return {
      provider: "rpc-" + (index + 1),
      status: "failed",
      errorCode: code,
      latencyMs: Date.now() - started
    };
  }
}

export async function runMultiSourceVenusMonitor({
  endpoints,
  fetchImpl = fetch,
  maxBlockLag = 30,
  minimumHealthyProviders = 1
}) {
  const urls = uniqueEndpoints(endpoints);
  if (!urls.length) return {
    status: "not_configured",
    providerCount: 0,
    healthyProviders: 0,
    failedProviders: 0,
    results: [],
    limitations: ["Configure BSC_RPC_URLS or BSC_RPC_URL in the monitoring environment."]
  };
  if (!Number.isInteger(maxBlockLag) || maxBlockLag < 0 || maxBlockLag > 10_000) {
    throw new Error("maxBlockLag must be an integer from 0 to 10000");
  }
  const results = await Promise.all(urls.map((endpoint, index) =>
    inspectRpcEndpoint({ endpoint, index, fetchImpl })
  ));
  const healthy = results.filter(x => x.status === "healthy");
  const failed = results.length - healthy.length;
  const blocks = healthy.map(x => x.blockNumber);
  const blockSpread = blocks.length ? Math.max(...blocks) - Math.min(...blocks) : null;
  const marketSets = new Set(healthy.map(x => x.marketSetHash));
  const marketAgreement = healthy.length > 0 && marketSets.size === 1;
  const quorum = healthy.length >= minimumHealthyProviders;
  const status = !quorum ? "failed" :
    failed > 0 || blockSpread > maxBlockLag || !marketAgreement ? "degraded" : "healthy";
  return {
    status,
    chainId: 56,
    providerCount: results.length,
    healthyProviders: healthy.length,
    failedProviders: failed,
    minimumHealthyProviders,
    blockSpread,
    marketAgreement,
    canonicalMarketCount: healthy[0]?.marketCount ?? null,
    results: results.map(({ marketSetHash, ...safe }) => safe),
    limitations: [
      "Read-only provider and Venus Core market-discovery checks; no D1 writes or transactions.",
      "Provider agreement does not prove complete historical archive coverage.",
      "Market count and head-block agreement do not establish liquidation eligibility or positive net profit."
    ]
  };
}

async function main() {
  const endpoints = uniqueEndpoints(process.env.BSC_RPC_URLS || process.env.BSC_RPC_URL);
  const report = await runMultiSourceVenusMonitor({
    endpoints,
    minimumHealthyProviders: Number(process.env.MIN_HEALTHY_RPC_PROVIDERS || 1),
    maxBlockLag: Number(process.env.MAX_RPC_BLOCK_LAG || 30)
  });
  process.stdout.write(JSON.stringify(report, null, 2) + "\\n");
  if (report.status === "failed") process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === new URL("file://" + process.argv[1]).href) {
  main().catch(error => {
    process.stderr.write("monitor_failed: " + String(error?.message || error) + "\\n");
    process.exitCode = 1;
  });
}
