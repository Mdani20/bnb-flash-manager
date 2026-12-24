import { readAccruedAccountPositions, summarizeAccruedPositions } from "./liquidation-engine.js";
import { decodeVTokenEventAccount, decodeVTokenEventAccounts, EVENT_TOPICS, validateVTokenEventLog } from "./vtoken-events.js";
import { scanAutonomousOpportunityBatch, parseAddressListJson } from "./autonomous-opportunity-scan.js";
import { getCoreMarketsFromComptroller } from "./venus-market-discovery.js";
import { runTenEngineRuntime } from "./ten-engine-runtime-adapters.js";
import { buildExecutionReadiness } from "./execution-readiness.mjs";
import { screenWatcherCandidateBatch } from "./fresh-watchlist-screen.js";
export { ContributorCoordinator } from "./contributor-coordinator.mjs";
const CORE_COMPTROLLER = "0xfd36e2c2a6789db23113685031d7f16329158384";
const MASTER_CONTROL_KEY = "venus-readonly-watcher-v1:control";

// The D1-backed preview scanner and the D1-free watcher share one KV control key.
// Missing, malformed or unreadable control state fails closed for scheduled scans.
export async function readMasterAutomationControl(env) {
  if (!env.WATCHER_STATE || typeof env.WATCHER_STATE.get !== "function") {
    return { enabled: false, status: "blocked", reason: "shared control KV binding is missing", updatedAt: null };
  }
  try {
    const saved = await env.WATCHER_STATE.get(MASTER_CONTROL_KEY, "json");
    if (saved == null) return { enabled: false, status: "default-off", reason: "master control has not been explicitly enabled", updatedAt: null };
    if (typeof saved.monitoringEnabled !== "boolean") {
      return { enabled: false, status: "blocked", reason: "shared control state is malformed", updatedAt: saved.updatedAt || null };
    }
    return {
      enabled: saved.monitoringEnabled,
      status: saved.monitoringEnabled ? "enabled" : "paused",
      reason: null,
      updatedAt: saved.updatedAt || null
    };
  } catch {
    return { enabled: false, status: "blocked", reason: "shared control KV is unavailable", updatedAt: null };
  }
}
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

export async function rpc(env, method, params) {
  const endpoints = [...new Set([
    ...(String(env.BSC_RPC_URLS || "").split(",").map(x => x.trim()).filter(Boolean)),
    String(env.BSC_RPC_URL || "").trim()
  ].filter(Boolean))];
  if (!endpoints.length) throw new Error("BSC_RPC_URL or BSC_RPC_URLS secret is not configured");
  const failures = [];
  for (const endpoint of endpoints) {
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
      });
      if (!response.ok) {
        const error = "RPC HTTP " + response.status;
        failures.push(error);
        if (/^(408|425|429|500|502|503|504)$/.test(String(response.status))) continue;
        if (endpoints.length > 1) continue;
        throw new Error(error);
      }
      const payload = await response.json();
      if (payload.error) {
        const message = String(payload.error.message || "RPC error").slice(0, 240);
        failures.push("RPC error: " + message);
        // Only provider/transient failures should rotate to another endpoint.
        // Reverts, invalid params, and unavailable historical state are deterministic.
        if (/rate.?limit|too many requests|timeout|temporar|overload/i.test(message) && endpoints.length > 1) continue;
        const error = new Error(message);
        error.nonRetryable = true;
        throw error;
      }
      if (payload.result === undefined) throw new Error("RPC response has no result");
      return payload.result;
    } catch (error) {
      failures.push(String(error?.message || error).slice(0, 240));
      if (error?.nonRetryable === true || endpoints.length === 1) throw error;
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

async function persistLogs(db, logs, marketMap) {
  const eventOperations = [];
  const accountUpdates = new Map();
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
    const txHash = String(log.transactionHash).toLowerCase();
    const logIndex = Number(BigInt(log.logIndex));
    if (eventAccount) {
      eventOperations.push({
        account: eventAccount,
        statement: db.prepare(
          "INSERT OR IGNORE INTO indexed_events(tx_hash,log_index,block_number,market_address,market_symbol,event_name,account_address) VALUES(?,?,?,?,?,?,?)"
        ).bind(txHash, logIndex, blockNumber, market, symbol, eventName, eventAccount)
      });
    }
    for (const account of new Set([...participants, ...(eventAccount ? [eventAccount] : [])])) {
      const current = accountUpdates.get(account) || {
        firstSeenBlock: blockNumber,
        lastSeenBlock: blockNumber,
        eventCountDelta: 0
      };
      current.firstSeenBlock = Math.min(current.firstSeenBlock, blockNumber);
      current.lastSeenBlock = Math.max(current.lastSeenBlock, blockNumber);
      accountUpdates.set(account, current);
    }
  }

  let eventsSaved = 0;
  // Insert idempotent event rows first. Only newly inserted rows increment
  // event_count, avoiding repeated full-history aggregate scans.
  for (let i = 0; i < eventOperations.length; i += 80) {
    const batch = eventOperations.slice(i, i + 80);
    const results = await db.batch(batch.map(item => item.statement));
    for (let j = 0; j < results.length; j++) {
      if (Number(results[j]?.meta?.changes || 0) <= 0) continue;
      eventsSaved++;
      const update = accountUpdates.get(batch[j].account);
      if (update) update.eventCountDelta++;
    }
  }

  const accountOperations = [...accountUpdates.entries()].map(([account, update]) => db.prepare(
    "INSERT INTO indexed_accounts(address,first_seen_block,last_seen_block,event_count) " +
    "VALUES(?,?,?,?) ON CONFLICT(address) DO UPDATE SET " +
    "first_seen_block=MIN(first_seen_block,excluded.first_seen_block), " +
    "last_seen_block=MAX(last_seen_block,excluded.last_seen_block), " +
    "event_count=indexed_accounts.event_count+excluded.event_count"
  ).bind(account, update.firstSeenBlock, update.lastSeenBlock, update.eventCountDelta));

  let accountsTouched = 0;
  for (let i = 0; i < accountOperations.length; i += 80) {
    const results = await db.batch(accountOperations.slice(i, i + 80));
    accountsTouched += results.reduce((sum, result) =>
      sum + (Number(result?.meta?.changes || 0) > 0 ? 1 : 0), 0);
  }
  return { eventsSaved, accountsTouched };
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
  let safeBlock = latest;
  try {
    const finalized = await rpc(env, "eth_getBlockByNumber", ["finalized", false]);
    if (finalized?.number) safeBlock = Number(BigInt(finalized.number));
    else throw new Error("Finalized block unavailable");
  } catch {
    const configuredDepth = Number(env.FINALITY_BLOCKS || 15);
    const depth = Number.isInteger(configuredDepth)
      ? Math.max(1, Math.min(200, configuredDepth)) : 15;
    safeBlock = Math.max(0, latest - depth);
  }
  if (!Number.isSafeInteger(safeBlock) || safeBlock < 0 || safeBlock > latest) {
    throw new Error("RPC returned an invalid finalized/safe block");
  }
  return { latest, safeBlock, blockTag: "0x" + safeBlock.toString(16) };
}

async function scanCandidateHealth(env, limit, offset, suppliedRows = null) {
  if (!env.DB) throw new Error("D1 binding DB is missing");
  const { latest, safeBlock, blockTag } = await getSafeBlock(env);
  const rows = suppliedRows || await env.DB.prepare(
    "SELECT address FROM indexed_accounts ORDER BY last_seen_block DESC, address ASC LIMIT ? OFFSET ?"
  ).bind(limit, offset).all();
  const candidates = rows.results || [];
  const nativeMarkets = nativeMarketsFromEnv(env);
  const now = new Date().toISOString();
  const configuredConcurrency = Number(env.HEALTH_SCAN_CONCURRENCY || 3);
  const concurrency = Number.isInteger(configuredConcurrency)
    ? Math.max(1, Math.min(4, configuredConcurrency)) : 3;
  let next = 0;
  const results = new Array(candidates.length);

  async function inspect(row) {
    const address = String(row.address || "").toLowerCase();
    if (!/^0x[a-f0-9]{40}$/.test(address)) return { status: "error" };
    try {
      const callData = "0x5ec88c79" + address.slice(2).padStart(64, "0");
      const result = await rpc(env, "eth_call", [
        { to: CORE_COMPTROLLER, data: callData },
        blockTag
      ]);
      if (typeof result !== "string" || !/^0x[0-9a-fA-F]{192}$/.test(result)) {
        return { status: "error" };
      }
      const words = result.slice(2).match(/.{64}/g);
      const errorCode = BigInt("0x" + words[0]);
      const liquidity = BigInt("0x" + words[1]);
      const accountShortfall = BigInt("0x" + words[2]);
      if (errorCode !== 0n) return { status: "error" };

      const positionSnapshot = await readAccruedAccountPositions({
        rpc: (method, params) => rpc(env, method, params),
        comptroller: CORE_COMPTROLLER,
        account: address,
        blockTag,
        nativeMarkets
      });
      const positionSummary = summarizeAccruedPositions(positionSnapshot.positions);
      const { debtMarketCount, collateralMarketCount, hasDebt, hasCollateral, hasDebtAndCollateral } = positionSummary;
      const status = accountShortfall > 0n ? "shortfall" : "healthy";

      await env.DB.prepare(
        "INSERT OR IGNORE INTO indexed_account_positions(address,block_number,debt_market_count,collateral_market_count,positions_json,scanned_at) " +
        "VALUES(?,?,?,?,?,?)"
      ).bind(
        address, safeBlock, debtMarketCount, collateralMarketCount,
        JSON.stringify(positionSnapshot.positions), now
      ).run();
      await env.DB.prepare(
        "INSERT INTO indexed_account_health(address,block_number,error_code,liquidity_raw,shortfall_raw,health_status,scanned_at) " +
        "VALUES(?,?,?,?,?,?,?) ON CONFLICT(address) DO UPDATE SET " +
        "block_number=excluded.block_number,error_code=excluded.error_code,liquidity_raw=excluded.liquidity_raw," +
        "shortfall_raw=excluded.shortfall_raw,health_status=excluded.health_status " +
        "WHERE indexed_account_health.block_number<>excluded.block_number " +
        "OR indexed_account_health.error_code<>excluded.error_code " +
        "OR indexed_account_health.liquidity_raw<>excluded.liquidity_raw " +
        "OR indexed_account_health.shortfall_raw<>excluded.shortfall_raw " +
        "OR indexed_account_health.health_status<>excluded.health_status"
      ).bind(
        address, safeBlock, errorCode.toString(), liquidity.toString(),
        accountShortfall.toString(), status, now
      ).run();
      return {
        status: "scanned",
        shortfall: status === "shortfall",
        hasDebt,
        hasCollateral,
        hasDebtAndCollateral
      };
    } catch {
      // A partial health/position read is never persisted as a healthy borrower.
      return { status: "error" };
    }
  }

  const workers = Array.from({ length: Math.min(concurrency, candidates.length) }, async () => {
    while (true) {
      const index = next++;
      if (index >= candidates.length) return;
      results[index] = await inspect(candidates[index]);
    }
  });
  await Promise.all(workers);

  const scanned = results.filter(result => result?.status === "scanned");
  const shortfall = scanned.filter(result => result.shortfall).length;
  const accountsWithDebt = scanned.filter(result => result.hasDebt).length;
  const accountsWithCollateral = scanned.filter(result => result.hasCollateral).length;
  const shortfallAccountsWithDebtAndCollateral = scanned.filter(
    result => result.shortfall && result.hasDebtAndCollateral
  ).length;
  return {
    status: "scanned",
    chainId: 56,
    latestBlock: latest,
    evaluatedAtBlock: safeBlock,
    offset,
    requested: limit,
    concurrency,
    candidates: candidates.length,
    scanned: scanned.length,
    rpcErrors: results.length - scanned.length,
    shortfallAccounts: shortfall,
    accountsWithDebt,
    accountsWithCollateral,
    shortfallAccountsWithDebtAndCollateral,
    note: "Bounded parallel, same-safe-block health and accrued-position reads. Only accounts with same-block accrued debt and collateral positions plus a positive Comptroller shortfall are debt candidates. This remains screening only, not final liquidation authorization or profitability proof."
  };
}

async function runOneChunk(env) {
  if (!env.DB) throw new Error("D1 binding DB is missing");
  const db = env.DB;
  const { latest, safeBlock: safeLatest } = await getSafeBlock(env);
  const marketBlockTag = "0x" + safeLatest.toString(16);
  const markets = await getCoreMarketsFromComptroller({
    rpc: (method, params) => rpc(env, method, params),
    db,
    comptroller: CORE_COMPTROLLER,
    blockTag: marketBlockTag
  });
  if (!markets.length) throw new Error("No BNB Core markets returned by the pinned Comptroller");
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
  const configuredChunk = Number(env.CHUNK_BLOCKS || 100);
  const chunk = Number.isInteger(configuredChunk)
    ? Math.max(10, Math.min(500, configuredChunk)) : 100;
  const fromBlock = cursor + 1;
  if (fromBlock > safeLatest) {
    return { status: "caught_up", latest, safeLatest, cursor, markets: markets.length, events: 0, accounts: 0 };
  }
  const toBlock = Math.min(safeLatest, fromBlock + chunk - 1);
  const marketMap = new Map(markets.map(m => [m.address, m.symbol]));
  const changedMarkets = Array.isArray(markets.changedMarkets) ? markets.changedMarkets : markets;
  if (changedMarkets.length) {
    const updatedAt = new Date().toISOString();
    await db.batch(changedMarkets.map(m => db.prepare(
      "INSERT INTO indexed_markets(address,symbol,updated_at) VALUES(?,?,?) ON CONFLICT(address) DO UPDATE SET symbol=excluded.symbol,updated_at=excluded.updated_at"
    ).bind(m.address, m.symbol, updatedAt)));
  }

  const topics = Object.values(EVENT_TOPICS).filter(t => t !== "0");
  if (topics.length !== 5) {
    throw new Error("Event topic constants are not configured; refusing to advance the index cursor");
  }
  const logs = await rpc(env, "eth_getLogs", [{
    address: markets.map(m => m.address),
    fromBlock: "0x" + fromBlock.toString(16),
    toBlock: "0x" + toBlock.toString(16),
    topics: [topics]
  }]);
  if (!Array.isArray(logs)) {
    throw new Error("RPC eth_getLogs returned a non-array result; cursor was not advanced");
  }
  const canonicalLogs = logs.filter(log => log?.removed !== true);
  // A matching but malformed log is a hard failure. Never advance the cursor
  // after silently dropping a candidate-address event.
  const marketSet = new Set(markets.map(m => m.address));
  for (const log of canonicalLogs) {
    const market = String(log?.address || "").toLowerCase();
    if (!marketSet.has(market)) throw new Error("RPC returned a log for an unrequested market; cursor was not advanced");
    const topic = String(log?.topics?.[0] || "").toLowerCase();
    const eventName = Object.entries(EVENT_TOPICS).find(([, value]) => value.toLowerCase() === topic)?.[0];
    if (!eventName) throw new Error("RPC returned an unexpected event topic; cursor was not advanced");
    if (!validateVTokenEventLog(log, eventName)) {
      throw new Error("Malformed " + eventName + " log; cursor was not advanced");
    }
  }
  for (const log of canonicalLogs) {
    const blockNumber = Number(BigInt(log.blockNumber));
    if (!Number.isSafeInteger(blockNumber) || blockNumber < fromBlock || blockNumber > toBlock) {
      throw new Error("RPC returned a log outside the requested block range; cursor was not advanced");
    }
  }

  const persisted = await persistLogs(db, canonicalLogs, marketMap);
  await setState(db, "cursor_block", toBlock);
  await setState(db, "last_run_at", new Date().toISOString());
  return {
    status: "indexed",
    fromBlock,
    toBlock,
    latest,
    safeLatest,
    markets: markets.length,
    marketsUpdated: changedMarkets.length,
    logsReturned: canonicalLogs.length,
    eventsSaved: persisted.eventsSaved,
    accountRowsTouched: persisted.accountsTouched
  };
}


async function runOpportunityScan(env, blockNumber, candidateLimit = 3, suppliedCandidates = null) {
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
  let candidates = [];
  let window = null;
  if (Array.isArray(suppliedCandidates)) {
    candidates = [...new Set(suppliedCandidates.map(value => String(value).toLowerCase()))]
      .filter(value => /^0x[a-f0-9]{40}$/.test(value))
      .slice(0, candidateLimit);
  } else {
    const storedOffset = Math.max(0, Number(await getState(env.DB, "opportunity_scan_offset") || 0));
    const readCandidates = offset => env.DB.prepare(
      "SELECT h.address FROM indexed_account_health h " +
      "JOIN indexed_account_positions p ON p.address=h.address AND p.block_number=h.block_number " +
      "WHERE h.block_number=? AND h.health_status='shortfall' AND p.debt_market_count>0 AND p.collateral_market_count>0 " +
      "ORDER BY h.scanned_at ASC, h.address ASC LIMIT ? OFFSET ?"
    ).bind(blockNumber, candidateLimit, offset).all();
    let offset = storedOffset;
    let rows = await readCandidates(offset);
    if (!(rows.results || []).length && offset > 0) { offset = 0; rows = await readCandidates(offset); }
    candidates = (rows.results || []).map(row => row.address);
    window = { offset, limit: candidates.length,
      nextOffset: candidates.length < candidateLimit ? 0 : offset + candidates.length };
  }
  if (!candidates.length) {
    if (!Array.isArray(suppliedCandidates)) await setState(env.DB, "opportunity_scan_offset", 0);
    return { status: "no_shortfall_candidates", blockNumber, candidates: 0, checked: 0, execution: "disabled" };
  }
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
  if (window) await setState(env.DB, "opportunity_scan_offset", window.nextOffset);
  await setState(env.DB, "last_opportunity_scan_at", now);
  return {
    ...result,
    candidateWindow: window ? { pageCount: candidates.length, offset: window.offset, requested: window.limit, nextOffset: window.nextOffset } : { source: "fresh_watcher_kv", pageCount: candidates.length },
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

export function resolveDailyScheduledCycleLimit(env = {}) {
  const configured = Number(env.DAILY_SCHEDULED_CYCLE_LIMIT ?? 12);
  return Number.isInteger(configured) ? Math.max(1, Math.min(24, configured)) : 12;
}

async function reserveDailyScheduledCycleBudget(db, env = {}) {
  const limit = resolveDailyScheduledCycleLimit(env);
  const day = new Date().toISOString().slice(0, 10);
  const now = new Date().toISOString();
  const result = await db.prepare(
    "INSERT INTO indexer_state(key,value,updated_at) VALUES('scheduled_cycle_budget',?,?) " +
    "ON CONFLICT(key) DO UPDATE SET value=CASE " +
    "WHEN substr(indexer_state.value,1,10)=? THEN ? || ':' || (CAST(substr(indexer_state.value,12) AS INTEGER)+1) " +
    "ELSE ? || ':1' END, updated_at=excluded.updated_at " +
    "WHERE substr(indexer_state.value,1,10)<>? OR CAST(substr(indexer_state.value,12) AS INTEGER) < ?"
  ).bind(day + ":1", now, day, day, day, day, limit).run();
  return Number(result?.meta?.changes || 0) > 0;
}

export function resolveHealthScanBatchSize(env = {}) {
  const configured = Number(env.HEALTH_SCAN_BATCH_SIZE ?? 10);
  return Number.isInteger(configured) ? Math.max(1, Math.min(25, configured)) : 10;
}

export async function runScheduledScanCycle(env, batchSize = null) {
  const masterControl = await readMasterAutomationControl(env);
  if (!masterControl.enabled) {
    return {
      status: "paused_by_master_control",
      systemEnabled: false,
      monitoringEnabled: false,
      opportunityScreeningEnabled: false,
      executionReadiness: buildExecutionReadiness(env, masterControl),
      execution: "disabled"
    };
  }
  if (!env.DB) throw new Error("D1 binding DB is missing");
  batchSize = batchSize === null ? resolveHealthScanBatchSize(env) :
    (Number.isInteger(batchSize) ? Math.max(1, Math.min(25, batchSize)) : 10);
  const leaseUntil = await acquireScheduledCycleLock(env.DB);
  if (!leaseUntil) return { status: "already_running", execution: "disabled" };
  try {
    const budgetReserved = await reserveDailyScheduledCycleBudget(env.DB, env);
    if (!budgetReserved) {
      return {
        status: "daily_cycle_budget_exhausted",
        dailyLimit: resolveDailyScheduledCycleLimit(env),
        execution: "disabled"
      };
    }
    const indexing = await runOneChunk(env);
    const storedOffset = Math.max(0, Number(await getState(env.DB, "health_scan_offset") || 0));
    const readHealthPage = offset => env.DB.prepare(
      "SELECT address FROM indexed_accounts ORDER BY last_seen_block DESC, address ASC LIMIT ? OFFSET ?"
    ).bind(batchSize, offset).all();
    let healthOffset = storedOffset;
    let healthRows = await readHealthPage(healthOffset);
    if (!(healthRows.results || []).length && healthOffset > 0) { healthOffset = 0; healthRows = await readHealthPage(0); }
    const healthCandidates = healthRows.results || [];
    const health = healthCandidates.length
      ? await scanCandidateHealth(env, healthCandidates.length, healthOffset, healthRows)
      : { status: "no_candidates", chainId: 56, candidates: 0, scanned: 0, shortfallAccounts: 0 };
    const nextHealthOffset = healthCandidates.length < batchSize ? 0 : healthOffset + healthCandidates.length;
    await setState(env.DB, "health_scan_offset", nextHealthOffset);
    await setState(env.DB, "last_health_scan_at", new Date().toISOString());
    const opportunityLimit = Number(env.OPPORTUNITY_CANDIDATE_LIMIT || 3);
    const opportunities = Number.isSafeInteger(health.evaluatedAtBlock)
      ? await runOpportunityScan(env, health.evaluatedAtBlock, Number.isInteger(opportunityLimit) ? Math.max(1, Math.min(20, opportunityLimit)) : 3)
      : { status: "no_health_block", checked: 0, execution: "disabled" };
    return {
      status: "autonomous_opportunity_scan_cycle",
      indexing,
      health,
      opportunities,
      candidateBatchSize: healthCandidates.length,
      nextHealthScanOffset: nextHealthOffset,
      execution: "disabled"
    };
  } finally {
    await releaseScheduledCycleLock(env.DB, leaseUntil);
  }
}

export async function runFreshWatcherScreenCycle(env) {
  const masterControl = await readMasterAutomationControl(env);
  if (!masterControl.enabled) {
    return { status: "paused_by_master_control", systemEnabled: false, execution: "disabled" };
  }
  if (!env.WATCHER_STATE || typeof env.WATCHER_STATE.get !== "function") {
    return { status: "watcher_state_unavailable", systemEnabled: true, execution: "disabled" };
  }
  const state = await env.WATCHER_STATE.get("venus-readonly-watcher-v1", "json");
  if (!state || state.version !== 1) {
    return { status: "watcher_state_uninitialized", systemEnabled: true, execution: "disabled" };
  }
  const configuredLimit = Number(env.FRESH_WATCHER_SCAN_LIMIT || 10);
  const limit = Number.isInteger(configuredLimit) ? Math.max(1, Math.min(20, configuredLimit)) : 10;
  const { latest, safeBlock } = await getSafeBlock(env);
  const health = await screenWatcherCandidateBatch({
    rpc: (method, params) => rpc(env, method, params),
    state,
    blockNumber: safeBlock,
    limit,
    concurrency: 2,
    nativeMarkets: nativeMarketsFromEnv(env)
  });
  const opportunities = health.shortfallCandidates.length
    ? await runOpportunityScan(env, safeBlock, Math.min(health.shortfallCandidates.length, 10), health.shortfallCandidates)
    : { status: "no_fresh_shortfall_candidates", checked: 0, execution: "disabled" };
  const summary = {
    status: "scheduled_fresh_watcher_screen",
    latestBlock: latest,
    evaluatedAtBlock: safeBlock,
    health: {
      candidatesRequested: health.candidatesRequested,
      shortfallCount: health.shortfallCount,
      healthyCount: health.healthyCount,
      protocolErrors: health.protocolErrors,
      scanErrors: health.scanErrors,
      errorSamples: health.results
        .filter(item => item.healthStatus === "scan_error")
        .slice(0, 5)
        .map(item => ({ account: item.account, error: item.error }))
    },
    opportunities: {
      status: opportunities.status,
      checked: opportunities.checked || 0,
      persisted: opportunities.persisted || 0,
      missing: opportunities.missing || []
    },
    execution: "disabled",
    scannedAt: new Date().toISOString()
  };
  await env.WATCHER_STATE.put("venus-readonly-watcher-v1:screening", JSON.stringify(summary));
  return summary;
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return new Response(null, { headers: cors });
    const url = new URL(request.url);
    try {
      if (url.pathname.startsWith("/contributors/")) {
        if (!env.CONTRIBUTOR_COORDINATOR) {
          return json({ ok: false, error: "Contributor coordinator binding is unavailable" }, 503);
        }
        const id = env.CONTRIBUTOR_COORDINATOR.idFromName("bnb-contributor-coordinator-v1");
        const stub = env.CONTRIBUTOR_COORDINATOR.get(id);
        const coordinatorUrl = new URL(request.url);
        coordinatorUrl.pathname = url.pathname.slice("/contributors".length);
        return stub.fetch(new Request(coordinatorUrl, request));
      }
      if (url.pathname === "/execution-readiness") {
        const control = await readMasterAutomationControl(env);
        return json({
          ok: true,
          systemEnabled: control.enabled,
          executionReadiness: buildExecutionReadiness(env, control)
        });
      }
      if (url.pathname === "/health") return json({ ok: true, service: "venus-core-readonly-indexer", chainId: 56 });
      if (url.pathname === "/status") {
        const cursor = await getState(env.DB, "cursor_block");
        const lastRun = await getState(env.DB, "last_run_at");
        return json({
          ok: true,
          systemEnabled: (await readMasterAutomationControl(env)).enabled,
          cursorBlock: cursor === null ? null : Number(cursor),
          lastRunAt: lastRun,
          eventParticipants: null,
          coreMarkets: null,
          countsOmitted: true,
          note: "Full-table counts are intentionally omitted to protect the D1 read budget."
        });
      }
      if (url.pathname === "/coverage") {
        const cursor = await getState(env.DB, "cursor_block");
        const start = await getState(env.DB, "start_block");
        return json({
          ok: true,
          chainId: 56,
          configuredStartBlock: start === null ? null : Number(start),
          indexedThroughBlock: cursor === null ? null : Number(cursor),
          coverageComplete: false,
          warning: "Historical coverage is complete only from the configured START_BLOCK through indexedThroughBlock. This endpoint does not claim coverage before START_BLOCK or for any unindexed range."
        });
      }
      if (url.pathname === "/candidates") {
        const limit = Math.max(1, Math.min(500, Number(url.searchParams.get("limit") || 100)));
        const rows = await env.DB.prepare(
          "SELECT address,first_seen_block,last_seen_block,event_count FROM indexed_accounts ORDER BY last_seen_block DESC LIMIT ?"
        ).bind(limit).all();
        return json({ ok: true, eventParticipants: rows.results || [], note: "These are addresses seen in market events; event participation alone does not establish current debt or liquidation eligibility." });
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
        return json({ ok: true, debtCandidates: rows.results || [], note: "Every returned account has positive accrued debt, a positive collateral position and a Comptroller shortfall at the same pinned block. This is still not final transaction authorization or profitability proof." });
      }
      if (url.pathname === "/scan-watcher-candidates") {
        if (request.method !== "POST") return json({ error: "Use POST" }, 405);
        if (!env.ADMIN_TOKEN || request.headers.get("authorization") !== "Bearer " + env.ADMIN_TOKEN) return json({ error: "Unauthorized" }, 401);
        const masterControl = await readMasterAutomationControl(env);
        if (!masterControl.enabled) return json({ error: "Paused by master control", executionReadiness: buildExecutionReadiness(env, masterControl) }, 423);
        if (!env.WATCHER_STATE) return json({ error: "WATCHER_STATE binding is missing" }, 503);
        const rawLimit = Number(url.searchParams.get("limit") || 20);
        if (!Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > 25) return json({ error: "limit must be 1..25" }, 400);
        const watcherState = await env.WATCHER_STATE.get("venus-readonly-watcher-v1", "json");
        if (!watcherState || watcherState.version !== 1) return json({ error: "Watcher state is not initialized" }, 503);
        const { latest, safeBlock } = await getSafeBlock(env);
        const health = await screenWatcherCandidateBatch({
          rpc: (method, params) => rpc(env, method, params),
          state: watcherState,
          blockNumber: safeBlock,
          limit: rawLimit,
          concurrency: 2,
          nativeMarkets: nativeMarketsFromEnv(env)
        });
        const opportunities = health.shortfallCandidates.length
          ? await runOpportunityScan(env, safeBlock, Math.min(health.shortfallCandidates.length, 25), health.shortfallCandidates)
          : { status: "no_fresh_shortfall_candidates", checked: 0, execution: "disabled" };
        return json({
          status: "fresh_watcher_candidate_scan",
          latestBlock: latest,
          evaluatedAtBlock: safeBlock,
          health,
          opportunities,
          d1HealthReads: 0,
          d1HealthWrites: 0,
          d1OpportunityWrites: opportunities.persisted || 0,
          execution: "disabled",
          note: "Fresh KV watchlist only; every health/position read is pinned to one safe block. Historical D1 shortfall rows are not used."
        });
      }
      if (url.pathname === "/scan-position") {
        if (request.method !== "POST") return json({ error: "Use POST" }, 405);
        if (!env.ADMIN_TOKEN || request.headers.get("authorization") !== "Bearer " + env.ADMIN_TOKEN) return json({ error: "Unauthorized" }, 401);

        const masterControl = await readMasterAutomationControl(env);
        if (!masterControl.enabled) return json({ error: "Paused by master control", executionReadiness: buildExecutionReadiness(env, masterControl) }, 423);        const account = String(url.searchParams.get("account") || "").toLowerCase();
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

        const masterControl = await readMasterAutomationControl(env);
        if (!masterControl.enabled) return json({ error: "Paused by master control", executionReadiness: buildExecutionReadiness(env, masterControl) }, 423);        const rawLimit = Number(url.searchParams.get("limit") || 25);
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
      if (url.pathname === "/ten-engine-preview") {
        if (request.method !== "POST") return json({ error: "Use POST" }, 405);
        if (!env.ADMIN_TOKEN || request.headers.get("authorization") !== "Bearer " + env.ADMIN_TOKEN) return json({ error: "Unauthorized" }, 401);

        const masterControl = await readMasterAutomationControl(env);
        if (!masterControl.enabled) return json({ error: "Paused by master control", executionReadiness: buildExecutionReadiness(env, masterControl) }, 423);        const limit = Number(url.searchParams.get("limit") || 25);
        if (!Number.isInteger(limit) || limit < 1 || limit > 100) return json({ error: "limit must be 1..100" }, 400);
        return json(await runTenEngineRuntime({
          env,
          rpc: (method, params) => rpc(env, method, params),
          maxCandidates: limit
        }));
      }
      if (url.pathname === "/run-cycle") {
        if (request.method !== "POST") return json({ error: "Use POST" }, 405);
        if (!env.ADMIN_TOKEN || request.headers.get("authorization") !== "Bearer " + env.ADMIN_TOKEN) return json({ error: "Unauthorized" }, 401);
        return json(await runScheduledScanCycle(env));
      }
      if (url.pathname === "/run-once") {
        if (request.method !== "POST") return json({ error: "Use POST" }, 405);
        if (!env.ADMIN_TOKEN || request.headers.get("authorization") !== "Bearer " + env.ADMIN_TOKEN) return json({ error: "Unauthorized" }, 401);

        const masterControl = await readMasterAutomationControl(env);
        if (!masterControl.enabled) return json({ error: "Paused by master control", executionReadiness: buildExecutionReadiness(env, masterControl) }, 423);        return json(await runOneChunk(env));
      }
      return json({ error: "Not found" }, 404);
    } catch (error) {
      return json({ error: error.message || String(error) }, 500);
    }
  },
  async scheduled(controller, env, ctx) {
    await runFreshWatcherScreenCycle(env);
  }
};
