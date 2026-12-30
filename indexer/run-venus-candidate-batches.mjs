import { readFile, writeFile, mkdir } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";

const inputPath = process.argv[2];
const outputPath = process.argv[3] || "artifacts/venus-candidate-refresh.json";
if (!inputPath) throw new Error("Usage: node indexer/run-venus-candidate-batches.mjs <all-candidates.json> [output.json]");

const candidates = JSON.parse(await readFile(resolve(inputPath), "utf8"));
if (!Array.isArray(candidates) || candidates.length < 1 ||
    candidates.some(address => typeof address !== "string" || !/^0x[a-fA-F0-9]{40}$/.test(address))) {
  throw new Error("Complete historical candidate list is invalid; refusing partial or fallback scan.");
}
const unique = [...new Set(candidates.map(address => address.toLowerCase()))];
if (unique.length !== candidates.length) throw new Error("Historical candidate list contains duplicates.");
const batchSize = 50;
const reports = [];
let pinnedBlock = null;

for (let offset = 0; offset < unique.length; offset += batchSize) {
  const batch = unique.slice(offset, offset + batchSize);
  const env = {
    ...process.env,
    VENUS_CANDIDATES_JSON: JSON.stringify(batch),
    VENUS_DEEP_CANDIDATE_COUNT: "50"
  };
  if (pinnedBlock !== null) env.VENUS_EVALUATION_BLOCK = String(pinnedBlock);
  const child = spawnSync(process.execPath, [
    "--experimental-default-type=module",
    "indexer/live-verify-shortfall-candidates.mjs"
  ], { env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (child.error) throw child.error;
  if (child.status !== 0) {
    throw new Error("Candidate batch " + (reports.length + 1) + " failed: " +
      String(child.stderr || child.stdout || "unknown child process error").slice(-4000));
  }
  let report;
  try { report = JSON.parse(child.stdout); }
  catch { throw new Error("Candidate batch " + (reports.length + 1) + " returned invalid JSON"); }
  if (report.chainId !== 56 || report.inputCandidateCount !== batch.length ||
      report.uniqueCandidateCount !== batch.length || report.scanned + report.errors !== batch.length) {
    throw new Error("Candidate batch " + (reports.length + 1) + " count or chain mismatch.");
  }
  if (pinnedBlock === null) pinnedBlock = report.evaluatedAtBlock;
  if (report.evaluatedAtBlock !== pinnedBlock) throw new Error("Candidate batches were not evaluated at one pinned block.");
  reports.push(report);
  process.stdout.write("Completed batch " + reports.length + ": " +
    Math.min(offset + batchSize, unique.length) + "/" + unique.length +
    " accounts at block " + pinnedBlock + "\n");
}

const sum = key => reports.reduce((total, report) => total + Number(report[key] || 0), 0);
const mergedErrors = {};
for (const report of reports) for (const [key, count] of Object.entries(report.rpcErrorCounts || {})) {
  mergedErrors[key] = (mergedErrors[key] || 0) + Number(count || 0);
}
const aggregate = {
  status: sum("errors") === 0 ? "live_scan_complete" : "live_scan_partial",
  chainId: 56,
  latestBlock: reports[0].latestBlock,
  evaluatedAtBlock: pinnedBlock,
  confirmationOffset: reports[0].confirmationOffset,
  rpcEndpoints: [...new Set(reports.flatMap(report => report.rpcEndpoints || []))],
  rpcFallbackEvents: sum("rpcFallbackEvents"),
  rpcFallbackSuccesses: sum("rpcFallbackSuccesses"),
  rpcEndpointErrors: sum("rpcEndpointErrors"),
  rpcCallReverts: sum("rpcCallReverts"),
  rpcRateLimitRetries: sum("rpcRateLimitRetries"),
  rpcErrorCounts: mergedErrors,
  inputCandidateCount: sum("inputCandidateCount"),
  uniqueCandidateCount: sum("uniqueCandidateCount"),
  scanned: sum("scanned"),
  errors: sum("errors"),
  accountsWithDebt: sum("accountsWithDebt"),
  accountsWithCollateral: sum("accountsWithCollateral"),
  shortfallAccounts: sum("shortfallAccounts"),
  oraclePriceBlockTag: reports.every(report => report.oraclePriceBlockTag === reports[0].oraclePriceBlockTag)
    ? reports[0].oraclePriceBlockTag : null,
  oraclePriceError: reports.filter(report => report.oraclePriceError).map(report => report.oraclePriceError).join("; ") || null,
  shortfallCandidates: reports.flatMap(report => report.shortfallCandidates || []),
  scanErrors: reports.flatMap(report => report.scanErrors || []),
  reconciledShortfallAccounts: sum("reconciledShortfallAccounts"),
  deepCandidateScreens: reports.flatMap(report => report.deepCandidateScreens || []),
  deepCandidateLimit: sum("deepCandidateLimit"),
  batchCount: reports.length,
  batchSize,
  limitations: [...new Set(reports.flatMap(report => report.limitations || []))].concat([
    "All unique event-derived historical accounts were processed in bounded batches.",
    "Every batch used the same confirmed BNB evaluation block.",
    "A scan error remains explicit and blocks a complete-scan status."
  ])
};
if (aggregate.inputCandidateCount !== unique.length || aggregate.uniqueCandidateCount !== unique.length ||
    aggregate.scanned + aggregate.errors !== unique.length) {
  throw new Error("Aggregate candidate accounting mismatch; refusing to publish a complete report.");
}
await mkdir(dirname(resolve(outputPath)), { recursive: true });
await writeFile(resolve(outputPath), JSON.stringify(aggregate, null, 2) + "\n");
process.stdout.write(JSON.stringify({
  status: aggregate.status,
  evaluatedAtBlock: aggregate.evaluatedAtBlock,
  uniqueHistoricalAccounts: unique.length,
  scanned: aggregate.scanned,
  errors: aggregate.errors,
  shortfallAccounts: aggregate.shortfallAccounts,
  reconciledShortfallAccounts: aggregate.reconciledShortfallAccounts,
  deepCandidateScreens: aggregate.deepCandidateScreens.length,
  batchCount: aggregate.batchCount,
  output: outputPath
}, null, 2) + "\n");
