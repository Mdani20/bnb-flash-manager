const workerUrl = process.env.WORKER_URL || "https://purple-resonance-8bf6.mohsendani20.workers.dev";
const token = process.env.INGEST_TOKEN;
const confirmation = process.env.CONFIRM_PRODUCTION_REFRESH;

if (confirmation !== "REFRESH_MARKETS") {
  throw new Error("Production refresh blocked: confirmation input must be REFRESH_MARKETS");
}
if (!token) throw new Error("GitHub Actions secret INGEST_TOKEN is not configured");

// Verify the patched Worker is live before the first write. This prevents
// accidentally refreshing D1 with the old decoder or unpinned read path.
const [healthResponse, dbResponse, marketResponse] = await Promise.all([
  fetch(workerUrl + "/health", { signal: AbortSignal.timeout(15000) }),
  fetch(workerUrl + "/db-status", { signal: AbortSignal.timeout(15000) }),
  fetch(workerUrl + "/markets?limit=1&page=0", { signal: AbortSignal.timeout(15000) })
]);
if (!healthResponse.ok || !dbResponse.ok || !marketResponse.ok) {
  throw new Error("Production Worker preflight failed; no D1 writes attempted");
}
const health = await healthResponse.json();
const db = await dbResponse.json();
const marketPreflight = await marketResponse.json();
if (health.status !== "ok" || db.status !== "ok" || db.database !== "connected") {
  throw new Error("Worker health or D1 connection is not ready; no D1 writes attempted");
}
if (!Array.isArray(marketPreflight.markets) ||
    !marketPreflight.data_quality ||
    !marketPreflight.markets[0] ||
    !Object.prototype.hasOwnProperty.call(marketPreflight.markets[0], "dataQuality")) {
  throw new Error("Patched market-quality API is not deployed; no D1 writes attempted");
}

const venusApi = await fetch("https://api.venus.io/markets?chainId=56&limit=100&page=0", {
  signal: AbortSignal.timeout(20000)
});
if (!venusApi.ok) throw new Error("Venus API HTTP " + venusApi.status);
const venusPayload = await venusApi.json();
const venusRows = Array.isArray(venusPayload) ? venusPayload : venusPayload.result;
if (!Array.isArray(venusRows)) throw new Error("Venus API returned an invalid market registry");
const unitroller = "0xfd36e2c2a6789db23113685031d7f16329158384";
const coreAddresses = new Set(venusRows.filter(m =>
  /^0x[a-fA-F0-9]{40}$/.test(m.address || "") &&
  String(m.chainId ?? "56") === "56" &&
  String(m.poolComptrollerAddress || "").toLowerCase() === unitroller &&
  m.isListed !== false
).map(m => m.address.toLowerCase()));

const pageSize = 5;
let offset = 0;
let total = null;
let processed = 0;
let updated = 0;
let failed = 0;
const failureRows = [];

while (total === null || offset < total) {
  const url = workerUrl + "/refresh-markets?offset=" + offset + "&limit=" + pageSize;
  const response = await fetch(url, {
    method: "POST",
    headers: { Authorization: "Bearer " + token },
    signal: AbortSignal.timeout(60000)
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error("Refresh request failed at offset " + offset + " (HTTP " + response.status + "): " + (body.error || body.message || "unknown error"));
  if (body.status === "error") throw new Error("Refresh endpoint error at offset " + offset + ": " + (body.details || body.message || "unknown error"));
  if (total === null) total = Number(body.total_markets);
  if (!Number.isSafeInteger(total) || total < 0) throw new Error("Refresh endpoint returned invalid total_markets");
  if (Number(body.total_markets) !== total) throw new Error("Market registry size changed during the refresh run");
  if (!/^\d+$/.test(String(body.block_number || ""))) {
    throw new Error("Refresh endpoint did not return a pinned block number");
  }

  processed = Number(body.processed_until ?? processed);
  updated += Number(body.markets_updated || 0);
  failed += Number(body.markets_failed || 0);
  if (Array.isArray(body.failures)) failureRows.push(...body.failures.map(item => ({
    address: item.address,
    reason: item.reason || item.error || item.message || "unknown refresh error"
  })));

  console.log(JSON.stringify({
    offset,
    processed_until: processed,
    markets_updated: Number(body.markets_updated || 0),
    markets_failed: Number(body.markets_failed || 0),
    block_number: body.block_number ?? null,
    next_offset: body.next_offset
  }));

  if (body.next_offset === null || body.status === "complete") break;
  const next = Number(body.next_offset);
  if (!Number.isSafeInteger(next) || next <= offset || next > total) {
    throw new Error("Refresh endpoint returned an invalid next_offset");
  }
  offset = next;
}

const coreFailures = failureRows.filter(item =>
  coreAddresses.has(String(item.address || "").toLowerCase())
);
const nonCoreFailures = failureRows.filter(item =>
  !coreAddresses.has(String(item.address || "").toLowerCase())
);
const summary = {
  status: coreFailures.length === 0 && processed === total ? "refresh_complete" : "refresh_incomplete",
  total_markets: total,
  currentVenusCoreListedCount: coreAddresses.size,
  processed,
  updated,
  failed_total: failed,
  failed_current_core: coreFailures.length,
  failed_non_core_or_unlisted: nonCoreFailures.length,
  failures: failureRows
};
console.log(JSON.stringify(summary, null, 2));
if (coreFailures.length > 0 || processed !== total) process.exitCode = 2;
