const API = "https://api.venus.io";
const CORE_COMPTROLLER = "0xfd36e2c2a6789db23113685031d7f16329158384";
const EVENT_TOPICS = {
  Mint: "0xb4c03061fb5b7fed76389d5af8f2e0ddb09f8c70d1333abbb62582835e10accb",
  Redeem: "0xbd5034ffbd47e4e72a94baa2cdb74c6fad73cb3bcdc13036b72ec8306f5a7646",
  Borrow: "0x13ed6866d4e1ee6da46f845c46d7e54120883d75c5ea9a2dacc1c4ca8984ab80",
  RepayBorrow: "0x1a2a22cb034d26d1854bdc6666a5b91fe25efbbb5dcad3b0355478d6f5c362a1"
};

const cors = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET,POST,OPTIONS",
  "access-control-allow-headers": "content-type"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", ...cors }
  });
}

async function rpc(env, method, params) {
  if (!env.BSC_RPC_URL) throw new Error("BSC_RPC_URL secret is not configured");
  const response = await fetch(env.BSC_RPC_URL, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params })
  });
  if (!response.ok) throw new Error("RPC HTTP " + response.status);
  const payload = await response.json();
  if (payload.error) throw new Error(payload.error.message || "RPC error");
  return payload.result;
}

async function getCoreMarkets() {
  const all = [];
  const pageSize = 100;
  let page = 0;
  let total = Infinity;
  while (all.length < total && page < 20) {
    const response = await fetch(
      API + "/markets?chainId=56&limit=" + pageSize + "&page=" + page,
      { headers: { "accept-version": "stable" } }
    );
    if (!response.ok) throw new Error("Venus API HTTP " + response.status);
    const payload = await response.json();
    const rows = Array.isArray(payload) ? payload : payload.result;
    if (!Array.isArray(rows)) throw new Error("Unexpected Venus markets response");
    total = Number(payload.total ?? rows.length);
    all.push(...rows);
    if (rows.length < pageSize) break;
    page++;
  }
  return all.filter(m =>
    /^0x[a-fA-F0-9]{40}$/.test(m.address || "") &&
    String(m.chainId ?? "56") === "56" &&
    String(m.poolComptrollerAddress || "").toLowerCase() === CORE_COMPTROLLER &&
    m.isListed !== false
  ).map(m => ({
    address: m.address.toLowerCase(),
    symbol: m.symbol || m.underlyingSymbol || m.name || "unknown"
  }));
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
  // BNB Core VTokenInterfaces declares these event arguments without "indexed".
  // Therefore the account addresses are ABI words in log.data, not topics[1]/topics[2].
  if (typeof log.data !== "string" || !log.data.startsWith("0x")) return null;
  const words = log.data.slice(2).match(/.{64}/g) || [];
  const wordIndex = eventName === "RepayBorrow" ? 1 : 0;
  const word = words[wordIndex];
  if (!word || !/^[0-9a-fA-F]{64}$/.test(word)) return null;
  return "0x" + word.slice(-40).toLowerCase();
}

async function persistLogs(db, logs, marketMap) {
  let saved = 0;
  const statementPairs = [];
  for (const log of logs) {
    const market = String(log.address || "").toLowerCase();
    const symbol = marketMap.get(market);
    if (!symbol || !Array.isArray(log.topics)) continue;
    const eventName = Object.entries(EVENT_TOPICS).find(([, topic]) =>
      topic !== "0" && topic.toLowerCase() === String(log.topics[0]).toLowerCase()
    )?.[0];
    if (!eventName) continue;
    const account = accountFromLog(log, eventName);
    if (!account) continue;
    const blockNumber = Number(BigInt(log.blockNumber));
    const txHash = String(log.transactionHash).toLowerCase();
    const logIndex = Number(BigInt(log.logIndex));
    statementPairs.push([
      db.prepare(
        "INSERT OR IGNORE INTO indexed_events(tx_hash,log_index,block_number,market_address,market_symbol,event_name,account_address) VALUES(?,?,?,?,?,?,?)"
      ).bind(txHash, logIndex, blockNumber, market, symbol, eventName, account),
      db.prepare(
        "INSERT INTO indexed_accounts(address,first_seen_block,last_seen_block,event_count) " +
        "VALUES(?,?,?,(SELECT COUNT(*) FROM indexed_events WHERE account_address=?)) " +
        "ON CONFLICT(address) DO UPDATE SET first_seen_block=MIN(first_seen_block,excluded.first_seen_block), " +
        "last_seen_block=MAX(last_seen_block,excluded.last_seen_block), " +
        "event_count=(SELECT COUNT(*) FROM indexed_events WHERE account_address=?)"
      ).bind(account, blockNumber, blockNumber, account, account)
    ]);
  }
  // Keep each D1 batch small enough for predictable execution.
  // D1 reports INSERT OR IGNORE as meta.changes = 0 for duplicate event keys.
  for (let i = 0; i < statementPairs.length; i += 40) {
    const batchPairs = statementPairs.slice(i, i + 40);
    const results = await db.batch(batchPairs.flat());
    for (let j = 0; j < results.length; j += 2) {
      if (Number(results[j]?.meta?.changes || 0) > 0) saved++;
    }
  }
  return saved;
}

async function runOneChunk(env) {
  if (!env.DB) throw new Error("D1 binding DB is missing");
  const db = env.DB;
  const markets = await getCoreMarkets();
  if (!markets.length) throw new Error("No BNB Core Pool markets returned by Venus API");

  const latestHex = await rpc(env, "eth_blockNumber", []);
  const latest = Number(BigInt(latestHex));
  let cursorText = await getState(db, "cursor_block");
  if (cursorText === null) {
    if (env.START_BLOCK === undefined || !/^\d+$/.test(String(env.START_BLOCK))) {
      throw new Error("Set START_BLOCK to a verified historical starting block before enabling indexing");
    }
    const initial = Number(env.START_BLOCK);
    await setState(db, "cursor_block", initial - 1);
    cursorText = String(initial - 1);
  }

  const cursor = Number(cursorText);
  const chunk = Math.max(10, Math.min(500, Number(env.CHUNK_BLOCKS || 100)));
  const fromBlock = cursor + 1;
  if (fromBlock > latest) {
    return { status: "caught_up", latest, cursor, markets: markets.length, events: 0, accounts: 0 };
  }
  const toBlock = Math.min(latest, fromBlock + chunk - 1);
  const marketMap = new Map(markets.map(m => [m.address, m.symbol]));
  await db.batch(markets.map(m => db.prepare(
    "INSERT INTO indexed_markets(address,symbol,updated_at) VALUES(?,?,?) ON CONFLICT(address) DO UPDATE SET symbol=excluded.symbol,updated_at=excluded.updated_at"
  ).bind(m.address, m.symbol, new Date().toISOString())));

  const topics = Object.values(EVENT_TOPICS).filter(t => t !== "0");
  if (topics.length !== 4) {
    throw new Error("Event topic constants are not configured; refusing to advance the index cursor");
  }
  const logs = await rpc(env, "eth_getLogs", [{
    address: markets.map(m => m.address),
    fromBlock: "0x" + fromBlock.toString(16),
    toBlock: "0x" + toBlock.toString(16),
    topics: [topics]
  }]);

  const saved = await persistLogs(db, logs, marketMap);
  await setState(db, "cursor_block", toBlock);
  await setState(db, "last_run_at", new Date().toISOString());
  return {
    status: "indexed",
    fromBlock,
    toBlock,
    latest,
    markets: markets.length,
    logsReturned: logs.length,
    eventsSaved: saved
  };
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
        const markets = await env.DB.prepare("SELECT COUNT(*) AS n FROM indexed_markets").first();
        return json({ ok: true, cursorBlock: cursor === null ? null : Number(cursor), lastRunAt: lastRun, candidateAccounts: count?.n || 0, coreMarkets: markets?.n || 0 });
      }
      if (url.pathname === "/candidates") {
        const limit = Math.max(1, Math.min(500, Number(url.searchParams.get("limit") || 100)));
        const rows = await env.DB.prepare(
          "SELECT address,first_seen_block,last_seen_block,event_count FROM indexed_accounts ORDER BY last_seen_block DESC LIMIT ?"
        ).bind(limit).all();
        return json({ ok: true, candidates: rows.results || [] });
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
    await runOneChunk(env);
  }
};
