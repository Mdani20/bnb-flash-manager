import { readFile, writeFile, mkdir, appendFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { EVENT_TOPICS } from "./vtoken-events.js";
import { terminalProviderStopReason } from "./rpc-provider-errors.mjs";

const RANGE_SPANS = [1, 5, 10, 100, 500, 2000, 10000, 50000];
const hex = n => "0x" + n.toString(16);

export function normalizeRpcEndpoints(env = {}) {
  // Probe the explicitly configured NodeReal archive endpoint first.
  // Secondary providers are fallback candidates only after NodeReal is measured.
  const values = [
    env.BSC_ARCHIVE_RPC_URL,
    env.BSC_ARCHIVE_RPC_URLS,
    env.PUBLICNODE_BSC_RPC_URL,
    env.BSC_RPC_URLS,
    // Public BNB archive candidate; accept it only if the pinned historical probe succeeds.
    "https://rpc-bnb.blockmachine.io"
  ];
  const seen = new Set();
  const endpoints = [];
  for (const value of values) {
    for (const candidate of String(value || "").split(",")) {
      const endpoint = candidate.trim();
      if (!endpoint || seen.has(endpoint)) continue;
      seen.add(endpoint);
      endpoints.push(endpoint);
    }
  }
  return endpoints;
}

export function selectBestProvider(results) {
  return results
    .filter(result => Number.isSafeInteger(result.maxSuccessfulSpan) && result.maxSuccessfulSpan > 0)
    .sort((a, b) =>
      b.maxSuccessfulSpan - a.maxSuccessfulSpan ||
      a.averageSuccessfulElapsedMs - b.averageSuccessfulElapsedMs ||
      a.providerIndex - b.providerIndex
    )[0] || null;
}

async function jsonRpc(endpoint, method, params) {
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(20000)
  });
  const text = await response.text();
  let payload = null;
  try { payload = JSON.parse(text); } catch {}
  if (!response.ok) throw new Error(method + " HTTP " + response.status + ": " + text.replace(/\s+/g, " ").slice(0, 180));
  if (payload?.error) throw new Error(method + " RPC " + payload.error.code + ": " + String(payload.error.message || "").slice(0, 180));
  return payload?.result;
}

async function probe(rpc, market, span, safeBlock) {
  const fromBlock = market.deploymentBlock;
  const toBlock = Math.min(safeBlock, fromBlock + span - 1);
  const spanCovered = toBlock - fromBlock + 1;
  const started = Date.now();
  try {
    const logs = await rpc("eth_getLogs", [{
      address: market.address,
      fromBlock: hex(fromBlock),
      toBlock: hex(toBlock),
      topics: [Object.values(EVENT_TOPICS)]
    }]);
    if (!Array.isArray(logs)) throw new Error("eth_getLogs returned a non-array result");
    return { spanRequested: span, spanCovered, fromBlock, toBlock, status: "success", logCount: logs.length, elapsedMs: Date.now() - started };
  } catch (error) {
    const message = String(error?.message || error);
    const http = message.match(/HTTP (\d{3})/);
    return {
      spanRequested: span, spanCovered, fromBlock, toBlock,
      status: "error", httpStatus: http ? Number(http[1]) : null,
      detail: message.slice(0, 240), elapsedMs: Date.now() - started
    };
  }
}

export async function runRangeDiagnostic({
  endpoints, manifest, rpcImpl = jsonRpc, spans = RANGE_SPANS,
  githubEnvPath = process.env.GITHUB_ENV, outputPath = null
}) {
  if (!Array.isArray(endpoints) || endpoints.length === 0) throw new Error("At least one RPC endpoint is required");
  if (manifest?.status !== "verified" || manifest?.chainId !== 56 ||
      !Number.isSafeInteger(manifest.pinnedBlock) || !Array.isArray(manifest.markets) || !manifest.markets.length) {
    throw new Error("A verified BNB market deployment manifest is required");
  }
  const market = manifest.markets[0];
  if (!/^0x[a-fA-F0-9]{40}$/.test(market.address) || !Number.isSafeInteger(market.deploymentBlock)) {
    throw new Error("First manifest market is invalid");
  }

  let probeRequests = 0;
  const providers = [];
  for (let providerIndex = 0; providerIndex < endpoints.length; providerIndex++) {
    const endpoint = endpoints[providerIndex];
    const rpc = async (method, params) => {
      probeRequests++;
      return rpcImpl(endpoint, method, params);
    };
    const result = {
      providerIndex, chainId: null, status: "unverified",
      maxSuccessfulSpan: 0, averageSuccessfulElapsedMs: Number.POSITIVE_INFINITY,
      probes: [], stopReason: null
    };
    try {
      result.chainId = Number(BigInt(await rpc("eth_chainId", [])));
      if (result.chainId !== 56) {
        result.status = "wrong_chain";
        result.stopReason = "endpoint is not BNB Chain";
        providers.push(result);
        continue;
      }
      result.status = "verified";
      for (const span of spans) {
        const outcome = await probe(rpc, market, span, manifest.pinnedBlock);
        result.probes.push(outcome);
        if (outcome.status === "success") {
          result.maxSuccessfulSpan = outcome.spanCovered;
        } else {
          result.stopReason = terminalProviderStopReason(outcome.httpStatus, outcome.detail) ||
            "provider rejected the probe; larger probes skipped";
          break;
        }
      }
      const successful = result.probes.filter(item => item.status === "success");
      result.averageSuccessfulElapsedMs = successful.length
        ? successful.reduce((sum, item) => sum + item.elapsedMs, 0) / successful.length
        : Number.POSITIVE_INFINITY;
      if (result.maxSuccessfulSpan === 0) result.status = "no_usable_log_range";
    } catch (error) {
      result.status = "unavailable";
      result.stopReason = String(error?.message || error).slice(0, 240);
    }
    providers.push(result);
  }

  const selected = selectBestProvider(providers);
  if (!selected) throw new Error("No configured endpoint passed the BNB historical log probe");
  const selectedEndpoint = endpoints[selected.providerIndex];
  const report = {
    mode: "bounded-multi-provider-read-only-eth_getLogs-diagnostic",
    chainId: 56,
    market: { address: market.address.toLowerCase(), symbol: market.symbol, deploymentBlock: market.deploymentBlock },
    pinnedBlock: manifest.pinnedBlock,
    providers,
    selectedProviderIndex: selected.providerIndex,
    selectedChunkBlocks: selected.maxSuccessfulSpan,
    probeRequests,
    completeHistoricalCoverage: false,
    note: "This bounded probe measures provider range acceptance at the first verified market deployment boundary. It does not prove complete archive coverage or event coverage for all markets."
  };

  if (outputPath) {
    const target = resolve(outputPath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, JSON.stringify(report, null, 2) + "\n");
  }
  if (githubEnvPath) {
    const safeEndpoint = String(selectedEndpoint).replace(/\r|\n/g, "");
    await appendFile(githubEnvPath,
      "BSC_RPC_URL=" + safeEndpoint + "\n" +
      "BSC_RPC_PREVIOUS_REQUESTS=" + probeRequests + "\n" +
      "SELECTED_CHUNK_BLOCKS=" + selected.maxSuccessfulSpan + "\n"
    );
  }
  return report;
}

async function main() {
  const manifestPath = process.argv[2] || ".cache/venus-historical-backfill/manifest.json";
  const outputPath = process.argv[3] || ".cache/venus-historical-backfill/rpc-range-diagnostic.json";
  const endpoints = normalizeRpcEndpoints(process.env);
  if (!endpoints.length) throw new Error("Set BSC_ARCHIVE_RPC_URL, BSC_ARCHIVE_RPC_URLS or PUBLICNODE_BSC_RPC_URL");
  const manifest = JSON.parse(await readFile(resolve(manifestPath), "utf8"));
  const report = await runRangeDiagnostic({ endpoints, manifest, outputPath });
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
}

if (process.argv[1] && import.meta.url === new URL("file://" + resolve(process.argv[1])).href) {
  main().catch(error => { process.stderr.write(String(error?.stack || error) + "\n"); process.exitCode = 1; });
}
