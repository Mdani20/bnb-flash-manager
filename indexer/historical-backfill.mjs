import { readFile, writeFile, rename } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { mkdir } from "node:fs/promises";
import { EVENT_TOPICS, validateVTokenEventLog, decodeVTokenEventAccounts } from "./vtoken-events.js";

const ADDRESS = /^0x[a-fA-F0-9]{40}$/;
const ZERO_CODE = /^0x0*$/i;
const TRANSIENT = /429|rate.?limit|too many requests|timeout|temporar|overload|ECONNRESET|fetch failed|missing trie node|historical state unavailable|historical state.*not available|archive.*required|public endpoint only serves recent blocks|pruned/i;
const RANGE_LIMIT = /range too large|block range|too many results|response size|query returned more than|limit exceeded|HTTP 413|too many logs/i;

export function validateManifest(manifest) {
  if (manifest?.chainId !== 56 || !Array.isArray(manifest.markets) || !manifest.markets.length) {
    throw new Error("Manifest must declare chainId=56 and a non-empty markets array");
  }
  const seen = new Set();
  return manifest.markets.map((item, index) => {
    const address = String(item?.address || "").toLowerCase();
    const deploymentBlock = item?.deploymentBlock;
    if (!ADDRESS.test(address) || !Number.isSafeInteger(deploymentBlock) || deploymentBlock < 1) {
      throw new Error("Invalid address or deploymentBlock at markets[" + index + "]");
    }
    if (seen.has(address)) throw new Error("Duplicate market address: " + address);
    seen.add(address);
    return { address, symbol: String(item.symbol || "unknown"), deploymentBlock };
  });
}

let rpcRequestId = 0;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export async function jsonRpc(rpcUrl, method, params, fetchImpl = fetch) {
  const endpoints = [...new Set(String(rpcUrl || "").split(",").map(value => value.trim()).filter(Boolean))];
  if (endpoints.length === 0) throw new Error("At least one RPC endpoint is required");
  let lastError;
  const endpointErrors = [];
  // Rotate across providers quickly; do not spend the 45-minute job retrying one
  // throttled or pruned endpoint while the historical checkpoint barely advances.
  const maxAttempts = Math.max(2, endpoints.length * 2);
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const endpoint = endpoints[attempt % endpoints.length];
    try {
      const response = await fetchImpl(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcRequestId, method, params }),
        // A stalled provider must not hold the sequential backfill indefinitely.
        signal: AbortSignal.timeout(20000)
      });
      if (!response.ok) throw new Error("RPC HTTP " + response.status);
      const payload = await response.json();
      if (payload.error) throw new Error(method + " RPC error: " + (payload.error.message || JSON.stringify(payload.error)));
      if (!("result" in payload)) throw new Error(method + " returned no result");
      return payload.result;
    } catch (error) {
      lastError = error;
      endpointErrors.push(new URL(endpoint).host + ": " + String(error).slice(0, 180));
      if (!TRANSIENT.test(String(error)) || attempt === maxAttempts - 1) break;
      const retryAfter = Number(error?.retryAfterSeconds || 0);
      await sleep(Math.max(retryAfter * 1000, Math.min(1000 * 2 ** Math.floor(attempt / endpoints.length), 8000)));
    }
  }
  throw new Error(method + " failed across configured RPC endpoints: " +
    (endpointErrors.join(" | ") || String(lastError)));
}

const hexBlock = value => "0x" + value.toString(16);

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

async function getLogsAdaptive(rpc, market, fromBlock, toBlock, stats, eventNames, depth = 0) {
  stats.rpcLogRequests++;
  try {
    const logs = await rpc("eth_getLogs", [{
      address: market.address,
      fromBlock: hexBlock(fromBlock),
      toBlock: hexBlock(toBlock),
      topics: [eventNames.map(name => EVENT_TOPICS[name])]
    }]);
    if (!Array.isArray(logs)) throw new Error("eth_getLogs returned a non-array result");
    return logs;
  } catch (error) {
    if (isRangeLimitError(error) && fromBlock < toBlock && depth < 24) {
      stats.rangeSplits++;
      const middle = Math.floor((fromBlock + toBlock) / 2);
      const left = await getLogsAdaptive(rpc, market, fromBlock, middle, stats, eventNames, depth + 1);
      const right = await getLogsAdaptive(rpc, market, middle + 1, toBlock, stats, eventNames, depth + 1);
      return left.concat(right);
    }
    if (isTransientError(error)) stats.transientFailures++;
    throw error;
  }
}

export async function scanMarketRange(rpc, market, fromBlock, toBlock, options = {}) {
  if (!Number.isSafeInteger(fromBlock) || !Number.isSafeInteger(toBlock) || fromBlock < market.deploymentBlock || toBlock < fromBlock) {
    throw new Error("Invalid scan range for " + market.address);
  }
  const eventNames = options.eventNames || Object.keys(EVENT_TOPICS);
  if (!Array.isArray(eventNames) || eventNames.length === 0 || eventNames.some(name => !Object.hasOwn(EVENT_TOPICS, name)) || new Set(eventNames).size !== eventNames.length) {
    throw new Error("eventNames must contain unique supported VToken event names");
  }
  const stats = { rpcLogRequests: 0, rangeSplits: 0, transientFailures: 0 };
  const logs = await getLogsAdaptive(rpc, market, fromBlock, toBlock, stats, eventNames);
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
    if (!eventName || !eventNames.includes(eventName) || !validateVTokenEventLog(log, eventName)) {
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

export async function runHistoricalBackfill({ rpc, manifest, checkpointPath, chunkBlocks = 2000, safeBlock, fromBlock = null, eventNames = Object.keys(EVENT_TOPICS) }) {
  const markets = validateManifest(manifest);
  if (!Number.isSafeInteger(chunkBlocks) || chunkBlocks < 1 || chunkBlocks > 100000) {
    throw new Error("chunkBlocks must be an integer between 1 and 100000");
  }
  if (!Number.isSafeInteger(safeBlock) || safeBlock < 0) throw new Error("A verified safeBlock is required");
  if (fromBlock !== null && (!Number.isSafeInteger(fromBlock) || fromBlock < 1 || fromBlock > safeBlock)) throw new Error("fromBlock must be a positive block no higher than safeBlock");
  if (!Array.isArray(eventNames) || eventNames.length === 0 || eventNames.some(name => !Object.hasOwn(EVENT_TOPICS, name)) || new Set(eventNames).size !== eventNames.length) {
    throw new Error("eventNames must contain unique supported VToken event names");
  }
  const scanStartBlocks = new Map(markets.map(market => [market.address, Math.max(market.deploymentBlock, fromBlock ?? market.deploymentBlock)]));
  const manifestFingerprint = markets
    .map(market => market.address + ":" + market.deploymentBlock + ":" + scanStartBlocks.get(market.address))
    .sort()
    .join("|") + "|events:" + [...eventNames].sort().join(",");
  let checkpoint = { chainId: 56, manifestFingerprint, markets: {} };
  if (checkpointPath) {
    try { checkpoint = JSON.parse(await readFile(checkpointPath, "utf8")); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  if (checkpoint.chainId !== 56 || typeof checkpoint.markets !== "object" || !checkpoint.markets) {
    throw new Error("Invalid checkpoint file; refusing to resume");
  }
  const checkpointHasProgress = Object.keys(checkpoint.markets).length > 0;
  if (checkpointHasProgress && checkpoint.manifestFingerprint !== manifestFingerprint) {
    throw new Error("Checkpoint manifest fingerprint does not match; refusing to mix market coverage");
  }
  checkpoint.manifestFingerprint = manifestFingerprint;
  // The discovery job has already verified every deployment boundary against
  // this exact finalized block. Reuse those explicit per-market proofs instead
  // of issuing another 2 * marketCount historical eth_getCode calls immediately
  // before scanning. Older or incomplete manifests retain live verification.
  const deploymentProofsMatch = manifest?.status === "verified" &&
    manifest.chainId === 56 &&
    manifest.deploymentBoundaryMethod === "binary-search eth_getCode with verification at deploymentBlock and deploymentBlock-1" &&
    manifest.pinMethod === "finalized" &&
    manifest.pinnedBlock === safeBlock &&
    markets.every(market => {
      const proof = manifest.markets.find(item => String(item?.address || "").toLowerCase() === market.address);
      return proof &&
        proof.verificationBlock === safeBlock &&
        proof.codeAtDeployment === true &&
        proof.previousBlockHasCode === false &&
        Number.isSafeInteger(proof.deploymentBlock) &&
        proof.deploymentBlock === market.deploymentBlock;
    });

  const reports = [];
  for (const market of markets) {
    if (!deploymentProofsMatch) await verifyMarketDeployment(rpc, market);
    const saved = checkpoint.markets[market.address];
    const scanStartBlock = scanStartBlocks.get(market.address);
    let cursor = scanStartBlock - 1;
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
      let expectedFrom = scanStartBlock;
      for (const chunk of savedChunks) {
        if (!chunk || chunk.complete !== true || chunk.fromBlock !== expectedFrom ||
            !Number.isSafeInteger(chunk.toBlock) || chunk.toBlock < chunk.fromBlock ||
            !Array.isArray(chunk.candidates)) {
          throw new Error("Checkpoint chunk history is incomplete or inconsistent for " + market.address);
        }
        expectedFrom = chunk.toBlock + 1;
      }
      if (cursor !== expectedFrom - 1) {
        throw new Error("Checkpoint cursor does not match completed chunk history for " + market.address);
      }
    }
    if (!Number.isSafeInteger(cursor) || cursor < market.deploymentBlock - 1 || cursor > safeBlock) {
      throw new Error("Invalid checkpoint cursor for " + market.address);
    }
    const marketReport = {
      address: market.address, symbol: market.symbol, deploymentBlock: market.deploymentBlock,
      startBlock: scanStartBlock, indexedFrom: scanStartBlock,
      indexedThrough: cursor, safeBlock, chunks: [...savedChunks], complete: false
    };
    while (cursor < safeBlock) {
      const from = cursor + 1;
      const to = Math.min(safeBlock, from + chunkBlocks - 1);
      const chunk = await scanMarketRange(rpc, { ...market, deploymentBlock: scanStartBlock }, from, to, { eventNames });
      marketReport.chunks.push(chunk);
      cursor = to;
      checkpoint.markets[market.address] = { cursor, chunks: [...marketReport.chunks] };
      marketReport.indexedThrough = cursor;
      if (checkpointPath) {
        const target = resolve(checkpointPath);
        await mkdir(dirname(target), { recursive: true });
        const temp = target + ".tmp";
        await writeFile(temp, JSON.stringify(checkpoint, null, 2) + "\n", { flag: "w" });
        await rename(temp, target);
      }
    }
    marketReport.complete = cursor === safeBlock;
    marketReport.candidateCountInScannedChunks = new Set(marketReport.chunks.flatMap(c => c.candidates)).size;
    reports.push(marketReport);
  }
  return {
    chainId: 56, safeBlock, fromBlock, eventNames, coverageComplete: reports.every(r => r.complete),
    marketCount: reports.length, markets: reports,
    limitations: [
      "Coverage begins at max(verified deploymentBlock, configured fromBlock) and ends at the supplied safeBlock only.",
      "Scanned event names: " + eventNames.join(", ") + ". The candidate set is limited to those event types.",
      "Candidate addresses are event-derived; they are not proof of current debt, collateral, or liquidation eligibility.",
      "This command reads RPC data and writes only its local checkpoint; it does not write D1 or submit transactions."
    ]
  };
}

async function main() {
  const args = process.argv.slice(2);
  const value = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
  const manifestPath = value("--manifest");
  const checkpointPath = value("--checkpoint");
  const chunkBlocks = Number(value("--chunk-blocks") || 100000);
  const fromBlockArg = value("--from-block");
  const fromBlock = fromBlockArg === null ? null : Number(fromBlockArg);
  const eventsArg = value("--events");
  const eventNames = eventsArg === null ? Object.keys(EVENT_TOPICS) : eventsArg.split(",").map(item => item.trim()).filter(Boolean);
  const rpcUrl = [process.env.BSC_RPC_URLS, process.env.BSC_RPC_URL].filter(Boolean).join(",");
  if (!manifestPath || !rpcUrl) throw new Error("Usage: BSC_RPC_URL=... node indexer/historical-backfill.mjs --manifest <json> [--checkpoint <json>] [--chunk-blocks 2000]");
  const rpc = (method, params) => jsonRpc(rpcUrl, method, params);
  const manifest = JSON.parse(await readFile(resolve(manifestPath), "utf8"));
  if (BigInt(await rpc("eth_chainId", [])) !== 56n) throw new Error("RPC endpoint is not BNB Chain (chainId 56)");

  // The discovery workflow pins the manifest to a finalized block and verifies
  // every market's deployment boundary against that same block. Reuse that
  // verified pin instead of asking the scan RPC for eth_blockNumber first:
  // archive providers may serve historical state/logs while throttling head
  // queries, and a fresh head query is unnecessary for a fixed-block backfill.
  let safeBlock = Number.isSafeInteger(manifest.pinnedBlock) &&
    manifest.pinMethod === "finalized" ? manifest.pinnedBlock : NaN;

  // Backward-compatible fallback for manifests created before finalized pins
  // were recorded. Do not silently use a stale/unverified manifest pin.
  if (!Number.isSafeInteger(safeBlock)) {
    const latest = Number(BigInt(await rpc("eth_blockNumber", [])));
    try {
      const finalized = await rpc("eth_getBlockByNumber", ["finalized", false]);
      safeBlock = finalized?.number ? Number(BigInt(finalized.number)) : NaN;
    } catch { safeBlock = NaN; }
    if (!Number.isSafeInteger(safeBlock)) {
      const depth = Math.max(1, Math.min(2000, Number(process.env.FINALITY_BLOCKS || 30)));
      safeBlock = Math.max(0, latest - depth);
    }
    if (safeBlock > latest) throw new Error("RPC returned a safe block above latest");
  }

  const report = await runHistoricalBackfill({ rpc, manifest, checkpointPath, chunkBlocks, safeBlock, fromBlock, eventNames });
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
}

if (process.argv[1] && import.meta.url === new URL("file://" + resolve(process.argv[1])).href) {
  main().catch(error => { process.stderr.write(String(error?.stack || error) + "\n"); process.exitCode = 1; });
}
