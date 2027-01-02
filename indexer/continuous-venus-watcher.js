import { EVENT_TOPICS, decodeVTokenEventAccounts, validateVTokenEventLog } from "./vtoken-events.js";

const COMPTROLLER = "0xfd36e2c2a6789db23113685031d7f16329158384";
const GET_ALL_MARKETS_SELECTOR = "0xb0772d0b";
const LIQUIDITY_SELECTOR = "0x5ec88c79";
const STATE_KEY = "venus-readonly-watcher-v1";
const ZERO = "0x0000000000000000000000000000000000000000";
const MAX_BLOCK_RANGE = 500;

export function getScanRange(cursorBlock, safeBlock, maxRange = MAX_BLOCK_RANGE) {
  if (!Number.isSafeInteger(cursorBlock) || !Number.isSafeInteger(safeBlock) ||
      !Number.isSafeInteger(maxRange) || maxRange < 1) throw new Error("Invalid watcher scan range");
  const fromBlock = cursorBlock + 1;
  return { fromBlock, toBlock: Math.min(safeBlock, fromBlock + maxRange - 1) };
}

export function chunkAddresses(addresses, size = 10) {
  if (!Array.isArray(addresses) || !Number.isSafeInteger(size) || size < 1) throw new Error("Invalid address chunk input");
  const chunks = [];
  for (let i = 0; i < addresses.length; i += size) chunks.push(addresses.slice(i, i + size));
  return chunks;
}
const DEFAULT_RPCS = [
  // 1RPC public quota was exhausted in live runs. Pocket is primary and accepts
  // bounded address batches; OnFinality is an archive-capable fallback; PublicNode
  // is a recent-log fallback. Official BNB dataseeds have eth_getLogs disabled.
  "https://bsc.api.pocket.network",
  "https://bnb.api.onfinality.io/public",
  "https://bsc-rpc.publicnode.com"
];
const TOPIC_TO_EVENT = new Map([
  [EVENT_TOPICS.Mint.toLowerCase(), "Mint"],
  [EVENT_TOPICS.Redeem.toLowerCase(), "Redeem"],
  [EVENT_TOPICS.Borrow.toLowerCase(), "Borrow"],
  [EVENT_TOPICS.RepayBorrow.toLowerCase(), "RepayBorrow"],
  [EVENT_TOPICS.Transfer.toLowerCase(), "Transfer"]
]);

function encodeAddress(address) {
  if (!/^0x[0-9a-f]{40}$/i.test(address || "")) throw new Error("Invalid account address");
  return address.slice(2).toLowerCase().padStart(64, "0");
}

function parseWord(data, index) {
  if (typeof data !== "string" || !/^0x[0-9a-f]+$/i.test(data)) throw new Error("Malformed ABI data");
  const body = data.slice(2);
  const start = index * 64;
  const value = body.slice(start, start + 64);
  if (value.length !== 64) throw new Error("Truncated ABI word");
  return BigInt("0x" + value);
}

export function decodeMarketAddresses(data) {
  if (typeof data !== "string" || !/^0x(?:[0-9a-f]{64})+$/i.test(data)) throw new Error("Malformed getAllMarkets ABI data");
  const words = data.slice(2).match(/.{64}/g) || [];
  const offsetBytes = BigInt("0x" + words[0]);
  if (offsetBytes % 32n !== 0n) throw new Error("Unaligned getAllMarkets offset");
  const offset = Number(offsetBytes / 32n);
  if (!Number.isSafeInteger(offset) || offset < 1 || offset >= words.length) throw new Error("Invalid getAllMarkets offset");
  const length = Number(BigInt("0x" + words[offset]));
  if (!Number.isSafeInteger(length) || length < 1 || length > 100 || offset + length >= words.length + 1) {
    throw new Error("Invalid getAllMarkets length");
  }
  const markets = [];
  const seen = new Set();
  for (let i = 0; i < length; i++) {
    const value = words[offset + 1 + i];
    if (!/^0{24}[0-9a-f]{40}$/i.test(value)) throw new Error("Malformed market address");
    const address = "0x" + value.slice(-40).toLowerCase();
    if (address === ZERO || seen.has(address)) throw new Error("Zero or duplicate market address");
    seen.add(address);
    markets.push(address);
  }
  return markets;
}

export function decodeAccountLiquidity(data) {
  if (typeof data !== "string" || !/^0x[0-9a-f]{192}$/i.test(data)) {
    throw new Error("Comptroller returned malformed getAccountLiquidity data");
  }
  const errorCode = parseWord(data, 0);
  const liquidityRaw = parseWord(data, 1);
  const shortfallRaw = parseWord(data, 2);
  if (errorCode !== 0n) throw new Error("Comptroller getAccountLiquidity error " + errorCode);
  return {
    liquidityRaw: liquidityRaw.toString(),
    shortfallRaw: shortfallRaw.toString(),
    shortfall: shortfallRaw > 0n
  };
}

export function decodeBorrowerEvents(logs, fromBlock, toBlock, marketAddresses = []) {
  if (!Array.isArray(logs)) throw new Error("eth_getLogs did not return an array");
  const marketSet = new Set(marketAddresses.map(address => String(address).toLowerCase()));
  const found = new Map();
  for (const log of logs) {
    if (log?.removed === true) continue;
    const eventName = TOPIC_TO_EVENT.get(String(log?.topics?.[0] || "").toLowerCase());
    if (!eventName || !validateVTokenEventLog(log, eventName)) {
      throw new Error("Unexpected or malformed " + eventName + " market event");
    }
    const block = Number(BigInt(log.blockNumber));
    if (!Number.isSafeInteger(block) || block < fromBlock || block > toBlock) {
      throw new Error("RPC returned an event outside the requested block range");
    }
    const accounts = decodeVTokenEventAccounts(log, eventName);
    for (const account of accounts) {
      if (!account || account === ZERO || marketSet.has(account)) continue;
      const previous = found.get(account);
      if (!previous || block >= previous.lastEventBlock) {
        found.set(account, {
          address: account,
          lastEventBlock: block,
          lastEventName: eventName
        });
      }
    }
  }
  return [...found.values()];
}

function initialState(safeBlock) {
  return {
    version: 1,
    cursorBlock: Math.max(0, safeBlock - 40),
    pending: [],
    tracked: [],
    recheckCursor: 0,
    candidates: [],
    runs: 0,
    totalLogs: 0,
    totalBorrowersSeen: 0,
    totalShortfallChecks: 0,
    lastRunAt: null,
    lastError: null
  };
}

function normalizeState(value, safeBlock) {
  if (!value || value.version !== 1 || !Number.isSafeInteger(value.cursorBlock) ||
      !Array.isArray(value.pending) || !Array.isArray(value.candidates)) return initialState(safeBlock);
  return {
    ...initialState(safeBlock),
    ...value,
    pending: value.pending.slice(0, 500),
    tracked: Array.isArray(value.tracked) ? value.tracked.slice(0, 1000) : [],
    recheckCursor: Number.isSafeInteger(value.recheckCursor) && value.recheckCursor >= 0 ? value.recheckCursor : 0,
    candidates: value.candidates.slice(0, 100)
  };
}

function eventPriority(name) {
  return ({ Borrow: 5, RepayBorrow: 4, Redeem: 3, Mint: 2, Transfer: 1 })[name] || 0;
}

function mergePending(existing, discovered) {
  const map = new Map(existing.map(item => [String(item.address).toLowerCase(), item]));
  for (const item of discovered) {
    const key = item.address.toLowerCase();
    const previous = map.get(key);
    if (!previous || eventPriority(item.lastEventName) > eventPriority(previous.lastEventName) ||
        (eventPriority(item.lastEventName) === eventPriority(previous.lastEventName) && item.lastEventBlock >= previous.lastEventBlock)) {
      map.set(key, item);
    }
  }
  return [...map.values()].sort((a, b) => eventPriority(b.lastEventName) - eventPriority(a.lastEventName) || b.lastEventBlock - a.lastEventBlock);
}

function mergeTracked(existing, discovered) {
  const map = new Map(existing.map(item => [String(item.address).toLowerCase(), item]));
  for (const item of discovered) {
    const key = item.address.toLowerCase();
    const previous = map.get(key);
    if (!previous) {
      map.set(key, item);
    } else if (item.lastEventBlock >= previous.lastEventBlock) {
      const lastEventName = eventPriority(item.lastEventName) > eventPriority(previous.lastEventName)
        ? item.lastEventName : previous.lastEventName;
      map.set(key, { ...item, lastEventName });
    }
  }
  return [...map.values()]
    .sort((a, b) => eventPriority(b.lastEventName) - eventPriority(a.lastEventName) || b.lastEventBlock - a.lastEventBlock)
    .slice(0, 1000);
}

export async function rpc(env, method, params) {
  const configured = String(env.BSC_RPC_URLS || "").split(",").map(value => value.trim()).filter(Boolean);
  const endpoints = [...new Set([...configured, ...DEFAULT_RPCS])].slice(0, 3);
  const failures = [];
  for (const endpoint of endpoints) {
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
      });
      if (!response.ok) {
        failures.push("HTTP " + response.status);
        // 401/403 can be endpoint-specific (egress policy or provider ACL).
        // Fail over to the next public endpoint instead of aborting the whole cycle.
        if ([400, 401, 403, 408, 425, 429, 500, 502, 503, 504].includes(response.status)) continue;
        throw new Error("RPC HTTP " + response.status);
      }
      const payload = await response.json();
      if (payload.error) {
        const message = String(payload.error.message || "RPC error").slice(0, 200);
        failures.push(message);
        if (/rate.?limit|too many requests|timeout|temporar|overload|quota|limit exceeded/i.test(message)) continue;
        throw new Error(message);
      }
      if (payload.result === undefined) throw new Error("RPC response omitted result");
      return payload.result;
    } catch (error) {
      failures.push(String(error?.message || error).slice(0, 200));
      if (/^RPC HTTP 4(?!00|08|25|29)/.test(String(error?.message || ""))) throw error;
    }
  }
  throw new Error("All public BNB RPC endpoints failed: " + failures.join(" | "));
}

async function checkAccount(env, address, blockTag) {
  const data = LIQUIDITY_SELECTOR + encodeAddress(address);
  const result = await rpc(env, "eth_call", [{ to: COMPTROLLER, data }, blockTag]);
  return decodeAccountLiquidity(result);
}

export { MonitoringCoordinator } from "./monitoring-coordinator.mjs";

async function enqueueDeviceTask(env, task) {
  if (!env.MONITORING_COORDINATOR) return { queued: false, reason: "coordinator_binding_missing" };
  const token = String(env.WATCHER_CONTROL_TOKEN || "");
  if (token.length < 32) return { queued: false, reason: "watcher_control_token_missing" };
  const id = env.MONITORING_COORDINATOR.idFromName("bnb-readonly-monitoring-coordinator-v1");
  const stub = env.MONITORING_COORDINATOR.get(id);
  const response = await stub.fetch("https://monitoring-coordinator.internal/admin/tasks", {
    method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify(task)
  });
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error("Node task enqueue HTTP " + response.status + ": " + String(result.error || "unknown error"));
  return { queued: result.created === true, duplicate: result.created === false };
}

export async function runWatchCycle(env) {
  if (!env.WATCHER_STATE) throw new Error("WATCHER_STATE KV binding is missing");
  const chainId = await rpc(env, "eth_chainId", []);
  if (BigInt(chainId) !== 56n) throw new Error("Configured RPC is not BNB Chain (chainId 56)");
  const latest = Number(BigInt(await rpc(env, "eth_blockNumber", [])));
  if (!Number.isSafeInteger(latest) || latest < 20) throw new Error("Invalid BNB latest block");
  const safeBlock = latest - 15;
  const blockTag = "0x" + safeBlock.toString(16);
  const pinnedBlock = await rpc(env, "eth_getBlockByNumber", [blockTag, false]);
  const safeBlockHash = String(pinnedBlock?.hash || "").toLowerCase();
  if (Number(BigInt(pinnedBlock?.number || "0x0")) !== safeBlock || !/^0x[a-f0-9]{64}$/.test(safeBlockHash)) {
    throw new Error("Could not verify the canonical hash for the watcher's pinned safe block");
  }
  const stored = await env.WATCHER_STATE.get(STATE_KEY, "json");
  const state = normalizeState(stored, safeBlock);
  const marketData = await rpc(env, "eth_call", [{ to: COMPTROLLER, data: GET_ALL_MARKETS_SELECTOR }, blockTag]);
  const markets = decodeMarketAddresses(marketData);
  if (!Array.isArray(markets) || markets.length < 1 || markets.length > 100) {
    throw new Error("Comptroller returned an invalid Core market set; cursor was not advanced.");
  }
  const marketSet = new Set(markets);
  // Remove legacy queue/track entries that are market contracts, not borrower accounts.
  state.pending = state.pending.filter(item =>
    !marketSet.has(String(item.address).toLowerCase()) &&
    ["Borrow", "RepayBorrow"].includes(item.lastEventName)
  );
  state.tracked = state.tracked.filter(item => !marketSet.has(String(item.address).toLowerCase()));
  state.candidates = state.candidates.filter(item => !marketSet.has(String(item.address).toLowerCase()));

  const { fromBlock, toBlock } = getScanRange(state.cursorBlock, safeBlock);
  let discovered = [];
  let logsReturned = 0;
  let nextCursor = state.cursorBlock;
  if (fromBlock <= toBlock) {
    const topics = [[EVENT_TOPICS.Mint, EVENT_TOPICS.Redeem, EVENT_TOPICS.Borrow, EVENT_TOPICS.RepayBorrow, EVENT_TOPICS.Transfer]];
    const allLogs = [];
    // Pocket's public gateway rejects address arrays larger than 10. Keep each
    // request bounded and sequential to stay within the Worker subrequest budget.
    for (const addressBatch of chunkAddresses(markets, 10)) {
      const logs = await rpc(env, "eth_getLogs", [{
        address: addressBatch,
        fromBlock: "0x" + fromBlock.toString(16),
        toBlock: "0x" + toBlock.toString(16),
        topics
      }]);
      if (!Array.isArray(logs)) throw new Error("eth_getLogs returned a non-array result");
      allLogs.push(...logs);
    }
    discovered = decodeBorrowerEvents(allLogs, fromBlock, toBlock, markets);
    logsReturned = allLogs.length;
    state.pending = mergePending(state.pending, discovered.filter(item => ["Borrow", "RepayBorrow"].includes(item.lastEventName)));
    state.tracked = mergeTracked(state.tracked, discovered);
    nextCursor = toBlock;
  }

  if (state.pending.length > 500) {
    throw new Error("Pending borrower queue exceeded its safe bound; cursor was not advanced.");
  }

  const checked = new Set();
  const nextPending = [];
  const candidates = new Map(state.candidates.map(item => [item.address.toLowerCase(), item]));
  let shortfallChecks = 0;
  let rpcErrors = 0;

  // New debt-event participants are checked first; no more than two per cycle.
  for (const item of state.pending) {
    if (checked.size >= 2) {
      nextPending.push(item);
      continue;
    }
    checked.add(item.address.toLowerCase());
    try {
      const health = await checkAccount(env, item.address, blockTag);
      shortfallChecks++;
      if (health.shortfall) {
        candidates.set(item.address.toLowerCase(), {
          ...item,
          ...health,
          checkedAtBlock: safeBlock,
          source: "Borrow/RepayBorrow event"
        });
      } else {
        candidates.delete(item.address.toLowerCase());
      }
    } catch {
      rpcErrors++;
      nextPending.push(item);
    }
  }

  // Prioritize known shortfall accounts, then rotate through the wider active-borrower
  // set. The combined cap is seven health checks per cycle to reserve room for six
  // market-log batches plus provider failover under the Free subrequest ceiling.
  let candidateRechecks = 0;
  for (const [address, item] of candidates) {
    if (candidateRechecks >= 2) break;
    if (checked.has(address)) continue;
    candidateRechecks++;
    checked.add(address);
    try {
      const health = await checkAccount(env, address, blockTag);
      shortfallChecks++;
      if (health.shortfall) {
        candidates.set(address, { ...item, ...health, checkedAtBlock: safeBlock });
      } else {
        candidates.delete(address);
      }
    } catch {
      rpcErrors++;
    }
  }

  let trackedRechecks = 0;
  if (state.tracked.length) {
    let cursor = state.recheckCursor % state.tracked.length;
    let visited = 0;
    // Spend any remaining slots from the fixed seven-account health-check budget.
    // Pending debt events and known candidates already consumed their priority slots.
    while (checked.size < 7 && visited < state.tracked.length) {
      const item = state.tracked[cursor];
      const address = item.address.toLowerCase();
      cursor = (cursor + 1) % state.tracked.length;
      visited++;
      if (checked.has(address)) continue;
      trackedRechecks++;
      checked.add(address);
      try {
        const health = await checkAccount(env, address, blockTag);
        shortfallChecks++;
        if (health.shortfall) {
          candidates.set(address, { ...item, ...health, checkedAtBlock: safeBlock, source: "rotating active-borrower health recheck" });
        } else {
          candidates.delete(address);
        }
      } catch {
        rpcErrors++;
      }
    }
    state.recheckCursor = cursor;
  }

  const rankedCandidates = [...candidates.values()]
    .sort((a, b) => {
      const left = BigInt(a.shortfallRaw || "0");
      const right = BigInt(b.shortfallRaw || "0");
      return left === right ? b.checkedAtBlock - a.checkedAtBlock : (left > right ? -1 : 1);
    })
    .slice(0, 100);

  state.cursorBlock = nextCursor;
  state.pending = nextPending.slice(0, 500);
  state.candidates = rankedCandidates;
  state.runs += 1;
  state.totalLogs += logsReturned;
  state.totalBorrowersSeen += discovered.length;
  state.totalShortfallChecks += shortfallChecks;
  state.lastRunAt = new Date().toISOString();
  state.lastError = rpcErrors ? "Some borrower health checks were deferred after RPC errors." : null;
  await env.WATCHER_STATE.put(STATE_KEY, JSON.stringify(state));

  // Delegate only bounded same-safe-block verification tasks to enrolled desktop/laptop nodes.
  // The canonical watcher remains authoritative and continues if the node queue is unavailable.
  let nodeTasksQueued = 0;
  let nodeTaskErrors = 0;
  for (const candidate of rankedCandidates.slice(0, 2)) {
    try {
      const taskId = "borrower-health-" + safeBlock + "-" + candidate.address.slice(2, 10);
      const result = await enqueueDeviceTask(env, {
        taskId,
        taskType: "borrower_health",
        payload: { chainId: 56, account: candidate.address, blockNumber: safeBlock, blockHash: safeBlockHash }
      });
      if (result.queued) nodeTasksQueued++;
    } catch (error) {
      nodeTaskErrors++;
      console.warn("VENUS_NODE_TASK_ENQUEUE_FAILED", String(error?.message || error).slice(0, 180));
    }
  }

  return {
    status: "ok",
    chainId: 56,
    latestBlock: latest,
    evaluatedAtBlock: safeBlock,
    scannedRange: fromBlock <= toBlock ? { fromBlock, toBlock } : null,
    coreMarkets: markets.length,
    logsReturned,
    newBorrowers: discovered.length,
    pendingBorrowers: state.pending.length,
    trackedBorrowers: state.tracked.length,
    shortfallCandidates: state.candidates.length,
    shortfallChecks,
    deferredRpcErrors: rpcErrors,
    nodeTasksQueued,
    nodeTaskErrors,
    cursorBlock: state.cursorBlock,
    d1Reads: 0,
    d1Writes: 0,
    transactionsSubmitted: 0,
    note: "Continuous read-only discovery and Comptroller shortfall screening only. No account is considered executable or profitable until positions, liquidation permission, DEX output, flash-loan liquidity, exact gas and fork simulation pass."
  };
}

const CONTROL_KEY = STATE_KEY + ":control";

function controlCors() {
  return {
    "Access-Control-Allow-Origin": "*",
    "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    "Access-Control-Allow-Headers": "Authorization, Content-Type",
    "Access-Control-Max-Age": "600"
  };
}

function jsonResponse(body, status = 200) {
  return Response.json(body, { status, headers: controlCors() });
}

function authorizedControlRequest(request, env) {
  const expected = String(env.WATCHER_CONTROL_TOKEN || "");
  const supplied = String(request.headers.get("Authorization") || "").replace(/^Bearer\s+/i, "");
  return expected.length >= 32 && supplied.length === expected.length && supplied === expected;
}

async function readControl(env) {
  const saved = await env.WATCHER_STATE.get(CONTROL_KEY, "json");
  return { monitoringEnabled: saved?.monitoringEnabled === true, updatedAt: saved?.updatedAt || null };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: controlCors() });
    if (url.pathname.startsWith("/nodes/")) {
      if (!env.MONITORING_COORDINATOR) return jsonResponse({ ok: false, error: "Monitoring coordinator binding unavailable" }, 503);
      const id = env.MONITORING_COORDINATOR.idFromName("bnb-readonly-monitoring-coordinator-v1");
      const stub = env.MONITORING_COORDINATOR.get(id);
      const coordinatorUrl = new URL(request.url);
      coordinatorUrl.pathname = url.pathname.slice("/nodes".length);
      return stub.fetch(new Request(coordinatorUrl, request));
    }
    if (url.pathname === "/control") {
      if (!env.WATCHER_STATE) return jsonResponse({ ok: false, error: "KV binding unavailable" }, 503);
      if (request.method === "GET") {
        const control = await readControl(env);
        return jsonResponse({ ok: true, ...control, systemEnabled: control.monitoringEnabled, opportunityScreeningEnabled: control.monitoringEnabled, executionPipelineEnabled: control.monitoringEnabled, liveExecutionEnabled: false, executionEnabled: false });
      }
      if (request.method !== "POST") return jsonResponse({ ok: false, error: "Method not allowed" }, 405);
      if (!authorizedControlRequest(request, env)) {
        const configured = String(env.WATCHER_CONTROL_TOKEN || "").length >= 32;
        return jsonResponse({ ok: false, error: configured ? "Unauthorized" : "Control token is not configured" }, configured ? 401 : 503);
      }
      let body;
      try { body = await request.json(); } catch { return jsonResponse({ ok: false, error: "Invalid JSON" }, 400); }
      const enabled = body?.systemEnabled ?? body?.monitoringEnabled;
      if (typeof enabled !== "boolean" ||
          (body?.systemEnabled !== undefined && typeof body.systemEnabled !== "boolean") ||
          (body?.monitoringEnabled !== undefined && typeof body.monitoringEnabled !== "boolean")) {
        return jsonResponse({ ok: false, error: "systemEnabled must be boolean" }, 400);
      }
      const control = { monitoringEnabled: enabled, updatedAt: new Date().toISOString() };
      await env.WATCHER_STATE.put(CONTROL_KEY, JSON.stringify(control));
      return jsonResponse({ ok: true, ...control, systemEnabled: enabled, opportunityScreeningEnabled: enabled, executionPipelineEnabled: enabled, liveExecutionEnabled: false, executionEnabled: false });
    }
    if (request.method !== "GET") return jsonResponse({ ok: false, error: "Method not allowed" }, 405);
    if (url.pathname === "/health") {
      return jsonResponse({ ok: true, service: "venus-readonly-continuous-watcher", chainId: 56, d1: "not-bound" });
    }
    if (url.pathname === "/status" || url.pathname === "/candidates") {
      if (!env.WATCHER_STATE) return Response.json({ ok: false, error: "KV binding unavailable" }, { status: 503 });
      const state = normalizeState(await env.WATCHER_STATE.get(STATE_KEY, "json"), 0);
      const control = await readControl(env);
      const candidates = state.candidates.map(item => ({
        address: item.address,
        shortfallRaw: item.shortfallRaw,
        liquidityRaw: item.liquidityRaw,
        lastEventBlock: item.lastEventBlock,
        checkedAtBlock: item.checkedAtBlock,
        lastEventName: item.lastEventName
      }));
      return jsonResponse({
        ok: true,
        service: "venus-readonly-continuous-watcher",
        mode: "read-only",
        monitoringEnabled: control.monitoringEnabled,
        systemEnabled: control.monitoringEnabled,
        opportunityScreeningEnabled: control.monitoringEnabled,
        executionPipelineEnabled: control.monitoringEnabled,
        liveExecutionEnabled: false,
        controlUpdatedAt: control.updatedAt,
        executionEnabled: false,
        cursorBlock: state.cursorBlock,
        lastRunAt: state.lastRunAt,
        runs: state.runs,
        totalLogs: state.totalLogs,
        totalBorrowersSeen: state.totalBorrowersSeen,
        totalShortfallChecks: state.totalShortfallChecks,
        pendingBorrowers: state.pending.length,
        trackedBorrowers: state.tracked.length,
        shortfallCandidates: candidates.length,
        candidates: url.pathname === "/candidates" ? candidates : candidates.slice(0, 10),
        lastError: state.lastError,
        d1Reads: 0,
        d1Writes: 0,
        transactionsSubmitted: 0
      });
    }
    return new Response("Not found", { status: 404 });
  },
  async scheduled(controller, env, ctx) {
    ctx.waitUntil(readControl(env).then(control => {
      if (!control.monitoringEnabled) {
        console.log("VENUS_WATCH_CYCLE_SKIPPED", "monitoring disabled by user");
        return null;
      }
      return runWatchCycle(env).then(result => {
      console.log("VENUS_WATCH_CYCLE", JSON.stringify(result));
      });
    }).catch(error => {
      console.error("VENUS_WATCH_CYCLE_FAILED", String(error?.message || error));
    }));
  }
};
