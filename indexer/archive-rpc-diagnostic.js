import { EVENT_TOPICS } from "./vtoken-events.js";

const MARKET = "0xeca88125a5adbe82614ffc12d0db554e2e2867c8";
const HISTORICAL_EVENT_BLOCK = 2763647;
const SPANS = [1, 5_000, 30_000];
const TOPICS = [Object.values(EVENT_TOPICS).filter(topic => topic !== "0")];

function redact(value) {
  return String(value || "Unknown RPC error")
    .replace(/https?:\/\/[^\s]+/gi, "[rpc-endpoint-redacted]")
    .replace(/[?&](?:key|token|apikey|api_key)=[^&\s]+/gi, "[credential-redacted]")
    .slice(0, 240);
}

function configuredEndpoints(env) {
  const values = [
    ...(String(env.SOLIDRPC_BSC_RPC_URL || "").trim()
      ? [{ url: String(env.SOLIDRPC_BSC_RPC_URL).trim(), source: "SOLIDRPC_BSC_RPC_URL", sourceIndex: 0 }]
      : []),
    ...(String(env.BSC_RPC_URL || "").trim()
      ? [{ url: String(env.BSC_RPC_URL).trim(), source: "BSC_RPC_URL", sourceIndex: 0 }]
      : []),
    ...String(env.BSC_RPC_URLS || "").split(",").map(value => value.trim()).filter(Boolean)
      .map((url, index) => ({ url, source: "BSC_RPC_URLS", sourceIndex: index })),
    ...(String(env.TRIPORT_BSC_RPC_URL || "").trim()
      ? [{ url: String(env.TRIPORT_BSC_RPC_URL).trim(), source: "TRIPORT_BSC_RPC_URL", sourceIndex: 0 }]
      : [])
  ];
  const seen = new Set();
  return values.filter(item => {
    if (seen.has(item.url)) return false;
    seen.add(item.url);
    return true;
  }).slice(0, 6);
}

async function rpcCall(fetchImpl, endpoint, method, params) {
  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(12_000)
  });
  const body = await response.text();
  let payload;
  try {
    payload = JSON.parse(body);
  } catch {
    throw new Error(method + " returned non-JSON HTTP " + response.status);
  }
  if (!response.ok) throw new Error(method + " HTTP " + response.status + ": " + body.slice(0, 180));
  if (payload?.error) {
    throw new Error(method + " RPC " + payload.error.code + ": " + String(payload.error.message || "").slice(0, 180));
  }
  if (payload?.result === undefined) throw new Error(method + " response has no result");
  return payload.result;
}

export async function runArchiveRpcRangeDiagnostic(env, {
  fetchImpl = fetch,
  historicalEventBlock = HISTORICAL_EVENT_BLOCK
} = {}) {
  const endpoints = configuredEndpoints(env);
  if (!endpoints.length) throw new Error("No BSC_RPC_URLS or BSC_RPC_URL endpoint is configured");
  let marketAddresses = [MARKET];
  if (env.DB) {
    const marketRows = await env.DB.prepare(
      "SELECT address FROM indexed_markets ORDER BY address LIMIT 10"
    ).all();
    marketAddresses = (marketRows.results || [])
      .map(row => String(row.address || "").toLowerCase())
      .filter(address => /^0x[0-9a-f]{40}$/.test(address));
    if (!marketAddresses.length) {
      throw new Error("No valid indexed market addresses are available for the multi-market RPC diagnostic");
    }
  }
  const addressFilter = marketAddresses.length === 1 ? marketAddresses[0] : marketAddresses;
  const results = [];

  for (let endpointIndex = 0; endpointIndex < endpoints.length; endpointIndex++) {
    const endpoint = endpoints[endpointIndex];
    const item = {
      endpointIndex,
      source: endpoint.source,
      sourceIndex: endpoint.sourceIndex,
      chainId: null,
      probes: []
    };
    try {
      const chainId = BigInt(await rpcCall(fetchImpl, endpoint.url, "eth_chainId", []));
      item.chainId = Number(chainId);
      if (chainId !== 56n) {
        item.status = "wrong_chain";
        results.push(item);
        continue;
      }

      for (const span of SPANS) {
        const fromBlock = Math.max(2_472_670, historicalEventBlock - span + 1);
        const startedAt = Date.now();
        try {
          const logs = await rpcCall(fetchImpl, endpoint.url, "eth_getLogs", [{
            address: addressFilter,
            fromBlock: "0x" + fromBlock.toString(16),
            toBlock: "0x" + historicalEventBlock.toString(16),
            topics: TOPICS
          }]);
          if (!Array.isArray(logs)) throw new Error("eth_getLogs returned a non-array result");
          item.probes.push({
            spanRequested: span,
            fromBlock,
            toBlock: historicalEventBlock,
            status: "success",
            logCount: logs.length,
            elapsedMs: Date.now() - startedAt
          });
        } catch (error) {
          item.probes.push({
            spanRequested: span,
            fromBlock,
            toBlock: historicalEventBlock,
            status: "error",
            message: redact(error?.message || error),
            elapsedMs: Date.now() - startedAt
          });
          break;
        }
      }
      item.status = item.probes.every(probe => probe.status === "success") ? "probes_completed" : "probe_failed";
    } catch (error) {
      item.status = "endpoint_failed";
      item.message = redact(error?.message || error);
    }
    results.push(item);
  }

  return {
    mode: "read-only-configured-bnb-rpc-historical-range-diagnostic",
    chainId: 56,
    historicalEventBlock,
    marketCount: marketAddresses.length,
    spans: SPANS,
    endpointsTested: results.length,
    results,
    execution: "disabled",
    persistence: "none",
    note: "Tests configured endpoint aliases only. Endpoint URLs and credentials are never returned. This diagnostic does not write D1, submit transactions, or prove complete historical coverage."
  };
}
