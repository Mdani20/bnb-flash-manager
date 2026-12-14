const WORKER = process.env.WORKER_URL || "https://purple-resonance-8bf6.mohsendani20.workers.dev";
const UNITROLLER = "0xfd36e2c2a6789db23113685031d7f16329158384";
const MAX_DISPLAY = 1e15;

async function getJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error(url.split("?")[0] + " HTTP " + response.status);
  return response.json();
}

const [health, db, marketPage] = await Promise.all([
  getJson(WORKER + "/health"),
  getJson(WORKER + "/db-status"),
  getJson(WORKER + "/markets?limit=100&page=0")
]);

if (health.status !== "ok") throw new Error("Live Worker health check failed");
if (db.status !== "ok" || db.database !== "connected") throw new Error("Live D1 connection check failed");
if (marketPage.status !== "success" || !Array.isArray(marketPage.markets)) {
  throw new Error("Live market API returned an invalid response");
}
if (Number(marketPage.total) !== marketPage.markets.length) {
  throw new Error("The first 100-market page did not contain the full stored market registry");
}

const rows = marketPage.markets;
const addresses = new Set();
const invalidRows = [];
let unknownSymbols = 0;
let zeroMetricRows = 0;
for (const row of rows) {
  const address = String(row.address || "").toLowerCase();
  if (!/^0x[a-f0-9]{40}$/.test(address) || addresses.has(address)) {
    invalidRows.push({ address, issue: "invalid_or_duplicate_address" });
  }
  addresses.add(address);
  if (!row.symbol || String(row.symbol).toUpperCase() === "UNKNOWN") unknownSymbols++;
  if (row.dataQuality === "invalid") {
    invalidRows.push({ address, issue: "worker_marked_invalid", reason: row.dataQualityReason || null });
  }

  const fields = {
    totalBorrows: Number(row.totalBorrows),
    totalSupplyUnderlying: Number(row.totalSupplyUnderlying),
    liquidity: Number(row.liquidity)
  };
  for (const [field, value] of Object.entries(fields)) {
    if (!Number.isFinite(value) || value < 0 || value > MAX_DISPLAY) {
      invalidRows.push({ address, issue: "invalid_" + field, value: String(row[field]) });
    }
  }
  const metricsPresent = row.totalBorrows !== null && row.totalBorrows !== undefined &&
    row.totalSupplyUnderlying !== null && row.totalSupplyUnderlying !== undefined &&
    row.liquidity !== null && row.liquidity !== undefined;
  if (metricsPresent && fields.totalBorrows === 0 &&
      fields.totalSupplyUnderlying === 0 && fields.liquidity === 0) {
    zeroMetricRows++;
  }
}

const apiResponse = await getJson("https://api.venus.io/markets?chainId=56&limit=100&page=0");
const apiRows = Array.isArray(apiResponse) ? apiResponse : apiResponse.result;
if (!Array.isArray(apiRows)) throw new Error("Venus API market registry response is invalid");
const core = apiRows.filter(m =>
  /^0x[a-fA-F0-9]{40}$/.test(m.address || "") &&
  String(m.chainId ?? "56") === "56" &&
  String(m.poolComptrollerAddress || "").toLowerCase() === UNITROLLER &&
  m.isListed !== false
);
const coreAddresses = new Set(core.map(m => m.address.toLowerCase()));
const missingFromD1 = [...coreAddresses].filter(address => !addresses.has(address));
const notInCurrentApi = [...addresses].filter(address => !coreAddresses.has(address));
const unknownCoreRows = rows.filter(row =>
  coreAddresses.has(String(row.address || "").toLowerCase()) &&
  (!row.symbol || String(row.symbol).toUpperCase() === "UNKNOWN")
);
const zeroCoreRows = rows.filter(row => {
  const address = String(row.address || "").toLowerCase();
  return coreAddresses.has(address) &&
    row.totalBorrows !== null && row.totalBorrows !== undefined &&
    row.totalSupplyUnderlying !== null && row.totalSupplyUnderlying !== undefined &&
    row.liquidity !== null && row.liquidity !== undefined &&
    Number(row.totalBorrows) === 0 &&
    Number(row.totalSupplyUnderlying) === 0 &&
    Number(row.liquidity) === 0;
});
const invalidMarketAddresses = [...new Set(invalidRows.map(row => row.address))];

const report = {
  status: invalidRows.length ? "data_quality_failed" : "read_only_audit_passed",
  worker: health,
  database: db,
  storedMarketCount: rows.length,
  currentVenusCoreListedCount: coreAddresses.size,
  unknownSymbolRows: unknownSymbols,
  allZeroMetricRows: zeroMetricRows,
  invalidMetricIssues: invalidRows.length,
  invalidMarketCount: invalidMarketAddresses.length,
  invalidMarketAddresses,
  unknownCurrentCoreMarketCount: unknownCoreRows.length,
  zeroCurrentCoreMarketCount: zeroCoreRows.length,
  missingCurrentCoreMarketsFromD1: missingFromD1,
  storedMarketsNotInCurrentCoreApi: notInCurrentApi,
  unverifiedRows: rows.filter(row => row.dataQuality === "unverified").length,
  legacyUnverifiedRows: rows.filter(row => row.dataQuality === "legacy_unverified").length,
  unknownSamples: rows.filter(row => !row.symbol || String(row.symbol).toUpperCase() === "UNKNOWN").slice(0, 10).map(row => row.address),
  zeroMetricSamples: rows.filter(row => Number(row.totalBorrows) === 0 && Number(row.totalSupplyUnderlying) === 0 && Number(row.liquidity) === 0).slice(0, 10).map(row => row.address),
  invalidSamples: invalidRows.slice(0, 10),
  note: "Read-only audit only. Extra D1 rows are reported, never deleted. This check does not prove borrower-indexing coverage."
};
console.log(JSON.stringify(report, null, 2));
const hasDataQualityIssues = invalidMarketAddresses.length > 0 ||
  missingFromD1.length > 0 || unknownCoreRows.length > 0;
if (hasDataQualityIssues && process.env.STRICT_AUDIT === "1") process.exitCode = 2;
