import { readFile, writeFile, rename, mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { validateManifest, verifyMarketDeployment } from "./historical-backfill.mjs";
import { EVENT_TOPICS, validateVTokenEventLog, decodeVTokenEventAccounts } from "./vtoken-events.js";

const TRANSIENT = /429|rate.?limit|too many requests|timeout|temporar|overload|ECONNRESET|fetch failed|HTTP 5\d\d/i;
const RANGE_LIMIT = /HTTP 413|413|payload too large|request entity too large|range too large|block range|too many results|response size|query returned more than|too many logs|result.*too large|exceeds?.*range/i;
const ADDRESS_LIMIT = /too many addresses|address array.*limit|maximum.*addresses|cannot unmarshal array.*address|invalid.*address array/i;
const hexBlock = value => "0x" + value.toString(16);
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export function createPacedRpc(rpcUrl, options = {}) {
  const minInterval = Math.max(100, Math.min(5000, Number(options.minIntervalMs || 600)));
  const maxRetries = Math.max(0, Math.min(8, Number(options.maxRetries ?? 5)));
  const fetchImpl = options.fetchImpl || fetch;
  let requestId = 0;
  let lastStartedAt = 0;
  let queue = Promise.resolve();

  async function execute(method, params) {
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const wait = Math.max(0, lastStartedAt + minInterval - Date.now());
      if (wait) await sleep(wait);
      lastStartedAt = Date.now();

      try {
        const response = await fetchImpl(rpcUrl, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: ++requestId, method, params }),
          signal: AbortSignal.timeout(30000)
        });
        if (!response.ok) {
          const error = new Error("RPC HTTP " + response.status);
          const retryAfter = Number(response.headers.get("retry-after"));
          if (Number.isFinite(retryAfter) && retryAfter > 0) {
            error.retryAfterMs = Math.min(30000, retryAfter * 1000);
          }
          throw error;
        }
        const payload = await response.json();
        if (payload.error) throw new Error(payload.error.message || "RPC error");
        if (!("result" in payload)) throw new Error(method + " returned no result");
        return payload.result;
      } catch (error) {
        if (!TRANSIENT.test(String(error?.message || error)) || attempt >= maxRetries) throw error;
        await sleep(error.retryAfterMs || Math.min(1000 * (2 ** attempt), 15000));
      }
    }
    throw new Error("RPC retry loop exhausted");
  }

  return function rpc(method, params) {
    const task = queue.then(() => execute(method, params));
    queue = task.catch(() => undefined);
    return task;
  };
}

async function getLogsAdaptive(rpc, markets, fromBlock, toBlock, stats, topics, depth = 0) {
  const marketList = Array.isArray(markets) ? markets : [markets];
  const addresses = marketList.map(m => m.address);
  stats.rpcLogRequests++;
  try {
    const logs = await rpc("eth_getLogs", [{
      address: addresses.length === 1 ? addresses[0] : addresses,
      fromBlock: hexBlock(fromBlock),
      toBlock: hexBlock(toBlock),
      topics: [topics]
    }]);
    if (!Array.isArray(logs)) throw new Error("eth_getLogs returned a non-array result");
    return logs;
  } catch (error) {
    const message = String(error?.message || error);
    // Split addresses only when the provider explicitly rejects the address filter.
    // A generic 413/range/result-limit error is more likely to be relieved by
    // narrowing the block interval; keep the multi-address filter intact first.
    if (ADDRESS_LIMIT.test(message) && marketList.length > 1 && depth < 32) {
      stats.addressSplits++;
      const middle = Math.floor(marketList.length / 2);
      const left = await getLogsAdaptive(rpc, marketList.slice(0, middle), fromBlock, toBlock, stats, topics, depth + 1);
      const right = await getLogsAdaptive(rpc, marketList.slice(middle), fromBlock, toBlock, stats, topics, depth + 1);
      return left.concat(right);
    }
    if (RANGE_LIMIT.test(message) && fromBlock < toBlock && depth < 32) {
      stats.rangeSplits++;
      const middle = Math.floor((fromBlock + toBlock) / 2);
      const left = await getLogsAdaptive(rpc, marketList, fromBlock, middle, stats, topics, depth + 1);
      const right = await getLogsAdaptive(rpc, marketList, middle + 1, toBlock, stats, topics, depth + 1);
      return left.concat(right);
    }
    // If even a one-block query is rejected as a range/result limit while
    // multiple addresses remain, isolate the addresses as a final fallback.
    if (RANGE_LIMIT.test(message) && fromBlock === toBlock &&
        marketList.length > 1 && depth < 32) {
      stats.addressSplits++;
      const middle = Math.floor(marketList.length / 2);
      const left = await getLogsAdaptive(rpc, marketList.slice(0, middle), fromBlock, toBlock, stats, topics, depth + 1);
      const right = await getLogsAdaptive(rpc, marketList.slice(middle), fromBlock, toBlock, stats, topics, depth + 1);
      return left.concat(right);
    }
    throw error;
  }
}

export async function scanMarketsBatchRange(rpc, markets, fromBlock, toBlock, eventNames = Object.keys(EVENT_TOPICS)) {
  if (!Array.isArray(markets) || !markets.length ||
      !Number.isSafeInteger(fromBlock) || !Number.isSafeInteger(toBlock) ||
      fromBlock < 1 || toBlock < fromBlock) {
    throw new Error("Invalid batched market scan range");
  }
  const marketMap = new Map(markets.map(market => [market.address, market]));
  if (!Array.isArray(eventNames) || !eventNames.length || eventNames.some(name => !Object.hasOwn(EVENT_TOPICS, name))) {
    throw new Error("eventNames must contain one or more supported vToken events");
  }
  const topics = eventNames.map(name => EVENT_TOPICS[name]);
  const stats = { rpcLogRequests: 0, rangeSplits: 0, addressSplits: 0 };
  const logs = await getLogsAdaptive(rpc, markets, fromBlock, toBlock, stats, topics);
  const seenLogs = new Set();
  const accounts = new Map();
  const marketStats = new Map(markets.map(market => [market.address, {
    address: market.address, symbol: market.symbol, logs: 0, eventCounts: {}, candidateAddresses: new Set()
  }]));

  for (const log of logs) {
    if (log?.removed === true) continue;
    const marketAddress = String(log?.address || "").toLowerCase();
    const market = marketMap.get(marketAddress);
    const blockNumber = Number(BigInt(log.blockNumber));
    if (!market || !Number.isSafeInteger(blockNumber) ||
        blockNumber < fromBlock || blockNumber > toBlock ||
        blockNumber < market.deploymentBlock) {
      throw new Error("RPC returned a log outside the requested market/deployment/range");
    }
    const topic = String(log.topics?.[0] || "").toLowerCase();
    const eventName = Object.entries(EVENT_TOPICS).find(([, value]) =>
      String(value).toLowerCase() === topic
    )?.[0];
    if (!eventName || !validateVTokenEventLog(log, eventName)) {
      throw new Error("Malformed or unknown matching log; refusing batched coverage");
    }
    const txHash = String(log.transactionHash || "").toLowerCase();
    const logIndex = Number(BigInt(log.logIndex));
    if (!/^0x[0-9a-f]{64}$/.test(txHash) || !Number.isSafeInteger(logIndex) || logIndex < 0) {
      throw new Error("Malformed transaction hash or log index");
    }
    const identity = txHash + ":" + logIndex;
    if (seenLogs.has(identity)) continue;
    seenLogs.add(identity);

    const marketState = marketStats.get(marketAddress);
    marketState.logs++;
    marketState.eventCounts[eventName] = (marketState.eventCounts[eventName] || 0) + 1;

    // The emitting vToken contract is not a user account or borrower candidate.
    const participants = decodeVTokenEventAccounts(log, eventName)
      .filter(accountAddress => accountAddress !== marketAddress);
    for (const accountAddress of participants) {
      let account = accounts.get(accountAddress);
      if (!account) {
        account = {
          address: accountAddress,
          firstSeenBlock: blockNumber,
          lastSeenBlock: blockNumber,
          eventCount: 0,
          markets: {}
        };
        accounts.set(accountAddress, account);
      }
      account.firstSeenBlock = Math.min(account.firstSeenBlock, blockNumber);
      account.lastSeenBlock = Math.max(account.lastSeenBlock, blockNumber);
      account.eventCount++;
      const marketAccount = account.markets[marketAddress] || {
        symbol: market.symbol, eventCount: 0, eventTypes: {}
      };
      marketAccount.eventCount++;
      marketAccount.eventTypes[eventName] = (marketAccount.eventTypes[eventName] || 0) + 1;
      account.markets[marketAddress] = marketAccount;
      marketState.candidateAddresses.add(accountAddress);
    }
  }

  return {
    fromBlock,
    toBlock,
    complete: true,
    logs: seenLogs.size,
    uniqueCandidates: accounts.size,
    candidates: [...accounts.values()].sort((a, b) => a.address.localeCompare(b.address)),
    markets: [...marketStats.values()].map(item => ({
      address: item.address,
      symbol: item.symbol,
      logs: item.logs,
      candidateCount: item.candidateAddresses.size,
      eventCounts: item.eventCounts
    })),
    ...stats
  };
}

async function saveCheckpoint(path, checkpoint) {
  if (!path) return;
  const target = resolve(path);
  await mkdir(dirname(target), { recursive: true });
  const temp = target + ".tmp";
  await writeFile(temp, JSON.stringify(checkpoint) + "\n", { flag: "w" });
  await rename(temp, target);
}

export async function runBatchedHistoricalBackfill({
  rpc, manifest, checkpointPath, chunkBlocks = 1000000, safeBlock, startBlock,
  eventNames = Object.keys(EVENT_TOPICS)
}) {
  const markets = validateManifest(manifest);
  if (!Number.isSafeInteger(chunkBlocks) || chunkBlocks < 1 || chunkBlocks > 10000000) {
    throw new Error("chunkBlocks must be an integer between 1 and 10000000");
  }
  if (!Number.isSafeInteger(safeBlock) || safeBlock < 0) throw new Error("A verified safeBlock is required");
  const minDeploymentBlock = Math.min(...markets.map(m => m.deploymentBlock));
  const scanStart = startBlock === undefined ? minDeploymentBlock : startBlock;
  if (!Number.isSafeInteger(scanStart) || scanStart < minDeploymentBlock || scanStart > safeBlock) {
    throw new Error("startBlock must be between the earliest deployment and safeBlock");
  }

  if (!Array.isArray(eventNames) || !eventNames.length || eventNames.some(name => !Object.hasOwn(EVENT_TOPICS, name))) {
    throw new Error("eventNames must contain one or more supported vToken events");
  }
  const eventFingerprint = [...new Set(eventNames)].sort().join(",");
  const manifestFingerprint = markets
    .map(m => m.address + ":" + m.deploymentBlock).sort().join("|") + "|events:" + eventFingerprint;
  let checkpoint = {
    version: 3,
    chainId: 56,
    manifestFingerprint,
    startBlock: scanStart,
    safeBlock,
    cursorBlock: scanStart - 1,
    chunks: [],
    accounts: {},
    marketStats: Object.fromEntries(markets.map(m => [m.address, {
      address: m.address, symbol: m.symbol, deploymentBlock: m.deploymentBlock,
      logs: 0, eventCounts: {}
    }])),
    stats: { rpcLogRequests: 0, rangeSplits: 0, addressSplits: 0, logs: 0 }
  };

  if (checkpointPath) {
    try { checkpoint = JSON.parse(await readFile(checkpointPath, "utf8")); }
    catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  if (checkpoint.version !== 3 || checkpoint.chainId !== 56 ||
      checkpoint.manifestFingerprint !== manifestFingerprint ||
      checkpoint.startBlock !== scanStart || !Array.isArray(checkpoint.chunks) ||
      !checkpoint.accounts || typeof checkpoint.accounts !== "object" ||
      !checkpoint.marketStats || typeof checkpoint.marketStats !== "object") {
    throw new Error("Invalid or incompatible batched checkpoint; refusing to resume");
  }
  if (checkpoint.safeBlock > safeBlock) throw new Error("Current safe block is behind checkpoint safe block");
  let expectedFrom = scanStart;
  for (const chunk of checkpoint.chunks) {
    if (!chunk || chunk.complete !== true || chunk.fromBlock !== expectedFrom ||
        !Number.isSafeInteger(chunk.toBlock) || chunk.toBlock < chunk.fromBlock) {
      throw new Error("Checkpoint chunk history is incomplete or inconsistent");
    }
    expectedFrom = chunk.toBlock + 1;
  }
  if (checkpoint.cursorBlock !== expectedFrom - 1 || checkpoint.cursorBlock > safeBlock) {
    throw new Error("Checkpoint cursor does not match contiguous completed ranges");
  }
  checkpoint.safeBlock = safeBlock;

  for (const market of markets) await verifyMarketDeployment(rpc, market);

  while (checkpoint.cursorBlock < safeBlock) {
    const from = checkpoint.cursorBlock + 1;
    const to = Math.min(safeBlock, from + chunkBlocks - 1);
    const chunk = await scanMarketsBatchRange(rpc, markets, from, to, eventNames);

    for (const candidate of chunk.candidates) {
      const existing = checkpoint.accounts[candidate.address];
      if (!existing) {
        checkpoint.accounts[candidate.address] = candidate;
        continue;
      }
      existing.firstSeenBlock = Math.min(existing.firstSeenBlock, candidate.firstSeenBlock);
      existing.lastSeenBlock = Math.max(existing.lastSeenBlock, candidate.lastSeenBlock);
      existing.eventCount += candidate.eventCount;
      for (const [marketAddress, incoming] of Object.entries(candidate.markets)) {
        const current = existing.markets[marketAddress] || {
          symbol: incoming.symbol, eventCount: 0, eventTypes: {}
        };
        current.eventCount += incoming.eventCount;
        for (const [eventName, count] of Object.entries(incoming.eventTypes)) {
          current.eventTypes[eventName] = (current.eventTypes[eventName] || 0) + count;
        }
        existing.markets[marketAddress] = current;
      }
    }
    for (const marketResult of chunk.markets) {
      const current = checkpoint.marketStats[marketResult.address];
      current.logs += marketResult.logs;
      for (const [eventName, count] of Object.entries(marketResult.eventCounts)) {
        current.eventCounts[eventName] = (current.eventCounts[eventName] || 0) + count;
      }
    }
    checkpoint.stats.rpcLogRequests += chunk.rpcLogRequests;
    checkpoint.stats.rangeSplits += chunk.rangeSplits;
    checkpoint.stats.addressSplits += chunk.addressSplits;
    checkpoint.stats.logs += chunk.logs;
    checkpoint.chunks.push({
      fromBlock: from, toBlock: to, complete: true,
      logs: chunk.logs, uniqueCandidates: chunk.uniqueCandidates,
      rpcLogRequests: chunk.rpcLogRequests,
      rangeSplits: chunk.rangeSplits,
      addressSplits: chunk.addressSplits
    });
    checkpoint.cursorBlock = to;
    await saveCheckpoint(checkpointPath, checkpoint);
  }

  const accounts = Object.values(checkpoint.accounts).sort((a, b) =>
    b.lastSeenBlock - a.lastSeenBlock || a.address.localeCompare(b.address)
  );
  const marketReports = markets.map(market => {
    const stats = checkpoint.marketStats[market.address];
    const candidateCount = accounts.filter(account => account.markets[market.address]).length;
    return {
      address: market.address,
      symbol: market.symbol,
      deploymentBlock: market.deploymentBlock,
      indexedFrom: Math.max(scanStart, market.deploymentBlock),
      indexedThrough: safeBlock,
      complete: checkpoint.cursorBlock === safeBlock,
      logs: stats.logs,
      candidateCount,
      eventCounts: stats.eventCounts
    };
  });

  return {
    chainId: 56,
    eventTypes: [...new Set(eventNames)].sort(),
    startBlock: scanStart,
    safeBlock,
    indexedThrough: checkpoint.cursorBlock,
    coverageComplete: checkpoint.cursorBlock === safeBlock,
    marketCount: markets.length,
    totalLogs: checkpoint.stats.logs,
    candidateCount: accounts.length,
    rpcLogRequests: checkpoint.stats.rpcLogRequests,
    rangeSplits: checkpoint.stats.rangeSplits,
    addressSplits: checkpoint.stats.addressSplits,
    chunks: checkpoint.chunks,
    markets: marketReports,
    accounts,
    limitations: [
      "Coverage begins at startBlock and ends at safeBlock only.",
      "Candidate addresses are event-derived; they are not proof of current debt, collateral, or liquidation eligibility.",
      "This command reads RPC data and writes only local checkpoint/output files; it does not write D1 or submit transactions."
    ]
  };
}

async function main() {
  const args = process.argv.slice(2);
  const value = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
  const manifestPath = value("--manifest");
  const checkpointPath = value("--checkpoint");
  const outputPath = value("--output");
  const chunkBlocks = Number(value("--chunk-blocks") || 1000000);
  const recentBlocks = value("--recent-blocks") ? Number(value("--recent-blocks")) : null;
  const eventNames = value("--event-types") ? value("--event-types").split(",").map(name => name.trim()).filter(Boolean) : Object.keys(EVENT_TOPICS);
  const rpcUrl = process.env.BSC_RPC_URL;
  if (!manifestPath || !rpcUrl) {
    throw new Error("Usage: BSC_RPC_URL=... node indexer/historical-backfill-batched.mjs --manifest <json> [--checkpoint <json>] [--chunk-blocks 1000000] [--output <json>]");
  }
  const rpc = createPacedRpc(rpcUrl, { minIntervalMs: process.env.RPC_MIN_INTERVAL_MS || 600 });
  if (BigInt(await rpc("eth_chainId", [])) !== 56n) throw new Error("RPC endpoint is not BNB Chain (chainId 56)");
  const latest = Number(BigInt(await rpc("eth_blockNumber", [])));
  let finalized;
  try {
    const block = await rpc("eth_getBlockByNumber", ["finalized", false]);
    finalized = block?.number ? Number(BigInt(block.number)) : NaN;
  } catch { finalized = NaN; }
  if (!Number.isSafeInteger(finalized)) {
    const depth = Math.max(1, Math.min(2000, Number(process.env.FINALITY_BLOCKS || 30)));
    finalized = Math.max(0, latest - depth);
  }
  const manifest = JSON.parse(await readFile(resolve(manifestPath), "utf8"));
  if (manifest.status !== "verified" || manifest.pinMethod !== "finalized") {
    throw new Error("Historical backfill requires a verified manifest pinned to a finalized block");
  }
  const manifestPin = Number(manifest.pinnedBlock);
  if (!Number.isSafeInteger(manifestPin) || manifestPin < 1) {
    throw new Error("Manifest must contain a valid pinnedBlock");
  }
  const safeBlock = Math.min(finalized, manifestPin);
  const minDeployment = Math.min(...validateManifest(manifest).map(m => m.deploymentBlock));
  const startBlock = recentBlocks === null
    ? (value("--from-block") ? Number(value("--from-block")) : minDeployment)
    : Math.max(minDeployment, safeBlock - recentBlocks + 1);
  const report = await runBatchedHistoricalBackfill({
    rpc, manifest, checkpointPath, chunkBlocks, safeBlock, startBlock, eventNames
  });
  if (outputPath) {
    const target = resolve(outputPath);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, JSON.stringify(report) + "\n", { flag: "w" });
    process.stdout.write(JSON.stringify({
      status: report.coverageComplete ? "coverage_complete" : "coverage_incomplete",
      eventTypes: report.eventTypes,
      startBlock: report.startBlock,
      safeBlock: report.safeBlock,
      indexedThrough: report.indexedThrough,
      marketCount: report.marketCount,
      totalLogs: report.totalLogs,
      candidateCount: report.candidateCount,
      rpcLogRequests: report.rpcLogRequests,
      rangeSplits: report.rangeSplits,
      addressSplits: report.addressSplits,
      outputPath: target,
      checkpointPath: checkpointPath ? resolve(checkpointPath) : null
    }, null, 2) + "\n");
  } else {
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  }
}

if (process.argv[1] && import.meta.url === new URL("file://" + resolve(process.argv[1])).href) {
  main().catch(error => { process.stderr.write(String(error?.stack || error) + "\n"); process.exitCode = 1; });
}
