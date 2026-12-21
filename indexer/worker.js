// Preview-only autonomous indexer; deployed to the isolated preview Worker via Wrangler deploy.
// The dedicated Worker build connection keeps Cron execution isolated from Production.
import { readAccruedAccountPositions, summarizeAccruedPositions } from "./liquidation-engine.js";
import { decodeVTokenEventAccount, decodeVTokenEventAccounts, EVENT_TOPICS, validateVTokenEventLog } from "./vtoken-events.js";
import { getNextHealthScanWindow } from "./autonomous-scan.js";
import { scanAutonomousOpportunityBatch, parseAddressListJson } from "./autonomous-opportunity-scan.js";
import { getCoreMarketsFromComptroller } from "./venus-market-discovery.js";
import { MARKET_DEPLOYMENT_BLOCKS, MARKET_DEPLOYMENT_VERIFIED_AT_BLOCK, getActiveMarkets, isMarketContractAddress } from "./market-deployment-boundaries.js";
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

export async function rpc(env, method, params) {
  const endpoints = [...new Set([
    String(env.BSC_ARCHIVE_RPC_URL || "").trim(),
    // Try the NodeReal/OnFinality preview fallbacks before the trial endpoints.
    // QuickNode trial eth_getLogs is capped at five blocks, while the public
    // NodeReal BNB endpoint documents larger bounded ranges.
    String(env.BSC_FALLBACK_RPC_URLS || "").split(",").map(x => x.trim()).filter(Boolean),
    String(env.BSC_PUBLIC_RPC_URL || "").trim(),
    String(env.BSC_RPC_URLS || "").split(",").map(x => x.trim()).filter(Boolean),
    String(env.BSC_RPC_URL || "").trim()
  ].flat().filter(Boolean))];
  if (!endpoints.length) throw new Error("BSC_RPC_URL or BSC_RPC_URLS secret is not configured");
  const failures = [];
  for (const endpoint of endpoints) {
    let endpointHost = "invalid-rpc-host";
    try { endpointHost = new URL(endpoint).host || endpointHost; } catch {}
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(10000)
      });
      if (!response.ok) {
        const error = endpointHost + " " + String(method).slice(0, 80) + ": RPC HTTP " + response.status;
        failures.push(error);
        if (String(response.status) === "413") {
          // Request-size failures are deterministic for this payload. Return
          // immediately so the caller can split the filter without burning
          // subrequests against every fallback endpoint.
          const sizeError = new Error(error);
          sizeError.nonRetryable = true;
          throw sizeError;
        }
        if (/^(408|425|429|500|502|503|504)$/.test(String(response.status))) continue;
        if (endpoints.length > 1) continue;
        throw new Error(error);
      }
      const payload = await response.json();
      if (payload.error) {
        const message = String(payload.error.message || "RPC error").slice(0, 240);
        failures.push(endpointHost + " " + String(method).slice(0, 80) + ": RPC error: " + message);
        // Only provider/transient failures should rotate to another endpoint.
        // Reverts, invalid params, and unavailable historical state are deterministic.
        if (/rate.?limit|too many requests|timeout|temporar|overload/i.test(message) && endpoints.length > 1) continue;
        const error = new Error(message);
        error.nonRetryable = true;
        if (method === "eth_getLogs" && /exceed maximum block range|block range.*(?:limit|exceed)|limited to a? ?[0-9,]+.*range|more than [0-9,]+ results|too many results|exceeds max results|response (?:size )?(?:too large|exceeded)|query timeout|timed out/i.test(message)) {
          error.splitQuery = true;
          error.splitDimension = "range";
        }
        throw error;
      }
      if (payload.result === undefined) throw new Error("RPC response has no result");
      return payload.result;
    } catch (error) {
      failures.push(endpointHost + ": " + String(error?.message || error).slice(0, 200));
      if (error?.nonRetryable === true || endpoints.length === 1) throw error;
    }
  }
  throw new Error("All configured BNB RPC endpoints failed for " + String(method).slice(0, 80) + ": " + failures.join(" | "));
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
  const operations = [];
  for (const log of logs) {
    const market = String(log.address || "").toLowerCase();
    const symbol = marketMap.get(market);
    if (!symbol || !Array.isArray(log.topics)) continue;
    const eventName = Object.entries(EVENT_TOPICS).find(([, topic]) =>
      topic !== "0" && topic.toLowerCase() === String(log.topics[0]).toLowerCase()
    )?.[0];
    if (!eventName) continue;
    const participants = decodeVTokenEventAccounts(log, eventName).filter(account => !isMarketContractAddress(account));
    const eventAccount = accountFromLog(log, eventName);
    if (!participants.length && !eventAccount) continue;
    const blockNumber = Number(BigInt(log.blockNumber));
    const txHash = String(log.transactionHash).toLowerCase();
    const logIndex = Number(BigInt(log.logIndex));
    if (eventAccount) {
      operations.push({
        kind: "event",
        statement: db.prepare(
          "INSERT OR IGNORE INTO indexed_events(tx_hash,log_index,block_number,market_address,market_symbol,event_name,account_address) VALUES(?,?,?,?,?,?,?)"
        ).bind(txHash, logIndex, blockNumber, market, symbol, eventName, eventAccount)
      });
    }
    for (const account of participants) {
      operations.push({
        kind: "account",
        statement: db.prepare(
          "INSERT INTO indexed_accounts(address,first_seen_block,last_seen_block,event_count) " +
          "VALUES(?,?,?,(SELECT COUNT(*) FROM indexed_events WHERE account_address=?)) " +
          "ON CONFLICT(address) DO UPDATE SET first_seen_block=MIN(first_seen_block,excluded.first_seen_block), " +
          "last_seen_block=MAX(last_seen_block,excluded.last_seen_block), " +
          "event_count=(SELECT COUNT(*) FROM indexed_events WHERE account_address=?)"
        ).bind(account, blockNumber, blockNumber, account, account)
      });
    }
  }
  let eventsSaved = 0;
  let accountsTouched = 0;
  // Keep D1 batches bounded; event and participant writes are idempotent.
  for (let i = 0; i < operations.length; i += 80) {
    const batch = operations.slice(i, i + 80);
    const results = await db.batch(batch.map(item => item.statement));
    for (let j = 0; j < results.length; j++) {
      if (Number(results[j]?.meta?.changes || 0) <= 0) continue;
      if (batch[j].kind === "event") eventsSaved++;
      else accountsTouched++;
    }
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
  let acceptedFinalizedBlock = false;
  try {
    const finalized = await rpc(env, "eth_getBlockByNumber", ["finalized", false]);
    if (finalized?.number) {
      const candidate = Number(BigInt(finalized.number));
      // Providers can disagree briefly or return a finalized height ahead of
      // the latest height observed from another endpoint. Never trust that
      // inconsistent value; use the configured confirmation-depth fallback.
      if (Number.isSafeInteger(candidate) && candidate >= 0 && candidate <= latest) {
        safeBlock = candidate;
        acceptedFinalizedBlock = true;
      }
    }
  } catch {
    // Fall back to a conservative confirmation depth when finalized is unavailable.
  }
  if (!acceptedFinalizedBlock) {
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

async function scanCandidateHealth(env, limit, offset) {
  if (!env.DB) throw new Error("D1 binding DB is missing");
  const { latest, safeBlock, blockTag } = await getSafeBlock(env);
  const rows = await env.DB.prepare(
    "SELECT address FROM indexed_accounts WHERE address NOT IN (SELECT address FROM indexed_markets) ORDER BY last_seen_block DESC LIMIT ? OFFSET ?"
  ).bind(limit, offset).all();
  const candidates = rows.results || [];
  let scanned = 0;
  let errors = 0;
  let shortfall = 0;
  let accountsWithDebt = 0;
  let accountsWithCollateral = 0;
  let shortfallAccountsWithDebtAndCollateral = 0;
  const now = new Date().toISOString();
  const nativeMarkets = nativeMarketsFromEnv(env);
  for (const row of candidates) {
    const address = String(row.address || "").toLowerCase();
    if (!/^0x[a-f0-9]{40}$/.test(address)) { errors++; continue; }
    const callData = "0x5ec88c79" + address.slice(2).padStart(64, "0");
    let result;
    try {
      result = await rpc(env, "eth_call", [
        { to: CORE_COMPTROLLER, data: callData },
        blockTag
      ]);
    } catch {
      errors++;
      continue;
    }
    if (typeof result !== "string" || !/^0x[0-9a-fA-F]{192}$/.test(result)) {
      errors++;
      continue;
    }
    const words = result.slice(2).match(/.{64}/g);
    const errorCode = BigInt("0x" + words[0]);
    const liquidity = BigInt("0x" + words[1]);
    const accountShortfall = BigInt("0x" + words[2]);
    if (errorCode !== 0n) { errors++; continue; }
    let positionSnapshot;
    try {
      positionSnapshot = await readAccruedAccountPositions({
        rpc: (method, params) => rpc(env, method, params),
        comptroller: CORE_COMPTROLLER,
        account: address,
        blockTag,
        nativeMarkets
      });
    } catch {
      // A health result without a complete debt/collateral read is not a usable borrower record.
      errors++;
      continue;
    }
    const positionSummary = summarizeAccruedPositions(positionSnapshot.positions);
    const { debtMarketCount, collateralMarketCount, hasDebt, hasCollateral, hasDebtAndCollateral } = positionSummary;
    const status = accountShortfall > 0n ? "shortfall" : "healthy";
    await env.DB.prepare(
      "INSERT OR REPLACE INTO indexed_account_positions(address,block_number,debt_market_count,collateral_market_count,positions_json,scanned_at) " +
      "VALUES(?,?,?,?,?,?)"
    ).bind(
      address, safeBlock, debtMarketCount, collateralMarketCount,
      JSON.stringify(positionSnapshot.positions), now
    ).run();
    await env.DB.prepare(
      "INSERT INTO indexed_account_health(address,block_number,error_code,liquidity_raw,shortfall_raw,health_status,scanned_at) " +
      "VALUES(?,?,?,?,?,?,?) ON CONFLICT(address) DO UPDATE SET " +
      "block_number=excluded.block_number,error_code=excluded.error_code,liquidity_raw=excluded.liquidity_raw," +
      "shortfall_raw=excluded.shortfall_raw,health_status=excluded.health_status,scanned_at=excluded.scanned_at"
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
    requested: limit,
    candidates: candidates.length,
    scanned,
    rpcErrors: errors,
    shortfallAccounts: shortfall,
    accountsWithDebt,
    accountsWithCollateral,
    shortfallAccountsWithDebtAndCollateral,
    note: "Only accounts with same-block accrued debt and collateral positions plus a positive Comptroller shortfall are returned as debt candidates. The Comptroller shortfall view may use stored market accounting while position reads simulate accrual; re-evaluate with transaction-level state before acting. This is screening only, not authorization or profitability proof."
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
  const missingBoundaries = markets.filter(m => !Number.isSafeInteger(MARKET_DEPLOYMENT_BLOCKS[String(m.address).toLowerCase()]));
  if (missingBoundaries.length) {
    throw new Error("Verified deployment boundary manifest is missing " + missingBoundaries.length + " current Comptroller markets; refusing incomplete historical coverage");
  }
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
    ? Math.max(1, Math.min(10000, configuredChunk)) : 100;
  const fromBlock = cursor + 1;
  if (fromBlock > safeLatest) {
    return { status: "caught_up", latest, safeLatest, cursor, markets: markets.length, events: 0, accounts: 0 };
  }
  // Pin one block window across multiple scheduled invocations. Querying all
  // 55 markets in one eth_getLogs request exceeds some gateways' payload and
  // Worker subrequest limits, so persist a bounded market offset per cycle.
  const pendingToText = await getState(db, "pending_to_block");
  const toBlock = pendingToText === null || pendingToText === ""
    ? Math.min(safeLatest, fromBlock + chunk - 1)
    : Number(pendingToText);
  if (!Number.isSafeInteger(toBlock) || toBlock < fromBlock || toBlock > safeLatest) {
    throw new Error("Stored pending_to_block is invalid or ahead of the verified safe block; refusing to advance the index cursor");
  }
  if (pendingToText === null || pendingToText === "") {
    await setState(db, "pending_to_block", toBlock);
  }
  const marketMap = new Map(markets.map(m => [m.address, m.symbol]));
  await db.batch(markets.map(m => db.prepare(
    "INSERT INTO indexed_markets(address,symbol,updated_at) VALUES(?,?,?) ON CONFLICT(address) DO UPDATE SET symbol=excluded.symbol,updated_at=excluded.updated_at"
  ).bind(m.address, m.symbol, new Date().toISOString())));

  // Only query markets after their independently verified first code-bearing
  // block. This avoids scanning dozens of not-yet-deployed vTokens at the
  // beginning of Venus history and keeps the event index complete.
  const activeMarkets = getActiveMarkets(markets, toBlock);
  if (!activeMarkets.length) {
    await setState(db, "market_offset", 0);
    await setState(db, "pending_to_block", "");
    await setState(db, "cursor_block", toBlock);
    await setState(db, "last_run_at", new Date().toISOString());
    return { status: "no_markets_deployed_in_range", fromBlock, toBlock, latest, safeLatest, cursorAdvanced: true };
  }
  const manifestVersion = String(MARKET_DEPLOYMENT_VERIFIED_AT_BLOCK);
  const storedManifestVersion = await getState(db, "market_boundary_manifest_block");
  if (storedManifestVersion !== manifestVersion) {
    // The prior offset was measured against the unfiltered 55-market list.
    // Reset only this continuation pointer; all event writes are idempotent.
    await setState(db, "market_offset", 0);
    await setState(db, "market_boundary_manifest_block", manifestVersion);
  }
  const topics = Object.values(EVENT_TOPICS).filter(t => t !== "0");
  if (topics.length !== 5) {
    throw new Error("Event topic constants are not configured; refusing to advance the index cursor");
  }
  const storedMarketOffset = Number(await getState(db, "market_offset") || 0);
  if (!Number.isSafeInteger(storedMarketOffset) || storedMarketOffset < 0 || storedMarketOffset >= activeMarkets.length) {
    throw new Error("Stored market_offset is invalid for the verified active-market set; refusing to advance the index cursor");
  }
  // Query all currently deployed Core markets together. The adaptive splitter
  // narrows topics, addresses, or block ranges only when the RPC rejects a filter.
  const marketBatchSize = Math.min(55, activeMarkets.length);
  const marketBatch = activeMarkets.slice(storedMarketOffset, storedMarketOffset + marketBatchSize);
  const batchMap = new Map(marketBatch.map(m => [m.address, m.symbol]));
  // Split event topics first on HTTP 413: a five-topic OR filter can be
  // rejected even when the market list and block window are already small.
  // Then split markets and finally the block range, within a strict request budget.
  let logSubqueries = 0;
  const maxLogSubqueries = 30;
  async function fetchLogsAdaptive(addresses, rangeStart, rangeEnd, eventTopics) {
    logSubqueries++;
    if (logSubqueries > maxLogSubqueries) {
      throw new Error("eth_getLogs exceeded the bounded topic/market/range split-query budget");
    }
    try {
      const result = await rpc(env, "eth_getLogs", [{
        address: addresses,
        fromBlock: "0x" + rangeStart.toString(16),
        toBlock: "0x" + rangeEnd.toString(16),
        topics: [eventTopics]
      }]);
      if (!Array.isArray(result)) {
        throw new Error("RPC eth_getLogs returned a non-array result; cursor was not advanced");
      }
      return result;
    } catch (error) {
      const shouldSplit = error?.splitQuery === true || /413/.test(String(error?.message || error));
      if (!shouldSplit) throw error;
      if (error?.splitDimension === "range" && rangeStart < rangeEnd) {
        const middle = Math.floor((rangeStart + rangeEnd) / 2);
        const left = await fetchLogsAdaptive(addresses, rangeStart, middle, eventTopics);
        const right = await fetchLogsAdaptive(addresses, middle + 1, rangeEnd, eventTopics);
        return left.concat(right);
      }
      if (eventTopics.length > 1) {
        const middle = Math.floor(eventTopics.length / 2);
        const left = await fetchLogsAdaptive(addresses, rangeStart, rangeEnd, eventTopics.slice(0, middle));
        const right = await fetchLogsAdaptive(addresses, rangeStart, rangeEnd, eventTopics.slice(middle));
        return left.concat(right);
      }
      if (addresses.length > 1) {
        const middle = Math.floor(addresses.length / 2);
        const left = await fetchLogsAdaptive(addresses.slice(0, middle), rangeStart, rangeEnd, eventTopics);
        const right = await fetchLogsAdaptive(addresses.slice(middle), rangeStart, rangeEnd, eventTopics);
        return left.concat(right);
      }
      if (rangeStart < rangeEnd) {
        const middle = Math.floor((rangeStart + rangeEnd) / 2);
        const left = await fetchLogsAdaptive(addresses, rangeStart, middle, eventTopics);
        const right = await fetchLogsAdaptive(addresses, middle + 1, rangeEnd, eventTopics);
        return left.concat(right);
      }
      throw error;
    }
  }
  const logs = await fetchLogsAdaptive(marketBatch.map(m => m.address), fromBlock, toBlock, topics);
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
  }
  for (const log of canonicalLogs) {
    const blockNumber = Number(BigInt(log.blockNumber));
    if (!Number.isSafeInteger(blockNumber) || blockNumber < fromBlock || blockNumber > toBlock) {
      throw new Error("RPC returned a log outside the requested block range; cursor was not advanced");
    }
  }

  const persisted = await persistLogs(db, canonicalLogs, batchMap);
  const nextMarketOffset = storedMarketOffset + marketBatch.length;
  if (nextMarketOffset < activeMarkets.length) {
    await setState(db, "market_offset", nextMarketOffset);
    await setState(db, "last_run_at", new Date().toISOString());
    return {
      status: "indexing_market_batch",
      fromBlock,
      toBlock,
      latest,
      safeLatest,
      marketsTotal: activeMarkets.length,
      allMarketsTotal: markets.length,
      marketsProcessed: nextMarketOffset,
      marketBatchSize: marketBatch.length,
      logsReturned: canonicalLogs.length,
      eventsSaved: persisted.eventsSaved,
      accountRowsTouched: persisted.accountsTouched,
      cursorAdvanced: false
    };
  }
  // Clear continuation state before moving the block cursor. If any write fails,
  // the old cursor causes an idempotent replay rather than a skipped market batch.
  await setState(db, "market_offset", 0);
  await setState(db, "pending_to_block", "");
  await setState(db, "cursor_block", toBlock);
  await setState(db, "last_run_at", new Date().toISOString());
  return {
    status: "indexed",
    fromBlock,
    toBlock,
    latest,
    safeLatest,
    markets: markets.length,
    logsReturned: canonicalLogs.length,
    eventsSaved: persisted.eventsSaved,
    accountRowsTouched: persisted.accountsTouched,
    cursorAdvanced: true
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
  // MAX_REPAY_USD_WAD is optional: unset/0 means no arbitrary notional cap.
  // Venus close factor, actual debt/collateral and live flash liquidity remain binding.
  try {
    if (BigInt(env.MAX_REPAY_USD_WAD || "0") < 0n) missing.push("MAX_REPAY_USD_WAD must be non-negative");
  } catch { missing.push("valid MAX_REPAY_USD_WAD"); }
  if (missing.length) return { status: "not_configured", missing, execution: "disabled", checked: 0 };

  const routers = parseAddressListJson(env.DEX_ROUTER_ALLOWLIST_JSON, "DEX_ROUTER_ALLOWLIST_JSON");
  const bridges = parseAddressListJson(env.DEX_BRIDGE_TOKENS_JSON || "[]", "DEX_BRIDGE_TOKENS_JSON");
  if (!routers.length) return { status: "not_configured", missing: ["at least one reviewed DEX router"], execution: "disabled", checked: 0 };
  const totalRow = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM indexed_account_health h " +
    "JOIN indexed_account_positions p ON p.address=h.address AND p.block_number=h.block_number " +
    "WHERE h.block_number=? AND h.health_status='shortfall' AND p.debt_market_count>0 AND p.collateral_market_count>0"
  ).bind(blockNumber).first();
  const total = Number(totalRow?.n || 0);
  const storedOffset = Number(await getState(env.DB, "opportunity_scan_offset") || 0);
  let continuation = null;
  try {
    const raw = await getState(env.DB, "opportunity_scan_continuation");
    continuation = raw ? JSON.parse(raw) : null;
  } catch {
    continuation = null;
  }
  const cursor = continuation?.cursor;
  const validIndex = value => Number.isSafeInteger(value) && value >= 0;
  const candidatesValid = Array.isArray(continuation?.candidates) &&
    continuation.candidates.length > 0 &&
    continuation.candidates.every(address => typeof address === "string" && /^0x[a-f0-9]{40}$/.test(address)) &&
    new Set(continuation.candidates).size === continuation.candidates.length;
  const cursorValid = cursor && typeof cursor === "object" && !Array.isArray(cursor) &&
    validIndex(cursor.candidateIndex) && validIndex(cursor.pairIndex) &&
    validIndex(cursor.pathIndex) && validIndex(cursor.routerIndex) &&
    cursor.blockTag === ("0x" + Number(continuation?.blockNumber).toString(16)) &&
    Array.isArray(cursor.candidates) &&
    cursor.candidates.length === continuation?.candidates?.length &&
    cursor.candidates.every((address, index) => address === continuation.candidates[index]);
  const reusable = Number.isSafeInteger(continuation?.blockNumber) &&
    continuation.blockNumber >= 0 && continuation.blockNumber <= blockNumber &&
    candidatesValid && validIndex(continuation.offset) &&
    validIndex(continuation.nextOffset) && continuation.nextOffset >= continuation.offset &&
    cursorValid && cursor.candidateIndex < continuation.candidates.length;
  if (!reusable && !total) {
    await setState(env.DB, "opportunity_scan_offset", 0);
    await setState(env.DB, "opportunity_scan_continuation", "");
    return { status: "no_shortfall_candidates", blockNumber, candidates: 0, checked: 0, execution: "disabled" };
  }
  let scanBlockNumber = reusable ? continuation.blockNumber : blockNumber;
  const blockTag = "0x" + Number(scanBlockNumber).toString(16);
  let window;
  let candidates;
  let resumeCursor = null;
  if (reusable) {
    candidates = continuation.candidates;
    resumeCursor = continuation.cursor;
    window = { offset: continuation.offset, limit: candidates.length, nextOffset: continuation.nextOffset };
  } else {
    if (continuation) await setState(env.DB, "opportunity_scan_continuation", "");
    window = getNextHealthScanWindow({ total, offset: storedOffset, batchSize: candidateLimit });
    const rows = await env.DB.prepare(
      "SELECT h.address FROM indexed_account_health h " +
      "JOIN indexed_account_positions p ON p.address=h.address AND p.block_number=h.block_number " +
      "WHERE h.block_number=? AND h.health_status='shortfall' AND p.debt_market_count>0 AND p.collateral_market_count>0 " +
      "ORDER BY h.scanned_at ASC, h.address ASC LIMIT ? OFFSET ?"
    ).bind(scanBlockNumber, window.limit, window.offset).all();
    candidates = (rows.results || []).map(row => row.address);
  }
  const maxChecksValue = Number(env.MAX_OPPORTUNITY_CHECKS || 10);
  const maxChecks = Number.isInteger(maxChecksValue) ? Math.max(1, Math.min(100, maxChecksValue)) : 10;
  const slippageValue = Number(env.SLIPPAGE_BPS || 100);
  const slippageBps = Number.isInteger(slippageValue) ? Math.max(0, Math.min(2_000, slippageValue)) : 100;
  const result = await scanAutonomousOpportunityBatch({
    rpc: (method, params) => rpc(env, method, params),
    blockTag,
    candidates,
    resumeCursor,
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
    maxRepayUsdWad: env.MAX_REPAY_USD_WAD || "0",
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
    const id = [scanBlockNumber, fundingMode, pairToken, borrower, borrowedMarket, collateralMarket, router, path.join(",")].join(":");
    statements.push(env.DB.prepare(
      "INSERT INTO indexed_opportunity_checks(id,block_number,borrower,borrowed_market,collateral_market,router,swap_path,status,net_profit_usd_wad,result_json,scanned_at) " +
      "VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,net_profit_usd_wad=excluded.net_profit_usd_wad,result_json=excluded.result_json,scanned_at=excluded.scanned_at"
    ).bind(
      id, scanBlockNumber, borrower, borrowedMarket, collateralMarket, router,
      JSON.stringify(path), String(item.status || "rejected"),
      item.netProfitUsdWad == null ? null : String(item.netProfitUsdWad),
      JSON.stringify(item), now
    ));
  }
  for (let i = 0; i < statements.length; i += 80) {
    await env.DB.batch(statements.slice(i, i + 80));
  }
  if (result.completed === true) {
    await setState(env.DB, "opportunity_scan_offset", window.nextOffset);
    await setState(env.DB, "opportunity_scan_continuation", "");
  } else if (result.continuationCursor) {
    await setState(env.DB, "opportunity_scan_continuation", JSON.stringify({
      blockNumber: scanBlockNumber,
      offset: window.offset,
      nextOffset: window.nextOffset,
      candidates,
      cursor: result.continuationCursor
    }));
  } else {
    throw new Error("Opportunity scan returned neither completion nor a continuation cursor");
  }
  await setState(env.DB, "last_opportunity_scan_at", now);
  return {
    ...result,
    candidateWindow: { total, blockNumber: scanBlockNumber, offset: window.offset, requested: window.limit, nextOffset: window.nextOffset, continuationPending: result.completed !== true },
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

export async function runScheduledScanCycle(env, batchSize = 25) {
  if (!env.DB) throw new Error("D1 binding DB is missing");
  const leaseUntil = await acquireScheduledCycleLock(env.DB);
  if (!leaseUntil) return { status: "already_running", execution: "disabled" };
  try {
    const indexing = await runOneChunk(env);
    const healthFilterVersion = "market-contract-exclusion-v1";
    if (await getState(env.DB, "health_candidate_filter_version") !== healthFilterVersion) {
      await setState(env.DB, "health_scan_offset", 0);
      await setState(env.DB, "health_candidate_filter_version", healthFilterVersion);
    }
    const countRow = await env.DB.prepare("SELECT COUNT(*) AS n FROM indexed_accounts a WHERE NOT EXISTS (SELECT 1 FROM indexed_markets m WHERE lower(m.address)=lower(a.address))").first();
    const totalCandidates = Number(countRow?.n || 0);
    const storedOffset = Number(await getState(env.DB, "health_scan_offset") || 0);
    const window = getNextHealthScanWindow({ total: totalCandidates, offset: storedOffset, batchSize });
    const health = window.limit > 0
      ? await scanCandidateHealth(env, window.limit, window.offset)
      : { status: "no_candidates", chainId: 56, candidates: 0, scanned: 0, shortfallAccounts: 0 };
    await setState(env.DB, "health_scan_offset", window.nextOffset);
    await setState(env.DB, "last_health_scan_at", new Date().toISOString());
    const opportunityLimit = Number(env.OPPORTUNITY_CANDIDATE_LIMIT || 3);
    const opportunities = Number.isSafeInteger(health.evaluatedAtBlock)
      ? await runOpportunityScan(env, health.evaluatedAtBlock, Number.isInteger(opportunityLimit) ? Math.max(1, Math.min(20, opportunityLimit)) : 3)
      : { status: "no_health_block", checked: 0, execution: "disabled" };
    await setState(env.DB, "last_cycle_success_at", new Date().toISOString());
    await setState(env.DB, "last_cycle_error", "");
    await setState(env.DB, "last_cycle_error_at", "");
    return {
      status: "autonomous_opportunity_scan_cycle",
      indexing,
      health,
      opportunities,
      candidateTotal: totalCandidates,
      nextHealthScanOffset: window.nextOffset,
      execution: "disabled"
    };
  } catch (error) {
    // Persist a bounded, URL-redacted failure diagnostic without advancing
    // the indexing cursor. The original error is still rethrown for telemetry.
    const message = String(error?.message || error)
      .replace(/https?:\/\/\S+/gi, "[redacted-url]")
      .slice(0, 400);
    try {
      await setState(env.DB, "last_cycle_error", message);
      await setState(env.DB, "last_cycle_error_at", new Date().toISOString());
    } catch {
      // Preserve the original cycle failure if diagnostic persistence fails.
    }
    throw error;
  } finally {
    await releaseScheduledCycleLock(env.DB, leaseUntil);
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
        const count = await env.DB.prepare("SELECT COUNT(*) AS n FROM indexed_accounts").first();
        const eligible = await env.DB.prepare("SELECT COUNT(*) AS n FROM indexed_accounts a WHERE NOT EXISTS (SELECT 1 FROM indexed_markets m WHERE lower(m.address)=lower(a.address))").first();
        const markets = await env.DB.prepare("SELECT COUNT(*) AS n FROM indexed_markets").first();
        return json({ ok: true, cursorBlock: cursor === null ? null : Number(cursor), lastRunAt: lastRun, eventParticipants: count?.n || 0, borrowerCandidates: eligible?.n || 0, coreMarkets: markets?.n || 0 });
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
          "SELECT address,first_seen_block,last_seen_block,event_count FROM indexed_accounts a WHERE NOT EXISTS (SELECT 1 FROM indexed_markets m WHERE lower(m.address)=lower(a.address)) ORDER BY last_seen_block DESC LIMIT ?"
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
          "AND NOT EXISTS (SELECT 1 FROM indexed_markets m WHERE lower(m.address)=lower(h.address)) " +
          "ORDER BY h.block_number DESC LIMIT ?"
        ).bind(limit).all();
        return json({ ok: true, debtCandidates: rows.results || [], note: "Every returned account has positive accrued debt, a positive collateral position and a Comptroller shortfall at the same pinned block. This is still not final transaction authorization or profitability proof." });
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
    await runScheduledScanCycle(env);
  }
};
