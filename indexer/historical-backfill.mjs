import { readFile, writeFile, rename } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { mkdir } from "node:fs/promises";
import { EVENT_TOPICS, validateVTokenEventLog, decodeVTokenEventAccounts } from "./vtoken-events.js";

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
let rpcQueue = Promise.resolve();
let lastRpcStartedAt = 0;
function paceRpc(minIntervalMs = 750) {
  const next = rpcQueue.then(async () => {
    const wait = Math.max(0, minIntervalMs - (Date.now() - lastRpcStartedAt));
    if (wait) await sleep(wait);
    lastRpcStartedAt = Date.now();
  });
  rpcQueue = next.catch(() => {});
  return next;
}

const ADDRESS = /^0x[a-fA-F0-9]{40}$/;
const ZERO_CODE = /^0x0*$/i;
const TRANSIENT = /429|rate.?limit|too many requests|timeout|temporar|overload|ECONNRESET|fetch failed/i;
const ARCHIVE_STATE_UNAVAILABLE = /missing trie node|historical state unavailable|state is not available|pruned|archive data unavailable|historical data unavailable|header not found|ancient block|old block/i;
const RANGE_LIMIT = /HTTP 413|status.?413|payload too large|request entity too large|range too large|block range|too many results|response size|query returned more than|query exceeds max results|exceeds max results|retry with the range/i;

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

export async function jsonRpc(rpcUrl, method, params, fetchImpl = fetch, maxAttempts = 12) {
  let response;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    try {
      await paceRpc();
      response = await fetchImpl(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
      });
      if (response.ok) break;
      const retryable = [429, 500, 502, 503, 504].includes(response.status);
      if (!retryable || attempt === maxAttempts - 1) throw new Error("RPC HTTP " + response.status);
      const retryAfter = Number(response.headers?.get?.("retry-after"));
      const delay = Number.isFinite(retryAfter) && retryAfter > 0
        ? Math.min(120000, retryAfter * 1000)
        : Math.min(60000, 1500 * (2 ** attempt));
      await sleep(delay + Math.floor(Math.random() * 500));
      continue;
    } catch (error) {
      if (attempt === maxAttempts - 1 || !isTransientError(error)) throw error;
      await sleep(Math.min(60000, 1500 * (2 ** attempt)) + Math.floor(Math.random() * 500));
      continue;
    }
  }
  if (!response?.ok) throw new Error("RPC request failed after retries");
  const payload = await response.json();
  if (payload.error) throw new Error(payload.error.message || "RPC error");
  return payload.result;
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

function isProviderFailoverError(error) {
  const message = String(error?.message || error);
  return isTransientError(error) || isRangeLimitError(error) || ARCHIVE_STATE_UNAVAILABLE.test(message) || /HTTP 401|HTTP 403|HTTP 408|HTTP 425/i.test(message);
}

async function getLogsAdaptive(rpc, market, fromBlock, toBlock, stats, depth = 0) {
  stats.rpcLogRequests++;
  try {
    const logs = await rpc("eth_getLogs", [{
      address: market.address,
      fromBlock: hexBlock(fromBlock),
      toBlock: hexBlock(toBlock),
      topics: [Object.values(EVENT_TOPICS)]
    }]);
    if (!Array.isArray(logs)) throw new Error("eth_getLogs returned a non-array result");
    return logs;
  } catch (error) {
    if (isRangeLimitError(error) && fromBlock < toBlock && depth < 24) {
      stats.rangeSplits++;
      const middle = Math.floor((fromBlock + toBlock) / 2);
      const left = await getLogsAdaptive(rpc, market, fromBlock, middle, stats, depth + 1);
      const right = await getLogsAdaptive(rpc, market, middle + 1, toBlock, stats, depth + 1);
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
  const stats = { rpcLogRequests: 0, rangeSplits: 0, transientFailures: 0 };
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
      const shape = {
        eventName: eventName || "unrecognized-topic",
        topic0: String(log?.topics?.[0] || "").toLowerCase(),
        topicsLength: Array.isArray(log?.topics) ? log.topics.length : null,
        dataBytes: typeof log?.data === "string" && log.data.startsWith("0x") ? (log.data.length - 2) / 2 : null,
        transactionHashValid: /^0x[a-fA-F0-9]{64}$/.test(String(log?.transactionHash || "")),
        blockNumberPresent: log?.blockNumber != null,
        logIndexPresent: log?.logIndex != null
      };
      throw new Error("Malformed or unknown matching log; refusing coverage: " + JSON.stringify(shape));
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

export async function runHistoricalBackfill({ rpc, manifest, checkpointPath, chunkBlocks = 2000, maxBlocksPerMarket = Number.MAX_SAFE_INTEGER, safeBlock }) {
  const markets = validateManifest(manifest);
  if (!Number.isSafeInteger(chunkBlocks) || chunkBlocks < 1 || chunkBlocks > 100000) {
    throw new Error("chunkBlocks must be an integer between 1 and 100000");
  }
  if (!Number.isSafeInteger(safeBlock) || safeBlock < 0) throw new Error("A verified safeBlock is required");
  if (!Number.isSafeInteger(maxBlocksPerMarket) || maxBlocksPerMarket < 1) {
    throw new Error("maxBlocksPerMarket must be a positive safe integer");
  }
  const manifestFingerprint = markets
    .map(market => market.address + ":" + market.deploymentBlock)
    .sort()
    .join("|");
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
  const reports = [];
  for (const market of markets) {
    await verifyMarketDeployment(rpc, market);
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
    const targetBlock = Math.min(safeBlock, cursor + maxBlocksPerMarket);
    const marketReport = {
      address: market.address, symbol: market.symbol, deploymentBlock: market.deploymentBlock,
      startBlock: market.deploymentBlock, indexedFrom: market.deploymentBlock,
      indexedThrough: cursor, safeBlock, targetBlock, chunks: [...savedChunks], complete: false
    };
    while (cursor < targetBlock) {
      const from = cursor + 1;
      const to = Math.min(targetBlock, from + chunkBlocks - 1);
      const chunk = await scanMarketRange(rpc, market, from, to);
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
    marketReport.nextBlock = cursor < safeBlock ? cursor + 1 : null;
    marketReport.candidateCountInScannedChunks = new Set(marketReport.chunks.flatMap(c => c.candidates)).size;
    reports.push(marketReport);
  }
  return {
    chainId: 56, safeBlock, coverageComplete: reports.every(r => r.complete),
    marketCount: reports.length, markets: reports,
    limitations: [
      "Coverage begins at each verified deploymentBlock and ends at the supplied safeBlock only.",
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
  const chunkBlocks = Number(value("--chunk-blocks") || 2000);
  const maxBlocksPerMarket = Number(value("--max-blocks-per-market") || Number.MAX_SAFE_INTEGER);
  const rpcUrl = process.env.BSC_RPC_URL;
  if (!manifestPath || !rpcUrl) throw new Error("Usage: BSC_RPC_URL=... node indexer/historical-backfill.mjs --manifest <json> [--checkpoint <json>] [--chunk-blocks 2000] [--max-blocks-per-market <n>]");
  const publicLogFallbacks = (process.env.BSC_RPC_URLS || "")
    .split(",").map(value => value.trim()).filter(Boolean);
  publicLogFallbacks.push(
    "https://bnb.api.onfinality.io/public",
    "https://rpc.solidrpc.io/public/evm/56",
    "https://bsc-rpc.blockreq.com/v1/rpc/public"
  );
  const logEndpoints = [...new Set([rpcUrl, ...publicLogFallbacks])];
  const archiveFallbacks = (process.env.BSC_RPC_FALLBACK_URLS || "")
    .split(",").map(value => value.trim()).filter(Boolean);
  const archiveEndpoints = [...new Set([rpcUrl, ...archiveFallbacks])];
  const rpc = async (method, params) => {
    // Historical state reads only use explicitly configured archive-capable endpoints.
    // Event logs may additionally use independent BNB providers when an endpoint is throttled.
    const endpoints = method === "eth_getLogs" ? logEndpoints : archiveEndpoints;
    const failures = [];
    for (const endpoint of endpoints) {
      try {
        return await jsonRpc(endpoint, method, params, fetch,
          endpoint === rpcUrl && method !== "eth_getLogs" ? 4 : 2);
      } catch (error) {
        failures.push(String(error?.message || error));
        if (!isProviderFailoverError(error)) throw error;
      }
    }
    throw new Error(method + " failed across configured BNB RPC providers: " + failures.join(" | "));
  };
  if (BigInt(await rpc("eth_chainId", [])) !== 56n) throw new Error("RPC endpoint is not BNB Chain (chainId 56)");
  const latest = Number(BigInt(await rpc("eth_blockNumber", [])));
  let safeBlock;
  try {
    const finalized = await rpc("eth_getBlockByNumber", ["finalized", false]);
    safeBlock = finalized?.number ? Number(BigInt(finalized.number)) : NaN;
  } catch { safeBlock = NaN; }
  const finalityDepth = Math.max(1, Math.min(2000, Number(process.env.FINALITY_BLOCKS || 30)));
  const conservativeHead = Math.max(0, latest - finalityDepth);
  if (!Number.isSafeInteger(safeBlock)) {
    safeBlock = conservativeHead;
  } else if (safeBlock > latest) {
    // Providers in a failover set can be at slightly different heads. Never
    // index beyond the latest head observed on the endpoint serving this run.
    process.stderr.write("Finalized block exceeded the selected RPC head; clamping to latest minus finality depth.\\n");
    safeBlock = conservativeHead;
  }
  const manifest = JSON.parse(await readFile(resolve(manifestPath), "utf8"));
  const report = await runHistoricalBackfill({ rpc, manifest, checkpointPath, chunkBlocks, maxBlocksPerMarket, safeBlock });
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
}

if (process.argv[1] && import.meta.url === new URL("file://" + resolve(process.argv[1])).href) {
  main().catch(error => { process.stderr.write(String(error?.stack || error) + "\n"); process.exitCode = 1; });
}
