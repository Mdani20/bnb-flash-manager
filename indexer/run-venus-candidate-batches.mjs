import { createHash } from "node:crypto";
import { readFile, writeFile, mkdir, access } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { dirname, resolve } from "node:path";

const inputPath = process.argv[2];
const outputPath = process.argv[3] || "artifacts/venus-candidate-refresh.json";
const checkpointPath = process.argv[4] || "artifacts/candidate-scan-checkpoint.json";
if (!inputPath) throw new Error("Usage: node indexer/run-venus-candidate-batches.mjs <all-candidates.json> [output.json] [checkpoint.json]");

const candidates = JSON.parse(await readFile(resolve(inputPath), "utf8"));
if (!Array.isArray(candidates) || candidates.length < 1 ||
    candidates.some(address => typeof address !== "string" || !/^0x[a-fA-F0-9]{40}$/.test(address))) {
  throw new Error("Complete historical candidate list is invalid; refusing partial or fallback scan.");
}
const unique = [...new Set(candidates.map(address => address.toLowerCase()))];
if (unique.length !== candidates.length) throw new Error("Historical candidate list contains duplicates.");
const batchSize = 50;
const inputHash = createHash("sha256").update(unique.join("\n")).digest("hex");
const batchDir = resolve("artifacts/candidate-batches");
await mkdir(batchDir, { recursive: true });

let checkpoint = {
  schemaVersion: 1, inputHash, inputCandidateCount: unique.length, batchSize,
  pinnedBlock: null, completedBatchCount: 0, completedAccountCount: 0
};
try {
  checkpoint = JSON.parse(await readFile(resolve(checkpointPath), "utf8"));
  if (checkpoint.schemaVersion !== 1 || checkpoint.inputHash !== inputHash ||
      checkpoint.inputCandidateCount !== unique.length || checkpoint.batchSize !== batchSize ||
      !Number.isSafeInteger(checkpoint.completedBatchCount) || checkpoint.completedBatchCount < 0 ||
      checkpoint.completedBatchCount > Math.ceil(unique.length / batchSize) ||
      !Number.isSafeInteger(checkpoint.completedAccountCount) || checkpoint.completedAccountCount < 0 ||
      checkpoint.completedAccountCount > unique.length ||
      (checkpoint.completedBatchCount > 0 && !Number.isSafeInteger(checkpoint.pinnedBlock))) {
    throw new Error("Checkpoint does not match this exact candidate set or has invalid progress.");
  }
} catch (error) {
  if (error.code !== "ENOENT") throw error;
}
const totalBatches = Math.ceil(unique.length / batchSize);
const maxBatchesPerRun = Number(process.env.VENUS_MAX_BATCHES_PER_RUN || 700);
if (!Number.isSafeInteger(maxBatchesPerRun) || maxBatchesPerRun < 1) throw new Error("VENUS_MAX_BATCHES_PER_RUN must be a positive integer.");
const completedBatchIndices = new Set();
let completedAccountCount = 0;
for (let batchIndex = 0; batchIndex < totalBatches; batchIndex++) {
  const expectedCount = unique.slice(batchIndex * batchSize, (batchIndex + 1) * batchSize).length;
  const batchFile = resolve(batchDir, "batch-" + String(batchIndex + 1).padStart(6, "0") + ".json");
  try {
    const report = JSON.parse(await readFile(batchFile, "utf8"));
    if (report.chainId !== 56 || report.inputCandidateCount !== expectedCount ||
        report.uniqueCandidateCount !== expectedCount || report.scanned + report.errors !== expectedCount ||
        !Number.isSafeInteger(report.evaluatedAtBlock) ||
        (checkpoint.pinnedBlock !== null && report.evaluatedAtBlock !== checkpoint.pinnedBlock)) {
      throw new Error("Existing candidate batch " + (batchIndex + 1) + " has invalid accounting or block metadata.");
    }
    if (report.status === "live_scan_complete" && report.scanned === expectedCount && report.errors === 0) {
      completedBatchIndices.add(batchIndex);
      completedAccountCount += expectedCount;
    }
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
}
checkpoint.completedBatchCount = completedBatchIndices.size;
checkpoint.completedAccountCount = completedAccountCount;
const atomicWrite = async (path, value) => {
  const target = resolve(path);
  await mkdir(dirname(target), { recursive: true });
  const temp = target + ".tmp";
  await writeFile(temp, JSON.stringify(value, null, 2) + "\n");
  const { rename } = await import("node:fs/promises");
  await rename(temp, target);
};
await atomicWrite(checkpointPath, checkpoint);
let processedThisRun = 0;

for (let batchIndex = 0; batchIndex < totalBatches; batchIndex++) {
  if (completedBatchIndices.has(batchIndex)) continue;
  const offset = batchIndex * batchSize;
  const batch = unique.slice(offset, offset + batchSize);
  const env = {
    ...process.env,
    VENUS_CANDIDATES_JSON: JSON.stringify(batch),
    VENUS_DEEP_CANDIDATE_COUNT: "50"
  };
  if (checkpoint.pinnedBlock !== null) env.VENUS_EVALUATION_BLOCK = String(checkpoint.pinnedBlock);
  const child = spawnSync(process.execPath, [
    "--experimental-default-type=module",
    "indexer/live-verify-shortfall-candidates.mjs"
  ], { env, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (child.error) throw child.error;
  if (child.status !== 0) {
    throw new Error("Candidate batch " + (batchIndex + 1) + " failed: " +
      String(child.stderr || child.stdout || "unknown child process error").slice(-4000));
  }
  let report;
  try { report = JSON.parse(child.stdout); }
  catch { throw new Error("Candidate batch " + (batchIndex + 1) + " returned invalid JSON"); }
  if (report.chainId !== 56 || report.inputCandidateCount !== batch.length ||
      report.uniqueCandidateCount !== batch.length || report.scanned + report.errors !== batch.length ||
      !Number.isSafeInteger(report.evaluatedAtBlock)) {
    throw new Error("Candidate batch " + (batchIndex + 1) + " count, chain or block mismatch.");
  }
  if (checkpoint.pinnedBlock === null) checkpoint.pinnedBlock = report.evaluatedAtBlock;
  if (report.evaluatedAtBlock !== checkpoint.pinnedBlock) throw new Error("Candidate batches were not evaluated at one pinned block.");

  const batchFile = resolve(batchDir, "batch-" + String(batchIndex + 1).padStart(6, "0") + ".json");
  await atomicWrite(batchFile, report);
  if (report.status !== "live_scan_complete" || report.scanned !== batch.length || report.errors !== 0) {
    process.stdout.write("Batch " + (batchIndex + 1) + " remains incomplete (" +
      report.scanned + " scanned, " + report.errors + " errors); it will be retried in a later segment.\n");
  } else {
    completedBatchIndices.add(batchIndex);
    completedAccountCount += batch.length;
  }
  checkpoint.completedBatchCount = completedBatchIndices.size;
  checkpoint.completedAccountCount = completedAccountCount;
  await atomicWrite(checkpointPath, checkpoint);
  processedThisRun++;
  process.stdout.write("Processed batch " + (batchIndex + 1) + "/" + totalBatches + "; " +
    checkpoint.completedBatchCount + "/" + totalBatches + " batches fully successful, " +
    checkpoint.completedAccountCount + "/" + unique.length + " accounts complete at block " +
    checkpoint.pinnedBlock + "\n");
  if (processedThisRun >= maxBatchesPerRun) break;
}

if (checkpoint.completedBatchCount < totalBatches) {
  process.stdout.write(JSON.stringify({
    status: "segment_checkpoint_saved",
    complete: false,
    completedBatchCount: checkpoint.completedBatchCount,
    totalBatches,
    completedAccountCount: checkpoint.completedAccountCount,
    totalAccounts: unique.length,
    pinnedBlock: checkpoint.pinnedBlock
  }) + "\n");
  process.exit(0);
}

const reports = [];
for (let batchIndex = 0; batchIndex < totalBatches; batchIndex++) {
  reports.push(JSON.parse(await readFile(resolve(batchDir,
    "batch-" + String(batchIndex + 1).padStart(6, "0") + ".json"), "utf8")));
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
  evaluatedAtBlock: checkpoint.pinnedBlock,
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
    aggregate.scanned + aggregate.errors !== unique.length || checkpoint.completedBatchCount !== totalBatches) {
  throw new Error("Aggregate candidate accounting mismatch; refusing to publish a complete report.");
}
await atomicWrite(outputPath, aggregate);
process.stdout.write(JSON.stringify({
  status: aggregate.status, evaluatedAtBlock: aggregate.evaluatedAtBlock,
  uniqueHistoricalAccounts: unique.length, scanned: aggregate.scanned, errors: aggregate.errors,
  shortfallAccounts: aggregate.shortfallAccounts,
  reconciledShortfallAccounts: aggregate.reconciledShortfallAccounts,
  deepCandidateScreens: aggregate.deepCandidateScreens.length,
  batchCount: aggregate.batchCount, output: outputPath
}, null, 2) + "\n");
