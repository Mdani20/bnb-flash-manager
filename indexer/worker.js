import { readAccruedAccountPositions, summarizeAccruedPositions } from "./liquidation-engine.js";
import { decodeVTokenEventAccount, decodeVTokenEventAccounts, EVENT_TOPICS, validateVTokenEventLog } from "./vtoken-events.js";
import { getNextHealthScanWindow, getNextHealthScanOffset, mergeHealthScanCandidates } from "./autonomous-scan.js";
import { scanAutonomousOpportunityBatch, parseAddressListJson } from "./autonomous-opportunity-scan.js";
import { summarizeAccountCoverage } from "./account-coverage-audit.js";
import { summarizeSnapshotCoherence } from "./snapshot-coherence.js";
import { runBounded } from "./bounded-concurrency.js";
import { getCoreMarketsFromComptroller } from "./venus-market-discovery.js";
import { multicall3 } from "./multicall3.js";
import { runArchiveRpcRangeDiagnostic } from "./archive-rpc-diagnostic.js";
const CORE_COMPTROLLER = "0xfd36e2c2a6789db23113685031d7f16329158384";
// Canonical BNB Core VToken event topics and ABI decoding live in vtoken-events.js.

const cors = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,OPTIONS",
  "access-control-allow-headers": "content-type,authorization"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...cors }
  });
}

export async function fetchMarketLogs({ rpc, markets, fromBlock, toBlock, topics, batchSize = 2, maxRequests = 40 }) {
  if (typeof rpc !== "function") throw new Error("A JSON-RPC function is required");
  if (!Array.isArray(markets) || !markets.length) throw new Error("At least one market is required");
  if (!Array.isArray(topics) || !topics.length) throw new Error("At least one event topic is required");
  if (!Number.isInteger(batchSize) || batchSize < 1 || batchSize > 20) {
    throw new Error("batchSize must be an integer from 1 to 20");
  }
  if (!Number.isInteger(maxRequests) || maxRequests < 1 || maxRequests > 100) {
    throw new Error("maxRequests must be an integer from 1 to 100");
  }
  let requestCount = 0;
  if (!Number.isSafeInteger(fromBlock) || !Number.isSafeInteger(toBlock) ||
      fromBlock < 0 || toBlock < fromBlock) {
    throw new Error("Invalid eth_getLogs block range");
  }
  const requestRange = async (marketBatch, rangeStart, rangeEnd, topicBatch = topics) => {
    try {
      if (requestCount >= maxRequests) {
        throw new Error("eth_getLogs request budget exhausted; cursor was not advanced");
      }
      requestCount++;
      const logs = await rpc("eth_getLogs", [{
        address: marketBatch.map(m => m.address),
        fromBlock: "0x" + rangeStart.toString(16),
        toBlock: "0x" + rangeEnd.toString(16),
        topics: [topicBatch]
      }]);
      if (!Array.isArray(logs)) {
        throw new Error("RPC eth_getLogs returned a non-array result; cursor was not advanced");
      }
      return logs;
    } catch (error) {
      // HTTP 413 can be caused by either a wide block range or a dense event topic.
      // Split blocks, then addresses, then OR-topics; every leaf request stays bounded.
      // Any irreducible failure aborts the whole chunk; the cursor is never advanced.
      if (!String(error?.message || error).includes("RPC HTTP 413")) throw error;
      if (rangeStart < rangeEnd) {
        const midpoint = Math.floor((rangeStart + rangeEnd) / 2);
        const left = await requestRange(marketBatch, rangeStart, midpoint, topicBatch);
        const right = await requestRange(marketBatch, midpoint + 1, rangeEnd, topicBatch);
        return [...left, ...right];
      }
      if (marketBatch.length > 1) {
        const midpoint = Math.floor(marketBatch.length / 2);
        const left = await requestRange(marketBatch.slice(0, midpoint), rangeStart, rangeEnd, topicBatch);
        const right = await requestRange(marketBatch.slice(midpoint), rangeStart, rangeEnd, topicBatch);
        return [...left, ...right];
      }
      if (topicBatch.length > 1) {
        const midpoint = Math.floor(topicBatch.length / 2);
        const left = await requestRange(marketBatch, rangeStart, rangeEnd, topicBatch.slice(0, midpoint));
        const right = await requestRange(marketBatch, rangeStart, rangeEnd, topicBatch.slice(midpoint));
        return [...left, ...right];
      }
      throw error;
    }
  };
  const allLogs = [];
  for (let offset = 0; offset < markets.length; offset += batchSize) {
    const marketBatch = markets.slice(offset, offset + batchSize);
    allLogs.push(...await requestRange(marketBatch, fromBlock, toBlock));
  }
  return allLogs;
}

const unavailableRpcEndpoints = new Map();

export async function rpc(env, method, params, {
  fetchImpl = fetch,
  sleepImpl = ms => new Promise(resolve => setTimeout(resolve, ms)),
  now = () => Date.now()
} = {}) {
  const endpoints = [...new Set([
    String(env.SOLIDRPC_BSC_RPC_URL || "").trim(),
    String(env.BSC_RPC_URL || "").trim(),
    ...(String(env.BSC_RPC_URLS || "").split(",").map(x => x.trim()).filter(Boolean)),
    String(env.TRIPORT_BSC_RPC_URL || "").trim()
  ].filter(Boolean))];
  if (!endpoints.length) throw new Error("BSC_RPC_URL or BSC_RPC_URLS secret is not configured");

  const timestamp = now();
  for (const [endpoint, unavailableUntil] of unavailableRpcEndpoints) {
    if (unavailableUntil <= timestamp) unavailableRpcEndpoints.delete(endpoint);
  }
  const availableEndpoints = endpoints.filter(endpoint => !unavailableRpcEndpoints.has(endpoint));
  if (!availableEndpoints.length) unavailableRpcEndpoints.clear();
  const candidates = availableEndpoints.length ? availableEndpoints : endpoints;
  const failures = [];

  for (const endpoint of candidates) {
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        const response = await fetchImpl(endpoint, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
        });
        if (!response.ok) {
          const error = "RPC HTTP " + response.status;
          failures.push(error);
          if (response.status === 401 || response.status === 403) {
            unavailableRpcEndpoints.set(endpoint, now() + 5 * 60 * 1000);
            break;
          }
          if (response.status === 429 || response.status === 503) {
            if (endpoints.length > 1) {
              unavailableRpcEndpoints.set(endpoint, now() + 30 * 1000);
              break;
            }
            if (attempt < 2) {
              const retryAfter = Number(response.headers.get("retry-after"));
              const delay = Number.isFinite(retryAfter) && retryAfter > 0
                ? Math.min(1500, retryAfter * 1000)
                : 300 * (2 ** attempt);
              await sleepImpl(delay);
              continue;
            }
            unavailableRpcEndpoints.set(endpoint, now() + 30 * 1000);
            break;
          }
          if (/^(408|425|500|502|504)$/.test(String(response.status))) break;
          if (endpoints.length > 1) break;
          throw new Error(error);
        }

        const payload = await response.json();
        if (payload.error) {
          const message = String(payload.error.message || "RPC error").slice(0, 240);
          failures.push("RPC error: " + message);
          if (/rate.?limit|too many requests|quota|daily limit|timeout|temporar|overload/i.test(message)) {
            if (endpoints.length > 1) {
              unavailableRpcEndpoints.set(endpoint, now() + 30 * 1000);
              break;
            }
            if (attempt < 2) {
              await sleepImpl(300 * (2 ** attempt));
              continue;
            }
            unavailableRpcEndpoints.set(endpoint, now() + 30 * 1000);
            break;
          }
          const error = new Error(message);
          if (/missing trie node|header not found|historical state unavailable|pruned state|state is not available/i.test(message)) {
            error.providerSpecific = true;
          } else {
            error.nonRetryable = true;
          }
          throw error;
        }
        if (payload.result === undefined) throw new Error("RPC response has no result");
        return payload.result;
      } catch (error) {
        failures.push(String(error?.message || error).slice(0, 240));
        if ((error?.nonRetryable === true && error?.providerSpecific !== true) || endpoints.length === 1) throw error;
        break;
      }
    }
  }
  throw new Error("All configured BNB RPC endpoints failed: " + failures.join(" | "));
}

function nativeMarketsFromEnv(env) {
  const normalized = { "0xa07c5b74c9b40447a954e1466938b865b6bbea36": 18 };
  if (!env.NATIVE_MARKETS_JSON) return normalized;
  const parsed = JSON.parse(env.NATIVE_MARKETS_JSON);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("NATIVE_MARKETS_JSON must be an address-to-decimals object");
  }
  for (const [address, decimals] of Object.entries(parsed)) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(address) ||
        !Number.isInteger(Number(decimals)) || Number(decimals) < 0 || Number(decimals) > 36) {
      throw new Error("NATIVE_MARKETS_JSON contains an invalid market or decimals value");
    }
    normalized[address.toLowerCase()] = Number(decimals);
  }
  return normalized;
}

async function getState(db, key) {
  const row = await db.prepare("SELECT value FROM indexer_state WHERE key = ?").bind(key).first();
  return row ? row.value : null;
}

async function setState(db, key, value) {
  await db.prepare(
    "INSERT INTO indexer_state(key,value,updated_at) VALUES(?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at"
  ).bind(key, String(value), new Date().toISOString()).run();
}

function accountFromLog(log, eventName) {
  return decodeVTokenEventAccount(log, eventName);
}

export async function persistLogs(db, logs, marketMap) {
  const eventStatements = [];
  const accountRanges = new Map();
  for (const log of logs) {
    const market = String(log.address || "").toLowerCase();
    const symbol = marketMap.get(market);
    if (!symbol || !Array.isArray(log.topics)) continue;
    const eventName = Object.entries(EVENT_TOPICS).find(([, topic]) =>
      topic !== "0" && topic.toLowerCase() === String(log.topics[0]).toLowerCase()
    )?.[0];
    if (!eventName) continue;
    const participants = decodeVTokenEventAccounts(log, eventName);
    const eventAccount = accountFromLog(log, eventName);
    if (!participants.length && !eventAccount) continue;
    const blockNumber = Number(BigInt(log.blockNumber));
    if (eventAccount) eventStatements.push(db.prepare(
      "INSERT OR IGNORE INTO indexed_events(tx_hash,log_index,block_number,market_address,market_symbol,event_name,account_address) VALUES(?,?,?,?,?,?,?)"
    ).bind(String(log.transactionHash).toLowerCase(), Number(BigInt(log.logIndex)), blockNumber, market, symbol, eventName, eventAccount));
    for (const account of participants) {
      const range = accountRanges.get(account);
      if (range) {
        range.firstSeenBlock = Math.min(range.firstSeenBlock, blockNumber);
        range.lastSeenBlock = Math.max(range.lastSeenBlock, blockNumber);
      } else accountRanges.set(account, { firstSeenBlock: blockNumber, lastSeenBlock: blockNumber });
    }
  }
  let eventsSaved = 0;
  for (let i = 0; i < eventStatements.length; i += 80) {
    const results = await db.batch(eventStatements.slice(i, i + 80));
    for (const result of results) if (Number(result?.meta?.changes || 0) > 0) eventsSaved++;
  }
  const accountStatements = [];
  for (const [account, range] of accountRanges) accountStatements.push(db.prepare(
    "INSERT INTO indexed_accounts(address,first_seen_block,last_seen_block,event_count) " +
    "VALUES(?,?,?,(SELECT COUNT(*) FROM indexed_events WHERE account_address=?)) " +
    "ON CONFLICT(address) DO UPDATE SET first_seen_block=MIN(first_seen_block,excluded.first_seen_block), " +
    "last_seen_block=MAX(last_seen_block,excluded.last_seen_block), " +
    "event_count=(SELECT COUNT(*) FROM indexed_events WHERE account_address=?) " +
    "WHERE first_seen_block>excluded.first_seen_block OR last_seen_block<excluded.last_seen_block OR " +
    "event_count<>(SELECT COUNT(*) FROM indexed_events WHERE account_address=?)"
  ).bind(account, range.firstSeenBlock, range.lastSeenBlock, account, account, account));
  let accountsTouched = 0;
  for (let i = 0; i < accountStatements.length; i += 80) {
    const results = await db.batch(accountStatements.slice(i, i + 80));
    for (const result of results) if (Number(result?.meta?.changes || 0) > 0) accountsTouched++;
  }
  return { eventsSaved, accountsTouched, uniqueAccounts: accountRanges.size };
}
export function selectSafeBlock({ latest, finalized, finalityBlocks = 15 }) {
  if (!Number.isSafeInteger(latest) || latest < 0) {
    throw new Error("RPC returned an invalid latest block number");
  }
  if (finalized?.number != null) {
    try {
      const candidate = Number(BigInt(finalized.number));
      if (Number.isSafeInteger(candidate) && candidate >= 0 && candidate <= latest) {
        return candidate;
      }
    } catch {
      // Ignore malformed or cross-provider finalized values and use bounded depth.
    }
  }
  const configuredDepth = Number(finalityBlocks || 15);
  const depth = Number.isInteger(configuredDepth)
    ? Math.max(1, Math.min(200, configuredDepth)) : 15;
  return Math.max(0, latest - depth);
}

async function getSafeBlock(env) {
  const chainIdHex = await rpc(env, "eth_chainId", []);
  if (BigInt(chainIdHex) !== 56n) {
    throw new Error("Configured RPC is not BNB Smart Chain (chainId 56)");
  }
  const latestHex = await rpc(env, "eth_blockNumber", []);
  const latest = Number(BigInt(latestHex));
  if (!Number.isSafeInteger(latest) || latest < 0) {
    throw new Error("RPC returned an invalid latest block number");
  }
  let finalized = null;
  try {
    finalized = await rpc(env, "eth_getBlockByNumber", ["finalized", false]);
  } catch {
    // Providers may not support the finalized tag; bounded-depth fallback is safe.
  }
  const safeBlock = selectSafeBlock({
    latest,
    finalized,
    finalityBlocks: env.FINALITY_BLOCKS
  });
  return { latest, safeBlock, blockTag: "0x" + safeBlock.toString(16) };
}

function classifyHealthScanError(error) {
  const message = String(error?.message || error || "");
  const statuses = [...message.matchAll(/(?:RPC )?HTTP (\d{3})/g)].map(match => match[1]);
  if (statuses.length) return "rpc_http_" + statuses.sort()[0];
  if (/not configured/i.test(message)) return "rpc_not_configured";
  if (/rate.?limit|too many requests/i.test(message)) return "rpc_rate_limited";
  if (/timeout|timed out|deadline/i.test(message)) return "rpc_timeout";
  if (/fetch failed|network|socket|connection/i.test(message)) return "rpc_network_error";
  if (/malformed|truncated|invalid ABI|no result/i.test(message)) return "rpc_malformed_response";
  if (/revert|execution reverted/i.test(message)) return "eth_call_reverted";
  return "rpc_error_other";
}

export async function scanCandidateHealth(env, limit, offset, priorityAddresses = []) {
  if (!env.DB) throw new Error("D1 binding DB is missing");
  const { latest, safeBlock, blockTag } = await getSafeBlock(env);
  const rows = limit > 0 ? await env.DB.prepare(
    "SELECT address FROM indexed_accounts ORDER BY last_seen_block DESC LIMIT ? OFFSET ?"
  ).bind(limit, offset).all() : { results: [] };
  const roundRobinAddresses = (rows.results || []).map(row => row.address);
  const candidates = mergeHealthScanCandidates({
    priorityAddresses,
    roundRobinAddresses,
    batchSize: limit + priorityAddresses.length
  }).map(address => ({ address }));
  let scanned = 0;
  let errors = 0;
  const errorSummary = {};
  const errorSamples = [];
  let shortfall = 0;
  let accountsWithDebt = 0;
  let accountsWithCollateral = 0;
  let positionDetailsScanned = 0;
  let positionRefreshErrors = 0;
  const positionRefreshErrorSamples = [];
  let shortfallAccountsWithDebtAndCollateral = 0;
  const now = new Date().toISOString();
  const nativeMarkets = nativeMarketsFromEnv(env);
  const configuredConcurrency = Number(env.HEALTH_SCAN_CONCURRENCY || 3);
  const concurrency = Number.isInteger(configuredConcurrency)
    ? Math.max(1, Math.min(6, configuredConcurrency)) : 3;

  // Parallelize only independent read-only account RPC work. Keep D1 writes
  // serialized below to avoid multiplying write pressure or changing ordering.
  const outcomes = await runBounded(candidates, async row => {
    const address = String(row.address || "").toLowerCase();
    if (!/^0x[a-f0-9]{40}$/.test(address)) throw new Error("Invalid account address");
    const callData = "0x5ec88c79" + address.slice(2).padStart(64, "0");
    const result = await rpc(env, "eth_call", [
      { to: CORE_COMPTROLLER, data: callData },
      blockTag
    ]);
    if (typeof result !== "string" || !/^0x[0-9a-fA-F]{192}$/.test(result)) {
      throw new Error("Malformed getAccountLiquidity response");
    }
    const words = result.slice(2).match(/.{64}/g);
    const errorCode = BigInt("0x" + words[0]);
    const liquidity = BigInt("0x" + words[1]);
    const accountShortfall = BigInt("0x" + words[2]);
    if (errorCode !== 0n) throw new Error("Comptroller returned error code " + errorCode);
    // A healthy account cannot be a liquidation candidate at this pinned block.
    // Avoid expanding all supplied/borrowed markets unless Comptroller reports shortfall.
    let positionSnapshot = null;
    let positionRefreshError = "";
    let summary = {
      debtMarketCount: 0, collateralMarketCount: 0,
      hasDebt: false, hasCollateral: false, hasDebtAndCollateral: false
    };
    if (accountShortfall > 0n) {
      const accountRpc = (method, params) => rpc(env, method, params);
      const positionResult = await readPositionsSafely(() => readAccruedAccountPositions({
        rpc: accountRpc,
        multicall: (calls, pinnedBlockTag) => multicall3(accountRpc, calls, pinnedBlockTag),
        comptroller: CORE_COMPTROLLER,
        account: address,
        blockTag,
        nativeMarkets
      }));
      positionSnapshot = positionResult.snapshot;
      positionRefreshError = positionResult.error;
      if (positionSnapshot) summary = summarizeAccruedPositions(positionSnapshot.positions);
    }
    return {
      address, errorCode, liquidity, accountShortfall,
      positionSnapshot, positionRefreshError, summary,
      status: accountShortfall > 0n ? "shortfall" : "healthy"
    };
  }, concurrency);

  for (const outcome of outcomes) {
    if (outcome.status !== "fulfilled") {
      errors++;
      const category = classifyHealthScanError(outcome.error);
      errorSummary[category] = (errorSummary[category] || 0) + 1;
      if (errorSamples.length < 3) {
        const message = String(outcome.error || "Unknown health scan error")
          .replace(/https?:\/\/[^\s]+/gi, "[rpc-endpoint-redacted]")
          .replace(/[?&](?:key|token|apikey|api_key)=[^&\s]+/gi, "[credential-redacted]")
          .slice(0, 320);
        errorSamples.push({ category, message });
      }
      continue;
    }
    const item = outcome.value;
    const { address, errorCode, liquidity, accountShortfall, positionSnapshot, positionRefreshError, summary, status } = item;
    const { debtMarketCount, collateralMarketCount, hasDebt, hasCollateral, hasDebtAndCollateral } = summary;
    if (positionRefreshError) {
      positionRefreshErrors++;
      if (positionRefreshErrorSamples.length < 3) {
        positionRefreshErrorSamples.push({ address, message: positionRefreshError });
      }
    }
    if (positionSnapshot) {
      await env.DB.prepare(
        "INSERT INTO indexed_account_positions(address,block_number,debt_market_count,collateral_market_count,positions_json,scanned_at) " +
        "VALUES(?,?,?,?,?,?) ON CONFLICT(address,block_number) DO UPDATE SET " +
        "debt_market_count=excluded.debt_market_count,collateral_market_count=excluded.collateral_market_count," +
        "positions_json=excluded.positions_json,scanned_at=excluded.scanned_at " +
        "WHERE indexed_account_positions.debt_market_count<>excluded.debt_market_count OR " +
        "indexed_account_positions.collateral_market_count<>excluded.collateral_market_count OR " +
        "indexed_account_positions.positions_json<>excluded.positions_json"
      ).bind(
        address, safeBlock, debtMarketCount, collateralMarketCount,
        JSON.stringify(positionSnapshot.positions), now
      ).run();
      positionDetailsScanned++;
    }
    await env.DB.prepare(
      "INSERT INTO indexed_account_health(address,block_number,error_code,liquidity_raw,shortfall_raw,health_status,scanned_at) " +
      "VALUES(?,?,?,?,?,?,?) ON CONFLICT(address) DO UPDATE SET " +
      "block_number=excluded.block_number,error_code=excluded.error_code,liquidity_raw=excluded.liquidity_raw," +
      "shortfall_raw=excluded.shortfall_raw,health_status=excluded.health_status,scanned_at=excluded.scanned_at " +
      "WHERE indexed_account_health.block_number<>excluded.block_number OR indexed_account_health.error_code<>excluded.error_code OR " +
      "indexed_account_health.liquidity_raw<>excluded.liquidity_raw OR indexed_account_health.shortfall_raw<>excluded.shortfall_raw OR " +
      "indexed_account_health.health_status<>excluded.health_status"
    ).bind(
      address, safeBlock, errorCode.toString(), liquidity.toString(),
      accountShortfall.toString(), status, now
    ).run();
    scanned++;
    if (hasDebt) accountsWithDebt++;
    if (hasCollateral) accountsWithCollateral++;
    if (status === "shortfall") {
      shortfall++;
      if (hasDebtAndCollateral) shortfallAccountsWithDebtAndCollateral++;
    }
  }

  return {
    status: "scanned",
    chainId: 56,
    latestBlock: latest,
    evaluatedAtBlock: safeBlock,
    offset,
    requested: candidates.length,
    priorityRequested: priorityAddresses.length,
    candidates: candidates.length,
    concurrency,
    readMode: "bounded_parallel",
    persistenceMode: "serialized",
    positionDetailsScanned,
    positionRefreshErrors,
    positionRefreshErrorSamples,
    scanned,
    rpcErrors: errors,
    rpcErrorSummary: errorSummary,
    rpcErrorSamples: errorSamples,
    shortfallAccounts: shortfall,
    accountsWithDebt,
    accountsWithCollateral,
    shortfallAccountsWithDebtAndCollateral,
    note: "Only accounts with same-block accrued debt and collateral positions plus a positive Comptroller shortfall are returned as debt candidates. The Comptroller shortfall view may use stored market accounting while position reads simulate accrual; re-evaluate with transaction-level state before acting. This is screening only, not authorization or profitability proof."
  };
}

export function normalizeChunkBlocks(value) {
  const configured = Number(value || 100);
  return Number.isInteger(configured)
    ? Math.max(1, Math.min(30_000, configured))
    : 100;
}

export function normalizeMarketsPerCycle(value) {
  const configured = Number(value || 10);
  return Number.isInteger(configured)
    ? Math.max(1, Math.min(55, configured))
    : 5;
}

async function runOneChunk(env) {
  if (!env.DB) throw new Error("D1 binding DB is missing");
  const db = env.DB;
  const { latest, safeBlock: safeLatest } = await getSafeBlock(env);

  const pendingFromText = await getState(db, "pending_from_block");
  const pendingToText = await getState(db, "pending_to_block");
  const pendingSafeText = await getState(db, "pending_safe_block");
  const hasPendingRange = pendingFromText !== null && pendingFromText !== "" &&
    pendingToText !== null && pendingToText !== "" &&
    pendingSafeText !== null && pendingSafeText !== "";

  const safeBlockForMarkets = hasPendingRange ? Number(pendingSafeText) : safeLatest;
  if (!Number.isSafeInteger(safeBlockForMarkets) || safeBlockForMarkets < 0) {
    throw new Error("Stored pending safe block is invalid; refusing to process market batches");
  }
  const marketBlockTag = "0x" + safeBlockForMarkets.toString(16);
  const markets = await getCoreMarketsFromComptroller({
    rpc: (method, params) => rpc(env, method, params),
    db,
    comptroller: CORE_COMPTROLLER,
    blockTag: marketBlockTag
  });
  if (!markets.length) throw new Error("No BNB Core markets returned by the pinned Comptroller");
  markets.sort((a, b) => String(a.address).localeCompare(String(b.address)));

  let cursorText = await getState(db, "cursor_block");
  if (cursorText === null) {
    if (env.START_BLOCK === undefined || !/^\d+$/.test(String(env.START_BLOCK))) {
      throw new Error("Set START_BLOCK to a verified historical starting block before enabling indexing");
    }
    const initial = Number(env.START_BLOCK);
    if (!Number.isSafeInteger(initial) || initial < 0) {
      throw new Error("START_BLOCK must be a non-negative safe integer");
    }
    await setState(db, "start_block", initial);
    await setState(db, "cursor_block", initial - 1);
    cursorText = String(initial - 1);
  }

  const cursor = Number(cursorText);
  if (!Number.isSafeInteger(cursor) || cursor < -1) {
    throw new Error("Stored cursor_block is invalid; refusing to advance the index");
  }

  let fromBlock;
  let toBlock;
  if (hasPendingRange) {
    fromBlock = Number(pendingFromText);
    toBlock = Number(pendingToText);
    if (!Number.isSafeInteger(fromBlock) || !Number.isSafeInteger(toBlock) ||
        fromBlock !== cursor + 1 || toBlock < fromBlock) {
      throw new Error("Stored pending block range is inconsistent with cursor; refusing to advance");
    }
    const storedAddressesText = await getState(db, "pending_market_addresses");
    let storedAddresses;
    try { storedAddresses = JSON.parse(storedAddressesText || "[]"); } catch {
      throw new Error("Stored pending market manifest is invalid; refusing to advance");
    }
    const currentAddresses = markets.map(m => String(m.address).toLowerCase());
    if (!Array.isArray(storedAddresses) ||
        JSON.stringify(storedAddresses) !== JSON.stringify(currentAddresses)) {
      throw new Error("Pinned market set changed during a pending chunk; refusing to advance cursor");
    }
  } else {
    const chunk = normalizeChunkBlocks(env.CHUNK_BLOCKS);
    fromBlock = cursor + 1;
    if (fromBlock > safeLatest) {
      return { status: "caught_up", latest, safeLatest, cursor, markets: markets.length, events: 0, accounts: 0 };
    }
    toBlock = Math.min(safeLatest, fromBlock + chunk - 1);
    const checkpointAt = new Date().toISOString();
    await db.batch([
      ["pending_from_block", fromBlock],
      ["pending_to_block", toBlock],
      ["pending_safe_block", safeBlockForMarkets],
      ["pending_market_addresses", JSON.stringify(markets.map(m => String(m.address).toLowerCase()))],
      ["market_offset", 0]
    ].map(([key, value]) => db.prepare(
      "INSERT INTO indexer_state(key,value,updated_at) VALUES(?,?,?) " +
      "ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at"
    ).bind(key, String(value), checkpointAt)));
  }

  const marketOffset = Number(await getState(db, "market_offset") || 0);
  if (!Number.isSafeInteger(marketOffset) || marketOffset < 0 || marketOffset >= markets.length) {
    throw new Error("Stored market_offset is invalid; refusing to advance cursor");
  }
  const marketsPerCycle = normalizeMarketsPerCycle(env.MARKETS_PER_CYCLE);
  const marketBatch = markets.slice(marketOffset, marketOffset + marketsPerCycle);
  const marketMap = new Map(marketBatch.map(m => [m.address, m.symbol]));
  await db.batch(marketBatch.map(m => db.prepare(
    "INSERT INTO indexed_markets(address,symbol,updated_at) VALUES(?,?,?) " +
    "ON CONFLICT(address) DO UPDATE SET symbol=excluded.symbol,updated_at=excluded.updated_at " +
    "WHERE indexed_markets.symbol<>excluded.symbol"
  ).bind(m.address, m.symbol, new Date().toISOString())));

  const topics = Object.values(EVENT_TOPICS).filter(t => t !== "0");
  if (topics.length !== 5) {
    throw new Error("Event topic constants are not configured; refusing to advance the index cursor");
  }

  // Process only a bounded subset of markets per scheduled invocation. Persist
  // each completed subset idempotently; keep the block cursor fixed until every
  // market in the pinned manifest has been scanned successfully.
  const logs = await fetchMarketLogs({
    rpc: (method, params) => rpc(env, method, params),
    markets: marketBatch,
    fromBlock,
    toBlock,
    topics,
    batchSize: 10,
    maxRequests: 20
  });
  const canonicalLogs = logs.filter(log => log?.removed !== true);
  const marketSet = new Set(marketBatch.map(m => m.address));
  for (const log of canonicalLogs) {
    const market = String(log?.address || "").toLowerCase();
    if (!marketSet.has(market)) throw new Error("RPC returned a log for an unrequested market; cursor was not advanced");
    const topic = String(log?.topics?.[0] || "").toLowerCase();
    const eventName = Object.entries(EVENT_TOPICS).find(([, value]) => value.toLowerCase() === topic)?.[0];
    if (!eventName) throw new Error("RPC returned an unexpected event topic; cursor was not advanced");
    if (!validateVTokenEventLog(log, eventName)) {
      throw new Error("Malformed " + eventName + " log; cursor was not advanced");
    }
    const blockNumber = Number(BigInt(log.blockNumber));
    if (!Number.isSafeInteger(blockNumber) || blockNumber < fromBlock || blockNumber > toBlock) {
      throw new Error("RPC returned a log outside the requested block range; cursor was not advanced");
    }
  }

  const persisted = await persistLogs(db, canonicalLogs, marketMap);
  const nextMarketOffset = marketOffset + marketBatch.length;
  if (nextMarketOffset < markets.length) {
    await setState(db, "market_offset", nextMarketOffset);
    return {
      status: "indexing_markets",
      fromBlock,
      toBlock,
      latest,
      safeLatest: safeBlockForMarkets,
      marketsTotal: markets.length,
      marketsCompleted: nextMarketOffset,
      eventsSaved: persisted.eventsSaved,
      accountRowsTouched: persisted.accountsTouched,
      cursorAdvanced: false
    };
  }

  // All markets have completed the same pinned block range. Only now advance
  // the durable cursor and clear the resumable checkpoint.
  const completedAt = new Date().toISOString();
  await db.batch([
    ["cursor_block", toBlock],
    ["market_offset", 0],
    ["pending_from_block", ""],
    ["pending_to_block", ""],
    ["pending_safe_block", ""],
    ["pending_market_addresses", ""],
    ["last_run_at", completedAt]
  ].map(([key, value]) => db.prepare(
    "INSERT INTO indexer_state(key,value,updated_at) VALUES(?,?,?) " +
    "ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at"
  ).bind(key, String(value), completedAt)));
  return {
    status: "indexed",
    fromBlock,
    toBlock,
    latest,
    safeLatest: safeBlockForMarkets,
    markets: markets.length,
    eventsSaved: persisted.eventsSaved,
    accountRowsTouched: persisted.accountsTouched
  };
}

async function runOpportunityScan(env, blockNumber, candidateLimit = 3) {
  const missing = [];
  const fundingMode = String(env.OPPORTUNITY_FUNDING_MODE || "venus_flashloan").trim().toLowerCase();
  if (fundingMode !== "venus_flashloan" && fundingMode !== "pancake_v2_flashswap") missing.push("OPPORTUNITY_FUNDING_MODE must be venus_flashloan or pancake_v2_flashswap");
  if (!/^0x[0-9a-fA-F]{40}$/.test(env.EXECUTOR_ADDRESS || "")) missing.push("valid EXECUTOR_ADDRESS");
  if (!/^0x[0-9a-fA-F]{40}$/.test(env.EXECUTOR_CALLER_ADDRESS || "")) missing.push("valid EXECUTOR_CALLER_ADDRESS");
  if (!env.DEX_ROUTER_ALLOWLIST_JSON) missing.push("DEX_ROUTER_ALLOWLIST_JSON");
  if (fundingMode === "pancake_v2_flashswap") {
    if (!/^0x[0-9a-fA-F]{40}$/.test(env.PANCAKE_V2_FACTORY || "")) missing.push("valid PANCAKE_V2_FACTORY");
    if (!/^0x[0-9a-fA-F]{40}$/.test(env.PANCAKE_PAIR_TOKEN || "")) missing.push("valid PANCAKE_PAIR_TOKEN");
  }
  try {
    if (BigInt(env.MAX_FEE_PER_GAS_WEI || "0") <= 0n) missing.push("MAX_FEE_PER_GAS_WEI (> 0)");
  } catch { missing.push("valid MAX_FEE_PER_GAS_WEI"); }
  try {
    if (BigInt(env.MINIMUM_PROFIT_USD_WAD || "0") <= 0n) missing.push("MINIMUM_PROFIT_USD_WAD (> 0)");
  } catch { missing.push("valid MINIMUM_PROFIT_USD_WAD"); }
  try {
    if (BigInt(env.MAX_GAS_LIMIT || "0") <= 0n) missing.push("MAX_GAS_LIMIT (> 0)");
  } catch { missing.push("valid MAX_GAS_LIMIT"); }
  try {
    if (BigInt(env.MAX_REPAY_USD_WAD || "0") <= 0n) missing.push("MAX_REPAY_USD_WAD (> 0)");
  } catch { missing.push("valid MAX_REPAY_USD_WAD"); }
  if (missing.length) return { status: "not_configured", missing, execution: "disabled", checked: 0 };

  const routers = parseAddressListJson(env.DEX_ROUTER_ALLOWLIST_JSON, "DEX_ROUTER_ALLOWLIST_JSON");
  const bridges = parseAddressListJson(env.DEX_BRIDGE_TOKENS_JSON || "[]", "DEX_BRIDGE_TOKENS_JSON");
  if (!routers.length) return { status: "not_configured", missing: ["at least one reviewed DEX router"], execution: "disabled", checked: 0 };
  const blockTag = "0x" + Number(blockNumber).toString(16);
  const totalRow = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM indexed_account_health h " +
    "JOIN indexed_account_positions p ON p.address=h.address AND p.block_number=h.block_number " +
    "WHERE h.block_number=? AND h.health_status='shortfall' AND p.debt_market_count>0 AND p.collateral_market_count>0"
  ).bind(blockNumber).first();
  const total = Number(totalRow?.n || 0);
  if (!total) {
    await setState(env.DB, "opportunity_scan_offset", 0);
    return { status: "no_shortfall_candidates", blockNumber, candidates: 0, checked: 0, execution: "disabled" };
  }
  const storedOffset = Number(await getState(env.DB, "opportunity_scan_offset") || 0);
  const window = getNextHealthScanWindow({ total, offset: storedOffset, batchSize: candidateLimit });
  const rows = await env.DB.prepare(
    "SELECT h.address FROM indexed_account_health h " +
    "JOIN indexed_account_positions p ON p.address=h.address AND p.block_number=h.block_number " +
    "WHERE h.block_number=? AND h.health_status='shortfall' AND p.debt_market_count>0 AND p.collateral_market_count>0 " +
    "ORDER BY h.scanned_at ASC, h.address ASC LIMIT ? OFFSET ?"
  ).bind(blockNumber, window.limit, window.offset).all();
  const candidates = (rows.results || []).map(row => row.address);
  const maxChecksValue = Number(env.MAX_OPPORTUNITY_CHECKS || 10);
  const maxChecks = Number.isInteger(maxChecksValue) ? Math.max(1, Math.min(100, maxChecksValue)) : 10;
  const slippageValue = Number(env.SLIPPAGE_BPS || 100);
  const slippageBps = Number.isInteger(slippageValue) ? Math.max(0, Math.min(2_000, slippageValue)) : 100;
  const result = await scanAutonomousOpportunityBatch({
    rpc: (method, params) => rpc(env, method, params),
    blockTag,
    candidates,
    executor: env.EXECUTOR_ADDRESS,
    executorCaller: env.EXECUTOR_CALLER_ADDRESS,
    allowedRouters: routers,
    bridgeTokens: bridges,
    fundingMode,
    pancakeFactory: env.PANCAKE_V2_FACTORY,
    pancakePairToken: env.PANCAKE_PAIR_TOKEN,
    nativeMarkets: nativeMarketsFromEnv(env),
    minimumProfitUsdWad: env.MINIMUM_PROFIT_USD_WAD,
    maxGasLimit: env.MAX_GAS_LIMIT,
    maxRepayUsdWad: env.MAX_REPAY_USD_WAD,
    minExecutorProfitRaw: env.MIN_EXECUTOR_PROFIT_RAW || "1",
    slippageBps,
    maxFeePerGasWei: env.MAX_FEE_PER_GAS_WEI,
    gasBufferBps: Number(env.GAS_BUFFER_BPS || 12_000),
    maxChecks
  });

  const now = new Date().toISOString();
  const statements = [];
  for (const item of result.results || []) {
    const borrower = String(item.borrower || "").toLowerCase();
    const borrowedMarket = String(item.borrowedMarket || "").toLowerCase();
    const collateralMarket = String(item.collateralMarket || "").toLowerCase();
    const router = String(item.router || "").toLowerCase();
    const path = Array.isArray(item.swapPath) ? item.swapPath.map(x => String(x).toLowerCase()) : [];
    if (!/^0x[a-f0-9]{40}$/.test(borrower) ||
        !/^0x[a-f0-9]{40}$/.test(borrowedMarket) ||
        !/^0x[a-f0-9]{40}$/.test(collateralMarket) ||
        !/^0x[a-f0-9]{40}$/.test(router)) continue;
    const fundingMode = String(item.fundingMode || "venus_flashloan");
    const pairToken = String(item.pairToken || "").toLowerCase();
    const id = [blockNumber, fundingMode, pairToken, borrower, borrowedMarket, collateralMarket, router, path.join(",")].join(":");
    statements.push(env.DB.prepare(
      "INSERT INTO indexed_opportunity_checks(id,block_number,borrower,borrowed_market,collateral_market,router,swap_path,status,net_profit_usd_wad,result_json,scanned_at) " +
      "VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,net_profit_usd_wad=excluded.net_profit_usd_wad,result_json=excluded.result_json,scanned_at=excluded.scanned_at"
    ).bind(
      id, blockNumber, borrower, borrowedMarket, collateralMarket, router,
      JSON.stringify(path), String(item.status || "rejected"),
      item.netProfitUsdWad == null ? null : String(item.netProfitUsdWad),
      JSON.stringify(item), now
    ));
  }
  for (let i = 0; i < statements.length; i += 80) {
    await env.DB.batch(statements.slice(i, i + 80));
  }
  await setState(env.DB, "opportunity_scan_offset", window.nextOffset);
  await setState(env.DB, "last_opportunity_scan_at", now);
  return {
    ...result,
    candidateWindow: { total, offset: window.offset, requested: window.limit, nextOffset: window.nextOffset },
    persisted: statements.length
  };
}

async function acquireScheduledCycleLock(db) {
  const now = Date.now();
  const leaseUntil = String(now + 10 * 60 * 1000);
  const result = await db.prepare(
    "INSERT INTO indexer_state(key,value,updated_at) VALUES('scheduled_cycle_lock',?,?) " +
    "ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at " +
    "WHERE CAST(indexer_state.value AS INTEGER) < ?"
  ).bind(leaseUntil, new Date(now).toISOString(), now).run();
  return Number(result?.meta?.changes || 0) > 0 ? leaseUntil : null;
}

async function releaseScheduledCycleLock(db, leaseUntil) {
  await db.prepare(
    "UPDATE indexer_state SET value='0',updated_at=? WHERE key='scheduled_cycle_lock' AND value=?"
  ).bind(new Date().toISOString(), leaseUntil).run();
}

export function createHealthScanEnv(env) {
  // Health and opportunity checks only need recent pinned state. Keep them
  // off the archive RPC used by historical eth_getLogs backfill.
  return {
    ...env,
    SOLIDRPC_BSC_RPC_URL: "",
    BSC_RPC_URL: String(env.HEALTH_SCAN_RPC_URL || env.BSC_RPC_URL || "").trim(),
    BSC_RPC_URLS: String(env.HEALTH_SCAN_RPC_URLS || "").trim()
  };
}

export async function readPositionsSafely(readPositions) {
  try {
    return { snapshot: await readPositions(), error: "" };
  } catch (error) {
    return {
      snapshot: null,
      error: String(error?.message || error)
        .replace(/https?:\/\/[^\s]+/gi, "[rpc-endpoint-redacted]")
        .replace(/[?&](?:key|token|apikey|api_key)=[^&\s]+/gi, "[credential-redacted]")
        .slice(0, 320)
    };
  }
}

export async function runIndexingSafely(runIndexing) {
  try {
    return { status: "completed", result: await runIndexing(), error: "" };
  } catch (error) {
    return {
      status: "deferred",
      result: null,
      error: String(error?.message || error).slice(0, 1000)
    };
  }
}

export function buildShortfallPriorityQuery() {
  return `SELECT address
    FROM indexed_account_health
    WHERE health_status='shortfall'
      AND julianday(scanned_at) <= julianday('now', '-10 minutes')
    ORDER BY length(shortfall_raw) DESC, shortfall_raw DESC, scanned_at ASC, address ASC
    LIMIT ?`;
}

async function runScheduledScanCycle(env, batchSize = Number(env.HEALTH_SCAN_BATCH_SIZE || 5)) {
  if (!env.DB) throw new Error("D1 binding DB is missing");
  const leaseUntil = await acquireScheduledCycleLock(env.DB);
  if (!leaseUntil) {
    await setState(env.DB, "last_scheduled_skip_at", new Date().toISOString());
    return { status: "already_running", execution: "disabled" };
  }
  const startedAt = new Date().toISOString();
  try {
    await setState(env.DB, "last_scheduled_attempt_at", startedAt);
    const indexingOutcome = await runIndexingSafely(() => runOneChunk(env));
    const indexing = indexingOutcome.result || {
      status: "deferred",
      error: indexingOutcome.error,
      execution: "disabled"
    };
    const indexingAt = new Date().toISOString();
    await env.DB.batch([
      ["last_indexing_status", indexingOutcome.status],
      ["last_indexing_error", indexingOutcome.error],
      ["last_indexing_error_at", indexingOutcome.error ? indexingAt : ""]
    ].map(([key, value]) => env.DB.prepare(
      "INSERT INTO indexer_state(key,value,updated_at) VALUES(?,?,?) " +
      "ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at"
    ).bind(key, String(value), indexingAt)));
    const healthEnv = createHealthScanEnv(env);
    const countRow = await env.DB.prepare("SELECT COUNT(*) AS n FROM indexed_accounts").first();
    const totalCandidates = Number(countRow?.n || 0);
    const storedOffset = Number(await getState(env.DB, "health_scan_offset") || 0);
    const priorityLimit = Math.min(2, batchSize);
    const priorityRows = priorityLimit > 0 ? await env.DB.prepare(
      buildShortfallPriorityQuery()
    ).bind(priorityLimit).all() : { results: [] };
    const priorityAddresses = (priorityRows.results || []).map(row => row.address);
    const roundRobinBatchSize = Math.max(1, batchSize - priorityAddresses.length);
    const window = getNextHealthScanWindow({ total: totalCandidates, offset: storedOffset, batchSize: roundRobinBatchSize });
    const health = window.limit > 0 || priorityAddresses.length > 0
      ? await scanCandidateHealth(healthEnv, window.limit, window.offset, priorityAddresses)
      : { status: "no_candidates", chainId: 56, candidates: 0, requested: 0, priorityRequested: 0, scanned: 0, shortfallAccounts: 0 };
    const healthRpcErrors = Number(health.rpcErrors || 0);
    const nextHealthScanOffset = getNextHealthScanOffset({ window, rpcErrors: healthRpcErrors });
    // Persist scan-attempt telemetry and keep the checkpoint on this batch if
    // even one account failed. Successful per-account writes are idempotent.
    await env.DB.batch([
      ["health_scan_offset", nextHealthScanOffset],
      ["last_health_scan_batch_offset", window.offset],
      ["last_health_scan_requested", health.requested || 0],
      ["last_health_scan_priority_requested", health.priorityRequested || 0],
      ["last_health_scan_scanned", health.scanned || 0],
      ["last_health_scan_rpc_errors", healthRpcErrors],
      ["last_health_scan_error_summary", JSON.stringify(health.rpcErrorSummary || {})],
      ["last_health_scan_error_samples", JSON.stringify(health.rpcErrorSamples || [])],
      ["last_health_scan_position_refresh_errors", health.positionRefreshErrors || 0],
      ["last_health_scan_position_refresh_samples", JSON.stringify(health.positionRefreshErrorSamples || [])],
      ["last_health_scan_checkpoint_status", healthRpcErrors > 0 ? "retry_pending" : "advanced"],
      ["last_health_scan_at", new Date().toISOString()]
    ].map(([key, value]) => env.DB.prepare(
      "INSERT INTO indexer_state(key,value,updated_at) VALUES(?,?,?) " +
      "ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at"
    ).bind(key, String(value), new Date().toISOString())));
    const opportunityLimit = Number(env.OPPORTUNITY_CANDIDATE_LIMIT || 3);
    const opportunities = healthRpcErrors > 0
      ? { status: "deferred_health_scan_incomplete", checked: 0, rpcErrors: healthRpcErrors, execution: "disabled" }
      : (health.positionRefreshErrors || 0) > 0
        ? { status: "deferred_position_refresh_errors", checked: 0, execution: "disabled" }
        : Number.isSafeInteger(health.evaluatedAtBlock)
          ? await runOpportunityScan(healthEnv, health.evaluatedAtBlock, Number.isInteger(opportunityLimit) ? Math.max(1, Math.min(20, opportunityLimit)) : 3)
          : { status: "no_health_block", checked: 0, execution: "disabled" };
    const opportunityScanAt = new Date().toISOString();
    await env.DB.batch([
      ["last_opportunity_scan_at", opportunityScanAt],
      ["last_opportunity_scan_status", opportunities.status || "unknown"],
      ["last_opportunity_scan_checked", opportunities.checked || 0],
      ["last_opportunity_scan_missing_config", JSON.stringify(opportunities.missing || [])],
      ["last_opportunity_scan_execution", opportunities.execution || "disabled"]
    ].map(([key, value]) => env.DB.prepare(
      "INSERT INTO indexer_state(key,value,updated_at) VALUES(?,?,?) " +
      "ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at"
    ).bind(key, String(value), opportunityScanAt)));
    const completedAt = new Date().toISOString();
    await setState(env.DB, "last_cycle_error", "");
    await setState(env.DB, "last_cycle_error_at", "");
    await setState(env.DB, "last_cycle_success_at", completedAt);
    await setState(env.DB, "last_scheduled_duration_ms", Date.now() - Date.parse(startedAt));
    return {
      status: "autonomous_opportunity_scan_cycle",
      indexing,
      health,
      opportunities,
      candidateTotal: totalCandidates,
      nextHealthScanOffset,
      execution: "disabled"
    };
  } catch (error) {
    const failedAt = new Date().toISOString();
    const message = String(error?.message || error).slice(0, 1000);
    await setState(env.DB, "last_cycle_error", message);
    await setState(env.DB, "last_cycle_error_at", failedAt);
    await setState(env.DB, "last_scheduled_duration_ms", Date.now() - Date.parse(startedAt));
    throw error;
  } finally {
    await releaseScheduledCycleLock(env.DB, leaseUntil);
  }
}


export function normalizeHealthScanBatchSize(value, fallback = 5) {
  const parsed = Number(value);
  const fallbackValue = Number.isFinite(Number(fallback)) ? Math.floor(Number(fallback)) : 5;
  const normalizedFallback = Math.max(1, Math.min(20, fallbackValue));
  if (!Number.isFinite(parsed)) return normalizedFallback;
  return Math.max(1, Math.min(20, Math.floor(parsed)));
}

export function getScheduledTaskForCron(cron) {
  return cron === "1-59/5 * * * *" ? "health" : "indexing";
}

export function createArchiveIndexingEnv(env) {
  const archivePrimary = String(
    env.BSC_ARCHIVE_RPC_URL || env.SOLIDRPC_BSC_RPC_URL || env.BSC_RPC_URL || ""
  ).trim();
  return {
    ...env,
    SOLIDRPC_BSC_RPC_URL: "",
    BSC_RPC_URL: archivePrimary,
    BSC_RPC_URLS: String(env.BSC_ARCHIVE_RPC_URLS || "").trim()
  };
}

async function acquireScheduledTaskLock(db, key) {
  const now = Date.now();
  const leaseUntil = String(now + 10 * 60 * 1000);
  const result = await db.prepare(
    "INSERT INTO indexer_state(key,value,updated_at) VALUES(?,?,?) " +
    "ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at " +
    "WHERE CAST(indexer_state.value AS INTEGER) < ?"
  ).bind(key, leaseUntil, new Date(now).toISOString(), now).run();
  return Number(result?.meta?.changes || 0) > 0 ? leaseUntil : null;
}

async function releaseScheduledTaskLock(db, key, leaseUntil) {
  await db.prepare(
    "UPDATE indexer_state SET value='0',updated_at=? WHERE key=? AND value=?"
  ).bind(new Date().toISOString(), key, leaseUntil).run();
}

async function runScheduledIndexingCycle(env) {
  if (!env.DB) throw new Error("D1 binding DB is missing");
  const lockKey = "scheduled_indexing_lock";
  const leaseUntil = await acquireScheduledTaskLock(env.DB, lockKey);
  if (!leaseUntil) {
    await setState(env.DB, "last_indexing_skip_at", new Date().toISOString());
    return { status: "already_running", task: "indexing", execution: "disabled" };
  }
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  try {
    await setState(env.DB, "last_indexing_attempt_at", startedAt);
    await setState(env.DB, "last_scheduled_attempt_at", startedAt);
    const archiveEnv = createArchiveIndexingEnv(env);
    const outcome = await runIndexingSafely(() => runOneChunk(archiveEnv));
    const completedAt = new Date().toISOString();
    const indexing = outcome.result || {
      status: "deferred",
      error: outcome.error,
      execution: "disabled"
    };
    await env.DB.batch([
      ["last_indexing_status", outcome.status],
      ["last_indexing_error", outcome.error],
      ["last_indexing_error_at", outcome.error ? completedAt : ""],
      ["last_indexing_duration_ms", Date.now() - startedMs],
      ["last_scheduled_duration_ms", Date.now() - startedMs]
    ].map(([key, value]) => env.DB.prepare(
      "INSERT INTO indexer_state(key,value,updated_at) VALUES(?,?,?) " +
      "ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at"
    ).bind(key, String(value), completedAt)));
    if (outcome.status === "completed") {
      await setState(env.DB, "last_cycle_error", "");
      await setState(env.DB, "last_cycle_error_at", "");
      await setState(env.DB, "last_cycle_success_at", completedAt);
    } else {
      await setState(env.DB, "last_cycle_error", outcome.error);
      await setState(env.DB, "last_cycle_error_at", completedAt);
    }
    return {
      status: "scheduled_indexing_cycle",
      indexing,
      indexingStatus: outcome.status,
      execution: "disabled"
    };
  } catch (error) {
    const failedAt = new Date().toISOString();
    const message = String(error?.message || error).slice(0, 1000);
    await setState(env.DB, "last_indexing_status", "deferred");
    await setState(env.DB, "last_indexing_error", message);
    await setState(env.DB, "last_indexing_error_at", failedAt);
    await setState(env.DB, "last_cycle_error", message);
    await setState(env.DB, "last_cycle_error_at", failedAt);
    await setState(env.DB, "last_indexing_duration_ms", Date.now() - startedMs);
    await setState(env.DB, "last_scheduled_duration_ms", Date.now() - startedMs);
    throw error;
  } finally {
    await releaseScheduledTaskLock(env.DB, lockKey, leaseUntil);
  }
}

async function runScheduledHealthCycle(env, batchSize = Number(env.HEALTH_SCAN_BATCH_SIZE || 5)) {
  if (!env.DB) throw new Error("D1 binding DB is missing");
  const lockKey = "scheduled_health_lock";
  const leaseUntil = await acquireScheduledTaskLock(env.DB, lockKey);
  if (!leaseUntil) {
    await setState(env.DB, "last_health_scan_skip_at", new Date().toISOString());
    return { status: "already_running", task: "health", execution: "disabled" };
  }
  const startedAt = new Date().toISOString();
  const startedMs = Date.now();
  try {
    await setState(env.DB, "last_health_scan_attempt_at", startedAt);
    const healthEnv = createHealthScanEnv(env);
    const countRow = await env.DB.prepare("SELECT COUNT(*) AS n FROM indexed_accounts").first();
    const totalCandidates = Number(countRow?.n || 0);
    const storedOffset = Number(await getState(env.DB, "health_scan_offset") || 0);
    const normalizedBatchSize = normalizeHealthScanBatchSize(batchSize);
    const priorityLimit = Math.min(2, normalizedBatchSize);
    const priorityRows = priorityLimit > 0 ? await env.DB.prepare(
      buildShortfallPriorityQuery()
    ).bind(priorityLimit).all() : { results: [] };
    const priorityAddresses = (priorityRows.results || []).map(row => row.address);
    const roundRobinBatchSize = Math.max(1, normalizedBatchSize - priorityAddresses.length);
    const window = getNextHealthScanWindow({
      total: totalCandidates,
      offset: storedOffset,
      batchSize: roundRobinBatchSize
    });
    const health = window.limit > 0 || priorityAddresses.length > 0
      ? await scanCandidateHealth(healthEnv, window.limit, window.offset, priorityAddresses)
      : {
          status: "no_candidates", chainId: 56, candidates: 0, requested: 0,
          priorityRequested: 0, scanned: 0, shortfallAccounts: 0,
          rpcErrors: 0, positionRefreshErrors: 0
        };
    const healthRpcErrors = Number(health.rpcErrors || 0);
    const nextHealthScanOffset = getNextHealthScanOffset({ window, rpcErrors: healthRpcErrors });
    const healthAt = new Date().toISOString();
    await env.DB.batch([
      ["health_scan_offset", nextHealthScanOffset],
      ["last_health_scan_batch_offset", window.offset],
      ["last_health_scan_requested", health.requested || 0],
      ["last_health_scan_priority_requested", health.priorityRequested || 0],
      ["last_health_scan_scanned", health.scanned || 0],
      ["last_health_scan_rpc_errors", healthRpcErrors],
      ["last_health_scan_error_summary", JSON.stringify(health.rpcErrorSummary || {})],
      ["last_health_scan_error_samples", JSON.stringify(health.rpcErrorSamples || [])],
      ["last_health_scan_position_refresh_errors", health.positionRefreshErrors || 0],
      ["last_health_scan_position_refresh_samples", JSON.stringify(health.positionRefreshErrorSamples || [])],
      ["last_health_scan_checkpoint_status", healthRpcErrors > 0 ? "retry_pending" : "advanced"],
      ["last_health_scan_at", healthAt]
    ].map(([key, value]) => env.DB.prepare(
      "INSERT INTO indexer_state(key,value,updated_at) VALUES(?,?,?) " +
      "ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at"
    ).bind(key, String(value), healthAt)));
    const opportunityLimit = Number(env.OPPORTUNITY_CANDIDATE_LIMIT || 3);
    const opportunities = healthRpcErrors > 0
      ? { status: "deferred_health_scan_incomplete", checked: 0, rpcErrors: healthRpcErrors, execution: "disabled" }
      : (health.positionRefreshErrors || 0) > 0
        ? { status: "deferred_position_refresh_errors", checked: 0, execution: "disabled" }
        : Number.isSafeInteger(health.evaluatedAtBlock)
          ? await runOpportunityScan(
              healthEnv,
              health.evaluatedAtBlock,
              Number.isInteger(opportunityLimit) ? Math.max(1, Math.min(20, opportunityLimit)) : 3
            )
          : { status: "no_health_block", checked: 0, execution: "disabled" };
    await env.DB.batch([
      ["last_opportunity_scan_at", healthAt],
      ["last_opportunity_scan_status", opportunities.status || "unknown"],
      ["last_opportunity_scan_checked", opportunities.checked || 0],
      ["last_opportunity_scan_missing_config", JSON.stringify(opportunities.missing || [])],
      ["last_opportunity_scan_execution", opportunities.execution || "disabled"],
      ["last_health_scan_cycle_error", ""],
      ["last_health_scan_cycle_error_at", ""],
      ["last_health_scan_cycle_success_at", healthAt],
      ["last_health_scan_duration_ms", Date.now() - startedMs]
    ].map(([key, value]) => env.DB.prepare(
      "INSERT INTO indexer_state(key,value,updated_at) VALUES(?,?,?) " +
      "ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at"
    ).bind(key, String(value), healthAt)));
    return {
      status: "scheduled_health_cycle",
      health,
      opportunities,
      candidateTotal: totalCandidates,
      nextHealthScanOffset,
      execution: "disabled"
    };
  } catch (error) {
    const failedAt = new Date().toISOString();
    const message = String(error?.message || error).slice(0, 1000);
    await setState(env.DB, "last_health_scan_cycle_error", message);
    await setState(env.DB, "last_health_scan_cycle_error_at", failedAt);
    await setState(env.DB, "last_health_scan_duration_ms", Date.now() - startedMs);
    throw error;
  } finally {
    await releaseScheduledTaskLock(env.DB, lockKey, leaseUntil);
  }
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { headers: cors });
    const url = new URL(request.url);
    try {
      if (url.pathname === "/health") return json({ ok: true, service: "venus-core-readonly-indexer", chainId: 56 });
      if (url.pathname === "/status") {
        const cursor = await getState(env.DB, "cursor_block");
        const lastRun = await getState(env.DB, "last_run_at");
        const lastIndexingStatus = await getState(env.DB, "last_indexing_status");
        const lastIndexingError = await getState(env.DB, "last_indexing_error");
        const lastHealthPositionErrors = await getState(env.DB, "last_health_scan_position_refresh_errors");
        const lastHealthScanAt = await getState(env.DB, "last_health_scan_at");
        const lastHealthCycleError = await getState(env.DB, "last_health_scan_cycle_error");
        const lastIndexingAttemptAt = await getState(env.DB, "last_indexing_attempt_at");
        const startBlock = await getState(env.DB, "start_block");
        const manifestBlock = await getState(env.DB, "market_boundary_manifest_block");
        const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM indexed_accounts").first();
        const markets = await env.DB.prepare("SELECT COUNT(*) AS n FROM indexed_markets").first();
        const events = await env.DB.prepare("SELECT COUNT(*) AS n FROM indexed_events").first();
        const pendingFrom = await getState(env.DB, "pending_from_block");
        const pendingTo = await getState(env.DB, "pending_to_block");
        const marketOffset = await getState(env.DB, "market_offset");
        const lastIndexingDuration = await getState(env.DB, "last_indexing_duration_ms");
        return json({
          ok: true,
          cursorBlock: cursor === null ? null : Number(cursor),
          lastRunAt: lastRun,
          lastIndexingStatus,
          lastIndexingError,
          lastHealthScanPositionRefreshErrors: Number(lastHealthPositionErrors || 0),
          lastHealthScanAt,
          lastHealthScanCycleError: lastHealthCycleError,
          lastIndexingAttemptAt,
          startBlock: startBlock === null ? null : Number(startBlock),
          marketBoundaryManifestBlock: manifestBlock === null ? null : Number(manifestBlock),
          eventParticipants: count?.n || 0,
          coreMarkets: markets?.n || 0,
          indexedEvents: events?.n || 0,
          pendingFromBlock: pendingFrom === null || pendingFrom === "" ? null : Number(pendingFrom),
          pendingToBlock: pendingTo === null || pendingTo === "" ? null : Number(pendingTo),
          marketOffset: Number(marketOffset || 0),
          lastIndexingDurationMs: Number(lastIndexingDuration || 0)
        });
      }
      if (url.pathname === "/coverage") {
        const cursor = await getState(env.DB, "cursor_block");
        const start = await getState(env.DB, "start_block");
        const rows = await env.DB.prepare(
          "SELECT a.address,h.block_number AS health_block_number,h.error_code,h.health_status," +
          "p.block_number AS position_block_number,p.debt_market_count,p.collateral_market_count " +
          "FROM indexed_accounts a LEFT JOIN indexed_account_health h ON h.address=a.address " +
          "LEFT JOIN indexed_account_positions p ON p.address=h.address AND p.block_number=h.block_number " +
          "ORDER BY a.address"
        ).all();
        const audit = summarizeAccountCoverage(rows.results || []);
        return json({
          ok: true,
          chainId: 56,
          configuredStartBlock: start === null ? null : Number(start),
          indexedThroughBlock: cursor === null ? null : Number(cursor),
          accountCoverage: audit,
          historicalCoverageComplete: false,
          warning: "This reports persisted account/health/position coverage only. It does not prove full historical borrower discovery or count RPC failures until attempt telemetry is available."
        });
      }
      if (url.pathname === "/snapshot-coherence") {
        const rows = await env.DB.prepare(
          "SELECT a.address,h.block_number AS health_block_number,p.block_number AS position_block_number " +
          "FROM indexed_accounts a LEFT JOIN indexed_account_health h ON h.address=a.address " +
          "LEFT JOIN indexed_account_positions p ON p.address=h.address AND p.block_number=h.block_number " +
          "ORDER BY a.address"
        ).all();
        return json({
          ok: true,
          chainId: 56,
          snapshotCoherence: summarizeSnapshotCoherence(rows.results || []),
          warning: "This is a read-only audit of persisted snapshots. It does not trigger scans or claim complete account coverage."
        });
      }
      if (url.pathname === "/candidates") {
        const limit = Math.max(1, Math.min(500, Number(url.searchParams.get("limit") || 100)));
        const rows = await env.DB.prepare(
          "SELECT address,first_seen_block,last_seen_block,event_count FROM indexed_accounts ORDER BY last_seen_block DESC LIMIT ?"
        ).bind(limit).all();
        return json({ ok: true, eventParticipants: rows.results || [], note: "These are addresses seen in market events; event participation alone does not establish current debt or liquidation eligibility. event_count counts indexed_events rows assigned to the account (for Transfer, the recipient); first_seen_block and last_seen_block include both non-zero Transfer participants, so event_count is not a count of all participant transfers." });
      }
      if (url.pathname === "/health-candidates") {
        const limit = Math.max(1, Math.min(500, Number(url.searchParams.get("limit") || 100)));
        const rows = await env.DB.prepare(
          "SELECT h.address,h.block_number,h.error_code,h.liquidity_raw,h.shortfall_raw,h.health_status,h.scanned_at," +
          "p.debt_market_count,p.collateral_market_count,p.positions_json " +
          "FROM indexed_account_health h JOIN indexed_account_positions p " +
          "ON p.address=h.address AND p.block_number=h.block_number " +
          "WHERE h.health_status='shortfall' AND p.debt_market_count>0 AND p.collateral_market_count>0 " +
          "ORDER BY h.block_number DESC LIMIT ?"
        ).bind(limit).all();
        return json({ ok: true, debtCandidates: rows.results || [], note: "Every returned account has positive accrued debt, a positive collateral position and a Comptroller shortfall at the same pinned block. scanned_at is the last persisted snapshot-change time, not a heartbeat for every unchanged scan. This is still not final transaction authorization or profitability proof." });
      }
      if (url.pathname === "/scan-position") {
        if (request.method !== "POST") return json({ error: "Use POST" }, 405);
        if (!env.ADMIN_TOKEN || request.headers.get("authorization") !== "Bearer " + env.ADMIN_TOKEN) return json({ error: "Unauthorized" }, 401);
        const account = String(url.searchParams.get("account") || "").toLowerCase();
        if (!/^0x[0-9a-f]{40}$/.test(account)) return json({ error: "A valid account address is required" }, 400);
        const { latest, safeBlock, blockTag } = await getSafeBlock(env);
        const nativeMarkets = nativeMarketsFromEnv(env);
        const snapshot = await readAccruedAccountPositions({
          rpc: (method, params) => rpc(env, method, params),
          comptroller: CORE_COMPTROLLER,
          account,
          blockTag,
          nativeMarkets
        });
        return json({
          status: "position_snapshot",
          chainId: 56,
          latestBlock: latest,
          evaluatedAtBlock: safeBlock,
          snapshot,
          note: "Read-only positions with interest accrual simulated inside pinned-block eth_call; no state changes are persisted. Account liquidity, policy checks and profitability still require separate verification."
        });
      }
      if (url.pathname === "/scan-health") {
        if (request.method !== "POST") return json({ error: "Use POST" }, 405);
        if (!env.ADMIN_TOKEN || request.headers.get("authorization") !== "Bearer " + env.ADMIN_TOKEN) return json({ error: "Unauthorized" }, 401);
        const rawLimit = Number(url.searchParams.get("limit") || 25);
        const rawOffset = Number(url.searchParams.get("offset") || 0);
        if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 100 ||
            !Number.isSafeInteger(rawOffset) || rawOffset < 0) {
          return json({ error: "limit must be 1..100 and offset must be a non-negative integer" }, 400);
        }
        return json(await scanCandidateHealth(env, rawLimit, rawOffset));
      }
      if (url.pathname === "/opportunities") {
        const limit = Math.max(1, Math.min(100, Number(url.searchParams.get("limit") || 25)));
        const rows = await env.DB.prepare(
          "SELECT id,block_number,borrower,borrowed_market,collateral_market,router,swap_path,status,net_profit_usd_wad,result_json,scanned_at " +
          "FROM indexed_opportunity_checks ORDER BY block_number DESC, scanned_at DESC LIMIT ?"
        ).bind(limit).all();
        return json({ ok: true, opportunities: rows.results || [], note: "screened_profitable is a fixed-block estimate only; it is not transaction-verified and no transaction is submitted." });
      }
      if (url.pathname === "/rpc-range-diagnostic") {
        if (request.method !== "POST") return json({ error: "Use POST" }, 405);
        if (!env.ADMIN_TOKEN || request.headers.get("authorization") !== "Bearer " + env.ADMIN_TOKEN) {
          return json({ error: "Unauthorized" }, 401);
        }
        return json(await runArchiveRpcRangeDiagnostic(env));
      }
      if (url.pathname === "/run-cycle") {
        if (request.method !== "POST") return json({ error: "Use POST" }, 405);
        if (!env.ADMIN_TOKEN || request.headers.get("authorization") !== "Bearer " + env.ADMIN_TOKEN) return json({ error: "Unauthorized" }, 401);
        return json(await runScheduledScanCycle(env));
      }
      if (url.pathname === "/run-once") {
        if (request.method !== "POST") return json({ error: "Use POST" }, 405);
        if (!env.ADMIN_TOKEN || request.headers.get("authorization") !== "Bearer " + env.ADMIN_TOKEN) return json({ error: "Unauthorized" }, 401);
        return json(await runOneChunk(env));
      }
      return json({ error: "Not found" }, 404);
    } catch (error) {
      return json({ error: error.message || String(error) }, 500);
    }
  },
  async scheduled(controller, env, ctx) {
    const task = getScheduledTaskForCron(controller.cron || "");
    ctx.waitUntil(task === "health" ? runScheduledHealthCycle(env) : runScheduledIndexingCycle(env));
  }
};
