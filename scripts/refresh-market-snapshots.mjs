const workerUrl = process.env.WORKER_URL || "https://purple-resonance-8bf6.mohsendani20.workers.dev";
const token = process.env.INGEST_TOKEN;
const confirmation = process.env.CONFIRM_PRODUCTION_REFRESH;

if (confirmation !== "REFRESH_MARKETS") {
  throw new Error("Production refresh blocked: confirmation input must be REFRESH_MARKETS");
}
if (!token) throw new Error("GitHub Actions secret INGEST_TOKEN is not configured");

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

const summary = {
  status: failed === 0 && processed === total ? "refresh_complete" : "refresh_incomplete",
  total_markets: total,
  processed,
  updated,
  failed,
  failures: failureRows
};
console.log(JSON.stringify(summary, null, 2));
if (failed > 0 || processed !== total) process.exitCode = 2;
