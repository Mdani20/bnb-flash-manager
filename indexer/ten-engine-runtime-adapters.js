import { readAccruedAccountPositions, summarizeAccruedPositions } from "./liquidation-engine.js";
import { scanAutonomousOpportunityBatch, parseAddressListJson } from "./autonomous-opportunity-scan.js";

const COMPTROLLER = "0xfd36e2c2a6789db23113685031d7f16329158384";
const GET_ACCOUNT_LIQUIDITY = "0x5ec88c79";
const WORD = 64;

function decodeLiquidity(data) {
  if (typeof data !== "string" || !/^0x[0-9a-fA-F]{192}$/.test(data)) {
    throw new Error("Malformed getAccountLiquidity response");
  }
  const words = data.slice(2).match(new RegExp(".{" + WORD + "}", "g"));
  return words.map(value => BigInt("0x" + value));
}

async function readSafeBlock(rpc, finalityBlocks = 15) {
  const chainId = await rpc("eth_chainId", []);
  if (typeof chainId !== "string" || BigInt(chainId) !== 56n) {
    throw new Error("Configured RPC is not BNB Chain 56");
  }
  const latestHex = await rpc("eth_blockNumber", []);
  const latest = Number(BigInt(latestHex));
  if (!Number.isSafeInteger(latest) || latest < 0) throw new Error("Invalid latest block");
  let safe = null;
  try {
    const finalized = await rpc("eth_getBlockByNumber", ["finalized", false]);
    if (finalized?.number) safe = Number(BigInt(finalized.number));
  } catch { /* use bounded confirmation depth below */ }
  if (!Number.isSafeInteger(safe) || safe < 0 || safe > latest) {
    const depth = Number.isInteger(finalityBlocks) ? Math.max(1, Math.min(200, finalityBlocks)) : 15;
    safe = Math.max(0, latest - depth);
  }
  return { chainId: 56, latestBlock: latest, evaluatedAtBlock: safe, blockTag: "0x" + safe.toString(16) };
}

function requiredOpportunityConfig(env) {
  const missing = [];
  if (!/^0x[0-9a-fA-F]{40}$/.test(env.EXECUTOR_ADDRESS || "")) missing.push("EXECUTOR_ADDRESS");
  if (!/^0x[0-9a-fA-F]{40}$/.test(env.EXECUTOR_CALLER_ADDRESS || "")) missing.push("EXECUTOR_CALLER_ADDRESS");
  if (!env.DEX_ROUTER_ALLOWLIST_JSON) missing.push("DEX_ROUTER_ALLOWLIST_JSON");
  if (!env.MAX_FEE_PER_GAS_WEI || BigIntSafe(env.MAX_FEE_PER_GAS_WEI) <= 0n) missing.push("MAX_FEE_PER_GAS_WEI");
  if (!env.MINIMUM_PROFIT_USD_WAD || BigIntSafe(env.MINIMUM_PROFIT_USD_WAD) <= 0n) missing.push("MINIMUM_PROFIT_USD_WAD");
  if (!env.MAX_GAS_LIMIT || BigIntSafe(env.MAX_GAS_LIMIT) <= 0n) missing.push("MAX_GAS_LIMIT");
  if (!env.MAX_REPAY_USD_WAD || BigIntSafe(env.MAX_REPAY_USD_WAD) <= 0n) missing.push("MAX_REPAY_USD_WAD");
  return missing;
}
function BigIntSafe(value) {
  try { return BigInt(value); } catch { return 0n; }
}
function nativeMarketsFromEnv(env) {
  const markets = { "0xa07c5b74c9b40447a954e1466938b865b6bbea36": 18 };
  if (!env.NATIVE_MARKETS_JSON) return markets;
  const parsed = JSON.parse(env.NATIVE_MARKETS_JSON);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("NATIVE_MARKETS_JSON must be an address-to-decimals object");
  }
  for (const [address, decimals] of Object.entries(parsed)) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(address) ||
        !Number.isInteger(Number(decimals)) || Number(decimals) < 0 || Number(decimals) > 36) {
      throw new Error("NATIVE_MARKETS_JSON contains an invalid market or decimals value");
    }
    markets[address.toLowerCase()] = Number(decimals);
  }
  return markets;
}

/**
 * Builds read-only adapters over the existing indexer, accrued-position reader and
 * autonomous candidate scanner. It performs no D1 writes and never submits transactions.
 * Fork proof, evidence ranking and alert delivery intentionally remain unconfigured.
 */
export function createTenEngineRuntimeAdapters({ env, rpc, maxCandidates = 25 } = {}) {
  if (!env?.DB || typeof rpc !== "function") throw new Error("D1 binding and RPC adapter are required");
  if (!Number.isInteger(maxCandidates) || maxCandidates < 1 || maxCandidates > 100) {
    throw new Error("maxCandidates must be between 1 and 100");
  }
  let snapshot = null;
  let health = null;
  let screening = null;

  return {
    historical_discovery: async () => {
      // Read only the two checkpoint rows. Avoid COUNT(*) over large history tables:
      // this endpoint may be polled, so aggregate scans would consume the D1 row-read budget.
      const state = await env.DB.prepare(
        "SELECT key, value FROM indexer_state WHERE key IN (?, ?)"
      ).bind("cursor_block", "start_block").all();
      const values = new Map((state.results || []).map(row => [row.key, row.value]));
      const cursor = values.get("cursor_block");
      const start = values.get("start_block");
      if (cursor === undefined || start === undefined) {
        return { status: "not_configured", reason: "Historical index start/cursor is not initialized", execution: "disabled" };
      }
      return {
        status: "success",
        verified: true,
        source: "read-only D1 checkpoint metadata",
        startBlock: Number(start),
        indexedThroughBlock: Number(cursor),
        coverageComplete: false,
        execution: "disabled"
      };
    },

    live_rpc_monitor: async () => {
      snapshot = await readSafeBlock(rpc, Number(env.FINALITY_BLOCKS || 15));
      return { status: "success", verified: true, ...snapshot, source: "BNB RPC chain/block/finality probe" };
    },

    account_health: async () => {
      if (!snapshot) return { status: "not_configured", reason: "Pinned RPC snapshot is unavailable" };
      // Revalidate previously observed shortfall accounts first. Their stored
      // health is only a discovery hint: every candidate is re-read below at
      // the current pinned safe block before it can enter the opportunity path.
      const priorShortfalls = await env.DB.prepare(
        "SELECT h.address FROM indexed_account_health h " +
        "JOIN indexed_account_positions p ON p.address=h.address AND p.block_number=h.block_number " +
        "WHERE h.health_status='shortfall' AND p.debt_market_count>0 AND p.collateral_market_count>0 " +
        "ORDER BY h.block_number DESC LIMIT ?"
      ).bind(maxCandidates).all();
      const priority = (priorShortfalls.results || []).map(row => String(row.address || "").toLowerCase());
      const remaining = Math.max(0, maxCandidates - priority.length);
      const recent = remaining > 0 ? await env.DB.prepare(
        "SELECT address FROM indexed_accounts WHERE address NOT IN (" +
        (priority.length ? priority.map(() => "?").join(",") : "SELECT NULL WHERE 0") +
        ") ORDER BY last_seen_block DESC LIMIT ?"
      ).bind(...priority, remaining).all() : { results: [] };
      const candidates = [...new Set([
        ...priority,
        ...(recent.results || []).map(row => String(row.address || "").toLowerCase())
      ])].slice(0, maxCandidates).map(address => ({ address }));
      const scanned = [];
      const errors = [];
      for (const row of candidates) {
        const account = String(row.address || "").toLowerCase();
        if (!/^0x[a-f0-9]{40}$/.test(account)) { errors.push({ account, reason: "invalid_address" }); continue; }
        try {
          const raw = await rpc("eth_call", [
            { to: COMPTROLLER, data: GET_ACCOUNT_LIQUIDITY + account.slice(2).padStart(64, "0") },
            snapshot.blockTag
          ]);
          const [errorCode, liquidity, shortfall] = decodeLiquidity(raw);
          if (errorCode !== 0n) throw new Error("getAccountLiquidity error code " + errorCode);
          if (shortfall === 0n) continue;
          const positions = await readAccruedAccountPositions({
            rpc, comptroller: COMPTROLLER, account, blockTag: snapshot.blockTag,
            nativeMarkets: nativeMarketsFromEnv(env)
          });
          const summary = summarizeAccruedPositions(positions.positions);
          if (!summary.hasDebtAndCollateral) continue;
          scanned.push({
            account, blockTag: snapshot.blockTag,
            liquidityRaw: liquidity.toString(), shortfallRaw: shortfall.toString(),
            positionsSnapshot: positions
          });
        } catch (error) {
          errors.push({ account, reason: String(error?.message || error).slice(0, 180) });
        }
      }
      health = { candidates: scanned, errors };
      return {
        status: errors.length ? "not_verified" : "success",
        verified: errors.length === 0,
        chainId: 56,
        blockTag: snapshot.blockTag,
        requested: candidates.length,
        shortfallAccountsWithAccruedDebtAndCollateral: scanned.length,
        rpcErrors: errors.length,
        candidates: scanned.map(({ account, liquidityRaw, shortfallRaw }) => ({ account, liquidityRaw, shortfallRaw })),
        note: "Fresh same-block shortfall plus accrued debt/collateral screening; not final liquidation authorization."
      };
    },

    liquidation_policy: async () => {
      if (!health) return { status: "not_configured", reason: "Fresh health candidates are unavailable" };
      const missing = requiredOpportunityConfig(env);
      if (missing.length) return { status: "not_configured", missing };
      if (!health.candidates.length) return { status: "not_configured", reason: "No fresh shortfall candidates with accrued debt and collateral" };
      const routers = parseAddressListJson(env.DEX_ROUTER_ALLOWLIST_JSON, "DEX_ROUTER_ALLOWLIST_JSON");
      if (!routers.length) return { status: "not_configured", reason: "No reviewed DEX router is configured" };
      screening = await scanAutonomousOpportunityBatch({
        rpc, blockTag: snapshot.blockTag,
        candidates: health.candidates.map(item => item.account),
        executor: env.EXECUTOR_ADDRESS,
        executorCaller: env.EXECUTOR_CALLER_ADDRESS,
        allowedRouters: routers,
        bridgeTokens: parseAddressListJson(env.DEX_BRIDGE_TOKENS_JSON || "[]", "DEX_BRIDGE_TOKENS_JSON"),
        fundingMode: String(env.OPPORTUNITY_FUNDING_MODE || "venus_flashloan"),
        pancakeFactory: env.PANCAKE_V2_FACTORY,
        pancakePairToken: env.PANCAKE_PAIR_TOKEN,
        nativeMarkets: nativeMarketsFromEnv(env),
        minimumProfitUsdWad: env.MINIMUM_PROFIT_USD_WAD,
        maxGasLimit: env.MAX_GAS_LIMIT,
        maxRepayUsdWad: env.MAX_REPAY_USD_WAD,
        minExecutorProfitRaw: env.MIN_EXECUTOR_PROFIT_RAW || "1",
        slippageBps: Number(env.SLIPPAGE_BPS || 100),
        maxFeePerGasWei: env.MAX_FEE_PER_GAS_WEI,
        gasBufferBps: Number(env.GAS_BUFFER_BPS || 12000),
        maxChecks: Math.max(1, Math.min(100, Number(env.MAX_OPPORTUNITY_CHECKS || 10)))
      });
      if (screening.status === "not_configured") {
        return {
          status: "not_configured",
          missing: screening.missing || [],
          reason: screening.reason || "Autonomous opportunity scanner is not configured",
          execution: "disabled"
        };
      }
      const evaluated = (screening.results || []).filter(item =>
        item.status === "screened_profitable" || item.status === "screened_not_profitable"
      );
      return {
        status: evaluated.length ? "success" : "not_verified",
        verified: evaluated.length > 0,
        checked: screening.checks || 0,
        policyAndEconomicEvaluations: evaluated.length,
        rejected: screening.rejected || 0,
        blockTag: snapshot.blockTag,
        note: "The underlying candidate evaluator performs pinned-block borrower policy, market, DEX and gas checks; its profit output remains screening-only."
      };
    },

    oracle_dex_pricing: async () => {
      const evaluated = (screening?.results || []).filter(item =>
        item.status === "screened_profitable" || item.status === "screened_not_profitable"
      );
      const priced = evaluated.filter(item =>
        item.netProfitUsdWad !== undefined && item.gasCostUsdWad !== undefined &&
        item.swapMinimumOutputRaw !== undefined
      );
      return {
        status: priced.length ? "success" : "not_verified",
        verified: priced.length > 0,
        pricedCandidates: priced.length,
        blockTag: snapshot?.blockTag || null
      };
    },

    dex_routing: async () => {
      const routed = (screening?.results || []).filter(item =>
        (item.status === "screened_profitable" || item.status === "screened_not_profitable") &&
        /^0x[0-9a-f]{40}$/i.test(item.router || "") &&
        Array.isArray(item.swapPath) && item.swapPath.length >= 2
      );
      return {
        status: routed.length ? "success" : "not_verified",
        verified: routed.length > 0,
        routedCandidates: routed.length,
        blockTag: snapshot?.blockTag || null
      };
    },

    net_profit_gate: async () => {
      const positive = (screening?.results || []).filter(item =>
        item.status === "screened_profitable" && BigIntSafe(item.netProfitUsdWad) > 0n
      ).sort((a, b) => {
          const left = BigIntSafe(a.netProfitUsdWad);
          const right = BigIntSafe(b.netProfitUsdWad);
          return left === right ? 0 : left > right ? -1 : 1;
        });
      const best = positive[0];
      return {
        status: "success",
        verified: false,
        netProfitUsdWad: best?.netProfitUsdWad || "0",
        classification: "screening_only",
        note: "Positive fixed-block estimate is not verified net profit; exact fork proof is mandatory."
      };
    }
  };
}

export async function runTenEngineRuntime({ env, rpc, maxCandidates = 25 } = {}) {
  const { runTenEnginePipeline } = await import("./ten-engine-pipeline.js");
  const adapters = createTenEngineRuntimeAdapters({ env, rpc, maxCandidates });
  return runTenEnginePipeline({
    adapters,
    context: { chainId: 56, execution: "disabled", persistence: "read_only" }
  });
}
