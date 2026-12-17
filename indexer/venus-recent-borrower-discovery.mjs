import {
  EVENT_TOPICS,
  validateVTokenEventLog,
  decodeVTokenEventAccount
} from "./vtoken-events.js";

const HEX = value => "0x" + value.toString(16);
const RANGE_LIMIT = /range too large|block range|too many results|response size|query returned more than|limit exceeded|HTTP 413|too many logs/i;
const ADDRESS = /^0x[0-9a-f]{40}$/i;

function validateInputs(markets, fromBlock, toBlock, chunkBlocks) {
  if (!Array.isArray(markets) || markets.length === 0 || markets.length > 200) {
    throw new Error("Provide 1-200 Venus markets");
  }
  if (!Number.isSafeInteger(fromBlock) || !Number.isSafeInteger(toBlock) ||
      fromBlock < 1 || toBlock < fromBlock) throw new Error("Invalid event discovery block range");
  if (!Number.isSafeInteger(chunkBlocks) || chunkBlocks < 1 || chunkBlocks > 10000) {
    throw new Error("chunkBlocks must be between 1 and 10000");
  }
  const seen = new Set();
  for (const market of markets) {
    const address = String(market?.market || market?.address || "").toLowerCase();
    if (!ADDRESS.test(address) || seen.has(address)) throw new Error("Invalid or duplicate Venus market");
    seen.add(address);
  }
}

async function getLogsAdaptive(rpc, market, fromBlock, toBlock, stats, depth = 0) {
  stats.rpcLogRequests++;
  try {
    const logs = await rpc("eth_getLogs", [{
      address: market,
      fromBlock: HEX(fromBlock),
      toBlock: HEX(toBlock),
      topics: [[EVENT_TOPICS.Borrow, EVENT_TOPICS.RepayBorrow]]
    }]);
    if (!Array.isArray(logs)) throw new Error("eth_getLogs returned a non-array result");
    return logs;
  } catch (error) {
    if (RANGE_LIMIT.test(String(error?.message || error)) && fromBlock < toBlock && depth < 24) {
      stats.rangeSplits++;
      const middle = Math.floor((fromBlock + toBlock) / 2);
      const left = await getLogsAdaptive(rpc, market, fromBlock, middle, stats, depth + 1);
      const right = await getLogsAdaptive(rpc, market, middle + 1, toBlock, stats, depth + 1);
      return left.concat(right);
    }
    throw error;
  }
}

/**
 * Discover recent Venus debt participants from Borrow and RepayBorrow logs.
 * This is intentionally a bounded supplemental source, not a claim of full
 * historical coverage. Current debt, collateral and liquidation eligibility
 * must still be re-read at a single pinned state block by the caller.
 */
export async function discoverRecentVenusBorrowers({
  rpc, markets, fromBlock, toBlock, chunkBlocks = 1000, concurrency = 3
}) {
  if (typeof rpc !== "function") throw new Error("RPC function is required");
  validateInputs(markets, fromBlock, toBlock, chunkBlocks);
  if (!Number.isSafeInteger(concurrency) || concurrency < 1 || concurrency > 5) {
    throw new Error("concurrency must be between 1 and 5");
  }

  const normalizedMarkets = markets.map(item => ({
    market: String(item.market || item.address).toLowerCase(),
    symbol: String(item.symbol || "unknown")
  }));
  const candidates = new Set();
  const activity = new Map();
  const reports = new Array(normalizedMarkets.length);
  let next = 0;

  const workers = Array.from({ length: Math.min(concurrency, normalizedMarkets.length) }, async () => {
    while (next < normalizedMarkets.length) {
      const index = next++;
      const market = normalizedMarkets[index];
      const marketCandidates = new Set();
      const seenLogs = new Set();
      const stats = { rpcLogRequests: 0, rangeSplits: 0, logs: 0 };
      for (let start = fromBlock; start <= toBlock; start += chunkBlocks) {
        const end = Math.min(toBlock, start + chunkBlocks - 1);
        const logs = await getLogsAdaptive(rpc, market.market, start, end, stats);
        for (const log of logs) {
          if (log?.removed === true) continue;
          const block = Number(BigInt(log.blockNumber));
          if (!Number.isSafeInteger(block) || block < start || block > end ||
              String(log.address || "").toLowerCase() !== market.market) {
            throw new Error("RPC returned a log outside the requested market/range; refusing candidate discovery");
          }
          const topic = String(log.topics?.[0] || "").toLowerCase();
          const eventName = topic === EVENT_TOPICS.Borrow ? "Borrow" :
            topic === EVENT_TOPICS.RepayBorrow ? "RepayBorrow" : null;
          if (!eventName || !validateVTokenEventLog(log, eventName)) {
            throw new Error("Malformed or unexpected Venus debt event; refusing candidate discovery");
          }
          const identity = String(log.transactionHash).toLowerCase() + ":" + String(BigInt(log.logIndex));
          if (seenLogs.has(identity)) continue;
          seenLogs.add(identity);
          stats.logs++;
          const account = decodeVTokenEventAccount(log, eventName);
          if (!account) throw new Error("Valid debt event did not decode a borrower");
          marketCandidates.add(account);
          candidates.add(account);
          const current = activity.get(account) || { borrower: account, latestBlock: 0, eventCount: 0, borrowEvents: 0, repayEvents: 0 };
          current.latestBlock = Math.max(current.latestBlock, block);
          current.eventCount++;
          if (eventName === "Borrow") current.borrowEvents++;
          else current.repayEvents++;
          activity.set(account, current);
        }
      }
      reports[index] = {
        market: market.market,
        symbol: market.symbol,
        fromBlock,
        toBlock,
        complete: true,
        ...stats,
        candidateCount: marketCandidates.size
      };
    }
  });

  await Promise.all(workers);
  return {
    status: "recent_venus_debt_event_discovery",
    chainId: "56",
    fromBlock,
    toBlock,
    lookbackBlocks: toBlock - fromBlock + 1,
    marketCount: normalizedMarkets.length,
    coverageComplete: reports.every(item => item?.complete === true),
    borrowerCount: candidates.size,
    borrowers: [...candidates].sort(),
    borrowersByRecency: [...activity.values()].sort((a, b) =>
      b.latestBlock - a.latestBlock || b.borrowEvents - a.borrowEvents || a.borrower.localeCompare(b.borrower)),
    markets: reports,
    limitations: [
      "This scan covers only the explicit recent block window, not each market's full history.",
      "Borrow and RepayBorrow participants are candidates only; they may have repaid fully or have no collateral.",
      "The caller must re-read current debt, collateral, shortfall, protocol policy and execution constraints at one pinned block.",
      "A successful log scan does not prove archive coverage before fromBlock."
    ]
  };
}
