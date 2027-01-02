import { readFile, writeFile, rename } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { mkdir } from "node:fs/promises";
import { createHash } from "node:crypto";
import { EVENT_TOPICS, validateVTokenEventLog, decodeVTokenEventAccounts } from "./vtoken-events.js";

const ADDRESS = /^0x[a-fA-F0-9]{40}$/;
const ZERO_CODE = /^0x0*$/i;
const TRANSIENT = /429|rate.?limit|too many requests|timeout|temporar|overload|ECONNRESET|fetch failed/i;
const RANGE_LIMIT = /HTTP 413|status(?: code)?\s*413|payload too large|request entity too large|range too large|block range|too many results|too many logs|logs count exceeds the limit|response size|query returned more than/i;

export function validateManifest(manifest) {
  if (manifest?.status !== "verified" || manifest?.chainId !== 56 ||
      !Number.isSafeInteger(manifest.pinnedBlock) || manifest.pinnedBlock < 1 ||
      !Array.isArray(manifest.markets) || !manifest.markets.length) {
    throw new Error("Manifest must be verified, declare chainId=56, a pinnedBlock, and a non-empty markets array");
  }
  if (manifest.marketsDiscovered !== undefined && manifest.marketsDiscovered !== manifest.markets.length) {
    throw new Error("Manifest marketsDiscovered count does not match its markets array");
  }
  const seen = new Set();
  return manifest.markets.map((item, index) => {
    const address = String(item?.address || "").toLowerCase();
    const deploymentBlock = item?.deploymentBlock;
    if (!ADDRESS.test(address) || !Number.isSafeInteger(deploymentBlock) ||
        deploymentBlock < 1 || deploymentBlock > manifest.pinnedBlock) {
      throw new Error("Invalid address or deploymentBlock at markets[" + index + "]");
    }
    if (seen.has(address)) throw new Error("Duplicate market address: " + address);
    seen.add(address);
    return { address, symbol: String(item.symbol || "unknown"), deploymentBlock };
  });
}

export async function jsonRpc(rpcUrl, method, params, fetchImpl = fetch) {
  const maxAttempts = 4;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    let response;
    try {
      response = await fetchImpl(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
      });
    } catch (error) {
      if (attempt === maxAttempts || !isTransientError(error)) throw error;
      await new Promise(resolve => setTimeout(resolve, 250 * (2 ** (attempt - 1))));
      continue;
    }
    if (!response.ok) {
      const status = response.status;
      let responseDetail = "";
      try {
        if (typeof response.text === "function") {
          responseDetail = (await response.text()).split(rpcUrl).join("[redacted-rpc-url]").slice(0, 512);
        }
      } catch { /* Preserve the HTTP status when the provider body is unavailable. */ }
      if ([429, 502, 503, 504].includes(status) && attempt < maxAttempts) {
        const retryAfter = Number(response.headers?.get?.("retry-after"));
        const delay = Number.isFinite(retryAfter) && retryAfter > 0
          ? Math.min(10000, retryAfter * 1000)
          : 250 * (2 ** (attempt - 1));
        await new Promise(resolve => setTimeout(resolve, delay));
        continue;
      }
      throw new Error("RPC HTTP " + status + (responseDetail ? ": " + responseDetail : ""));
    }
    const payload = await response.json();
    if (payload.error) throw new Error(payload.error.message || "RPC error");
    return payload.result;
  }
  throw new Error("RPC retry budget exhausted");
}

const hexBlock = value => "0x" + value.toString(16);

function checkpointChunkHash(chunk) {
  const payload = {
    market: chunk.market,
    fromBlock: chunk.fromBlock,
    toBlock: chunk.toBlock,
    complete: chunk.complete,
    logs: chunk.logs,
    uniqueCandidates: chunk.uniqueCandidates,
    candidates: chunk.candidates,
    malformedLogs: chunk.malformedLogs,
    rpcLogRequests: chunk.rpcLogRequests,
    rangeSplits: chunk.rangeSplits,
    transientFailures: chunk.transientFailures
  };
  // Preserve hashes for older checkpoints while binding the new optional topic-split metric.
  if (chunk.topicSplits !== undefined) payload.topicSplits = chunk.topicSplits;
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export async function verifyMarketDeployment(rpc, market) {
  const before = await rpc("eth_getCode", [market.address, hexBlock(market.deploymentBlock - 1)]);
  const at = await rpc("eth_getCode", [market.address, hexBlock(market.deploymentBlock)]);
  if (typeof before !== "string" || typeof at !== "string" || !ZERO_CODE.test(before) || ZERO_CODE.test(at)) {
    throw new Error("Deployment block could not be verified for " + market.address);
  }
  return { address: market.address, deploymentBlock: market.deploymentBlock, codePresentAtBlock: true, codeAbsentAtPreviousBlock: true };
}

function isRangeLimitError(error) {
  return RANGE_LIMIT.test(String(error?.message || error));
}

function isTransientError(error) {
  return TRANSIENT.test(String(error?.message || error));
}

async function getLogsAdaptive(rpc, market, fromBlock, toBlock, stats, depth = 0, topics = Object.values(EVENT_TOPICS)) {
  stats.rpcLogRequests++;
  try {
    const logs = await rpc("eth_getLogs", [{
      address: market.address,
      fromBlock: hexBlock(fromBlock),
      toBlock: hexBlock(toBlock),
      topics: [topics]
    }]);
    if (!Array.isArray(logs)) throw new Error("eth_getLogs returned a non-array result");
    return logs;
  } catch (error) {
    const adaptiveSplitError = isRangeLimitError(error) || /timeout/i.test(String(error?.message || error));
    if (adaptiveSplitError && fromBlock < toBlock && depth < 24) {
      stats.rangeSplits++;
      const middle = Math.floor((fromBlock + toBlock) / 2);
      const left = await getLogsAdaptive(rpc, market, fromBlock, middle, stats, depth + 1, topics);
      const right = await getLogsAdaptive(rpc, market, middle + 1, toBlock, stats, depth + 1, topics);
      return left.concat(right);
    }
    // A single busy block can still exceed provider limits when all event
    // signatures are OR-ed together. Split the topic set before failing closed.
    if (adaptiveSplitError && fromBlock === toBlock && topics.length > 1 && depth < 24) {
      stats.topicSplits++;
      const middle = Math.floor(topics.length / 2);
      const left = await getLogsAdaptive(rpc, market, fromBlock, toBlock, stats, depth + 1, topics.slice(0, middle));
      const right = await getLogsAdaptive(rpc, market, fromBlock, toBlock, stats, depth + 1, topics.slice(middle));
      return left.concat(right);
    }
    if (isTransientError(error)) stats.transientFailures++;
    if (isRangeLimitError(error)) {
      error.message = String(error.message || error) +
        "; unsplittable eth_getLogs query market=" + market.address +
        " range=" + fromBlock + "-" + toBlock + " topicCount=" + topics.length;
    }
    throw error;
  }
}

export async function scanMarketRange(rpc, market, fromBlock, toBlock, options = {}) {
  if (!Number.isSafeInteger(fromBlock) || !Number.isSafeInteger(toBlock) || fromBlock < market.deploymentBlock || toBlock < fromBlock) {
    throw new Error("Invalid scan range for " + market.address);
  }
  const stats = { rpcLogRequests: 0, rangeSplits: 0, topicSplits: 0, transientFailures: 0 };
  const logs = await getLogsAdaptive(rpc, market, fromBlock, toBlock, stats);
  const accounts = new Set();
  const seenLogs = new Set();
  let acceptedLogs = 0;
  let malformedLogs = 0;
  for (const log of logs) {
    if (log?.removed === true) continue;
    const block = Number(BigInt(log.blockNumber));
    if (!Number.isSafeInteger(block) || block < fromBlock || block > toBlock || String(log.address || "").toLowerCase() !== market.address) {
      throw new Error("RPC returned a log outside the requested market/range; refusing coverage");
    }
    const topic = String(log.topics?.[0] || "").toLowerCase();
    const eventName = Object.entries(EVENT_TOPICS).find(([, value]) => value === topic)?.[0];
    if (!eventName || !validateVTokenEventLog(log, eventName)) {
      malformedLogs++;
      throw new Error("Malformed or unknown matching log; refusing coverage for " + market.address);
    }
    const identity = String(log.transactionHash).toLowerCase() + ":" + String(BigInt(log.logIndex));
    if (seenLogs.has(identity)) continue;
    seenLogs.add(identity);
    acceptedLogs++;
    for (const account of decodeVTokenEventAccounts(log, eventName)) accounts.add(account);
  }
  return {
    market: market.address, symbol: market.symbol, fromBlock, toBlock,
    complete: true, logs: acceptedLogs, uniqueCandidates: accounts.size,
    candidates: [...accounts].sort(), malformedLogs,
    ...stats
  };
}

export async function runHistoricalBackfill({
  rpc, manifest, checkpointPath, chunkBlocks = 5, safeBlock,
  maxRpcRequests = 500, maxChunksPerRun = 10, initialRpcRequests = 0,
  concurrency = 1
}) {
  const markets = validateManifest(manifest);
  if (!Number.isSafeInteger(safeBlock) || safeBlock < 0 || safeBlock > manifest.pinnedBlock) {
    throw new Error("safeBlock must be a verified block at or below the manifest pinnedBlock");
  }
  if (!Number.isSafeInteger(chunkBlocks) || chunkBlocks < 1 || chunkBlocks > 100000) {
    throw new Error("chunkBlocks must be an integer between 1 and 100000");
  }
  if (!Number.isSafeInteger(maxRpcRequests) || maxRpcRequests < 1 ||
      !Number.isSafeInteger(maxChunksPerRun) || maxChunksPerRun < 1 ||
      !Number.isSafeInteger(initialRpcRequests) || initialRpcRequests < 0 || initialRpcRequests > maxRpcRequests ||
      !Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 8) {
    throw new Error("RPC/chunk budgets and concurrency must be safe; concurrency must be between 1 and 8");
  }

  const manifestFingerprint = manifest.pinnedBlock + "|" + markets
    .map(market => market.address + ":" + market.deploymentBlock)
    .sort()
    .join("|");
  const knownMarkets = new Set(markets.map(market => market.address));
  let checkpoint = {
    chainId: 56, pinnedBlock: manifest.pinnedBlock, manifestFingerprint,
    nextMarketIndex: 0, markets: {}
  };
  if (checkpointPath) {
    try {
      const checkpointText = await readFile(checkpointPath, "utf8");
      // Older runs accidentally persisted a literal backslash-n suffix.
      // Accept only that exact trailing artifact; all other JSON errors fail closed.
      const normalizedCheckpointText = checkpointText.endsWith("\\n")
        ? checkpointText.slice(0, -2) : checkpointText;
      checkpoint = JSON.parse(normalizedCheckpointText);
    } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  if (!checkpoint || checkpoint.chainId !== 56 ||
      checkpoint.pinnedBlock !== manifest.pinnedBlock ||
      typeof checkpoint.markets !== "object" || checkpoint.markets === null ||
      Array.isArray(checkpoint.markets)) {
    throw new Error("Invalid checkpoint file or pinned block; refusing to resume");
  }
  for (const key of Object.keys(checkpoint.markets)) {
    if (!knownMarkets.has(key)) throw new Error("Checkpoint contains unknown market: " + key);
  }
  const checkpointHasProgress = Object.keys(checkpoint.markets).length > 0;
  if (checkpointHasProgress && checkpoint.manifestFingerprint !== manifestFingerprint) {
    throw new Error("Checkpoint manifest fingerprint does not match; refusing to mix market coverage");
  }
  checkpoint.manifestFingerprint = manifestFingerprint;
  checkpoint.pinnedBlock = manifest.pinnedBlock;

  let rpcRequests = initialRpcRequests;
  let completedChunksThisRun = 0;
  const budgetError = () => {
    const error = new Error("Backfill RPC request budget exhausted");
    error.code = "BACKFILL_BUDGET_EXHAUSTED";
    return error;
  };
  const budgetRpc = async (method, params) => {
    if (rpcRequests >= maxRpcRequests) throw budgetError();
    rpcRequests++;
    return rpc(method, params);
  };

  const reports = [];
  let stoppedReason = null;
  let nextMarketIndex = Number.isSafeInteger(checkpoint.nextMarketIndex)
    ? checkpoint.nextMarketIndex : 0;
  if (nextMarketIndex < 0 || nextMarketIndex >= markets.length) {
    throw new Error("Checkpoint nextMarketIndex is outside the verified market manifest");
  }

  const states = markets.map(market => {
    const saved = checkpoint.markets[market.address];
    let cursor = market.deploymentBlock - 1;
    let savedChunks = [];
    if (typeof saved === "number") {
      if (saved > cursor) {
        throw new Error("Legacy checkpoint has no candidate history; restart this market from its deployment block");
      }
    } else if (saved !== undefined) {
      if (!saved || !Number.isSafeInteger(saved.cursor) || !Array.isArray(saved.chunks)) {
        throw new Error("Invalid checkpoint state for " + market.address);
      }
      cursor = saved.cursor;
      savedChunks = saved.chunks;
      let expectedFrom = market.deploymentBlock;
      for (const chunk of savedChunks) {
        if (!chunk || chunk.market !== market.address || chunk.complete !== true || chunk.fromBlock !== expectedFrom ||
            !Number.isSafeInteger(chunk.toBlock) || chunk.toBlock < chunk.fromBlock ||
            chunk.toBlock > safeBlock || chunk.toBlock > manifest.pinnedBlock ||
            !Array.isArray(chunk.candidates) ||
            chunk.candidates.some(candidate => typeof candidate !== "string" || !ADDRESS.test(candidate) || candidate !== candidate.toLowerCase()) ||
            !Number.isSafeInteger(chunk.logs) || chunk.logs < 0 ||
            !Number.isSafeInteger(chunk.malformedLogs) || chunk.malformedLogs !== 0 ||
            !Number.isSafeInteger(chunk.uniqueCandidates) || chunk.uniqueCandidates !== chunk.candidates.length ||
            new Set(chunk.candidates).size !== chunk.candidates.length ||
            chunk.candidates.some((candidate, index, list) => index > 0 && list[index - 1] > candidate) ||
            !Number.isSafeInteger(chunk.rpcLogRequests) || chunk.rpcLogRequests < 1 ||
            !Number.isSafeInteger(chunk.rangeSplits) || chunk.rangeSplits < 0 ||
            (chunk.topicSplits !== undefined && (!Number.isSafeInteger(chunk.topicSplits) || chunk.topicSplits < 0)) ||
            !Number.isSafeInteger(chunk.transientFailures) || chunk.transientFailures < 0 ||
            !/^[a-f0-9]{64}$/.test(String(chunk.checkpointHash || "")) ||
            chunk.checkpointHash !== checkpointChunkHash(chunk)) {
          throw new Error("Checkpoint chunk history is incomplete, out of bounds, or malformed for " + market.address);
        }
        expectedFrom = chunk.toBlock + 1;
      }
      if (cursor !== expectedFrom - 1) {
        throw new Error("Checkpoint cursor does not match completed chunk history for " + market.address);
      }
    }
    if (!Number.isSafeInteger(cursor) || cursor < market.deploymentBlock - 1 ||
        cursor > safeBlock || cursor > manifest.pinnedBlock) {
      throw new Error("Invalid checkpoint cursor for " + market.address);
    }
    return {
      market, cursor, chunks: [...savedChunks],
      report: {
        address: market.address, symbol: market.symbol, deploymentBlock: market.deploymentBlock,
        startBlock: market.deploymentBlock, indexedFrom: market.deploymentBlock,
        indexedThrough: cursor, safeBlock, chunks: [...savedChunks], complete: cursor === safeBlock
      }
    };
  });

  // Verify every market boundary once per run before scheduling event chunks.
  for (const state of states) {
    try {
      await verifyMarketDeployment(budgetRpc, state.market);
    } catch (error) {
      if (error.code === "BACKFILL_BUDGET_EXHAUSTED") stoppedReason = "rpc_request_budget";
      else throw error;
      break;
    }
  }

  const persistCheckpoint = async () => {
    checkpoint.nextMarketIndex = nextMarketIndex;
    if (!checkpointPath) return;
    const target = resolve(checkpointPath);
    await mkdir(dirname(target), { recursive: true });
    const temp = target + ".tmp";
    await writeFile(temp, JSON.stringify(checkpoint, null, 2) + "\n", { flag: "w" });
    await rename(temp, target);
  };

  // Bounded batch scheduler: scan independent markets concurrently, then commit
  // all successful chunks together so checkpoint writes remain atomic and race-free.
  while (!stoppedReason && completedChunksThisRun < maxChunksPerRun &&
      states.some(state => state.cursor < safeBlock)) {
    const batch = [];
    const selected = new Set();
    for (let offset = 0; offset < markets.length && batch.length < concurrency &&
        completedChunksThisRun + batch.length < maxChunksPerRun; offset++) {
      const index = (nextMarketIndex + offset) % markets.length;
      if (states[index].cursor >= safeBlock || selected.has(index)) continue;
      selected.add(index);
      const state = states[index];
      batch.push({
        index,
        state,
        from: state.cursor + 1,
        to: Math.min(safeBlock, state.cursor + chunkBlocks)
      });
    }
    if (batch.length === 0) break;

    const results = await Promise.allSettled(batch.map(item =>
      scanMarketRange(budgetRpc, item.state.market, item.from, item.to)
    ));
    let budgetExhausted = false;
    let firstFailure = null;
    let lastCommittedIndex = null;

    for (let i = 0; i < results.length; i++) {
      const result = results[i];
      const item = batch[i];
      if (result.status === "rejected") {
        if (result.reason?.code === "BACKFILL_BUDGET_EXHAUSTED") budgetExhausted = true;
        else if (!firstFailure) firstFailure = result.reason;
        continue;
      }
      const state = item.state;
      const chunk = result.value;
      chunk.checkpointHash = checkpointChunkHash(chunk);
      state.chunks.push(chunk);
      state.cursor = item.to;
      state.report.chunks = [...state.chunks];
      state.report.indexedThrough = item.to;
      state.report.complete = state.cursor === safeBlock;
      state.report.candidateCountInScannedChunks = new Set(state.chunks.flatMap(entry => entry.candidates)).size;
      checkpoint.markets[state.market.address] = { cursor: state.cursor, chunks: [...state.chunks] };
      completedChunksThisRun++;
      lastCommittedIndex = item.index;
    }

    if (lastCommittedIndex !== null) {
      nextMarketIndex = (lastCommittedIndex + 1) % markets.length;
      await persistCheckpoint();
    }
    if (firstFailure) throw firstFailure;
    if (budgetExhausted) {
      stoppedReason = "rpc_request_budget";
      break;
    }
  }

  for (const state of states) {
    state.report.complete = state.cursor === safeBlock;
    state.report.indexedThrough = state.cursor;
    state.report.candidateCountInScannedChunks = new Set(state.chunks.flatMap(chunk => chunk.candidates)).size;
    reports.push(state.report);
  }
  if (!stoppedReason && states.some(state => state.cursor < safeBlock) &&
      completedChunksThisRun >= maxChunksPerRun) {
    stoppedReason = "chunk_budget";
  }
  const coverageComplete = reports.length === markets.length && reports.every(r => r.complete);
  if (!coverageComplete && !stoppedReason && completedChunksThisRun >= maxChunksPerRun) {
    stoppedReason = "chunk_budget";
  }
  return {
    chainId: 56, pinnedBlock: manifest.pinnedBlock, safeBlock, coverageComplete,
    stoppedReason, scheduler: "round_robin", nextMarketIndex,
    scheduledChunkCapacity: maxChunksPerRun, concurrency, unusedChunkBudget: 0,
    rpcRequests, preflightRpcRequests: initialRpcRequests,
    backfillRpcRequests: rpcRequests - initialRpcRequests, maxRpcRequests, completedChunksThisRun, maxChunksPerRun,
    marketCount: reports.length, markets: reports,
    limitations: [
      "Coverage begins at each verified deploymentBlock and ends at the supplied safeBlock only.",
      "Candidate addresses are event-derived; they are not proof of current debt, collateral, or liquidation eligibility.",
      "This command reads RPC data and writes only its local checkpoint; it does not write D1 or submit transactions.",
      "A budget-stopped report is incomplete and must be resumed before it can be treated as full coverage."
    ]
  };
}

async function main() {
  const args = process.argv.slice(2);
  const value = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
  const manifestPath = value("--manifest");
  const checkpointPath = value("--checkpoint");
  const chunkBlocks = Number(value("--chunk-blocks") || 5);
  const maxRpcRequests = Number(value("--max-rpc-requests") || 500);
  const maxChunksPerRun = Number(value("--max-chunks-per-run") || 400);
  const concurrency = Number(value("--concurrency") || process.env.BACKFILL_CONCURRENCY || 1);
  const rpcUrl = process.env.BSC_RPC_URL;
  if (!manifestPath || !rpcUrl) throw new Error("Usage: BSC_RPC_URL=... node indexer/historical-backfill.mjs --manifest <json> [--checkpoint <json>] [--chunk-blocks 5] [--max-rpc-requests 500] [--max-chunks-per-run 10]");
  if (!Number.isSafeInteger(maxRpcRequests) || maxRpcRequests < 1) throw new Error("--max-rpc-requests must be a positive safe integer");
  const diagnosticRequests = Number(process.env.BSC_RPC_PREVIOUS_REQUESTS || 0);
  if (!Number.isSafeInteger(diagnosticRequests) || diagnosticRequests < 0 || diagnosticRequests >= maxRpcRequests) {
    throw new Error("BSC_RPC_PREVIOUS_REQUESTS must be a non-negative integer below the total RPC request budget");
  }
  let preflightRpcRequests = diagnosticRequests;
  const rpc = async (method, params) => {
    if (preflightRpcRequests >= maxRpcRequests) throw new Error("RPC request budget exhausted during CLI preflight");
    preflightRpcRequests++;
    return jsonRpc(rpcUrl, method, params);
  };
  if (BigInt(await rpc("eth_chainId", [])) !== 56n) throw new Error("RPC endpoint is not BNB Chain (chainId 56)");
  const latest = Number(BigInt(await rpc("eth_blockNumber", [])));
  if (!Number.isSafeInteger(latest) || latest < 0) throw new Error("RPC returned an invalid latest block number");
  let safeBlock;
  try {
    const finalized = await rpc("eth_getBlockByNumber", ["finalized", false]);
    safeBlock = finalized?.number ? Number(BigInt(finalized.number)) : NaN;
  } catch { safeBlock = NaN; }
  if (!Number.isSafeInteger(safeBlock)) {
    const depth = Math.max(1, Math.min(2000, Number(process.env.FINALITY_BLOCKS || 30)));
    safeBlock = Math.max(0, latest - depth);
  }
  if (safeBlock > latest) throw new Error("RPC returned a safe block above latest");
  const manifest = JSON.parse(await readFile(resolve(manifestPath), "utf8"));
  // Never claim event coverage beyond the block at which the market set was discovered.
  safeBlock = Math.min(safeBlock, manifest.pinnedBlock);
  const report = await runHistoricalBackfill({ rpc, manifest, checkpointPath, chunkBlocks, safeBlock, maxRpcRequests, maxChunksPerRun, initialRpcRequests: preflightRpcRequests, concurrency });
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
}

if (process.argv[1] && import.meta.url === new URL("file://" + resolve(process.argv[1])).href) {
  main().catch(error => { process.stderr.write(String(error?.stack || error) + "\n"); process.exitCode = 1; });
}
