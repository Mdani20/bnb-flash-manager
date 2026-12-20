import { venusLiquidatorSelector as selector } from "./venus-liquidator-verifier.js";
import { screenBnbCoreCandidate } from "./core-candidate-orchestrator.js";
import { readAccruedAccountPositions } from "./liquidation-engine.js";
import { encodePancakeFlashLiquidateCalldata } from "./pancake-flashswap-adapter.js";

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const ZERO = "0x0000000000000000000000000000000000000000";
const WAD = 10n ** 18n;

function uint(value, label) {
  let n;
  try { n = BigInt(value); } catch { throw new Error(label + " must be an integer"); }
  if (n < 0n) throw new Error(label + " cannot be negative");
  return n;
}
function word(value) {
  return uint(value, "ABI word").toString(16).padStart(64, "0");
}
function addressWord(value, label) {
  if (!ADDRESS.test(value || "") || value.toLowerCase() === ZERO) throw new Error(label + " is invalid");
  return value.slice(2).toLowerCase().padStart(64, "0");
}
function normalizeAddressList(value, label) {
  if (!Array.isArray(value)) throw new Error(label + " must be an array");
  const out = [];
  for (const item of value) {
    if (!ADDRESS.test(item || "") || item.toLowerCase() === ZERO) throw new Error(label + " contains an invalid address");
    const address = item.toLowerCase();
    if (!out.includes(address)) out.push(address);
  }
  return out;
}
export function parseAddressListJson(value, label) {
  if (!value) return [];
  let parsed;
  try { parsed = JSON.parse(value); } catch { throw new Error(label + " is not valid JSON"); }
  return normalizeAddressList(parsed, label);
}

export function minimumProfitRawFromUsdWad(minimumProfitUsdWad, tokenPriceMantissa) {
  const minimum = uint(minimumProfitUsdWad, "minimumProfitUsdWad");
  const price = uint(tokenPriceMantissa, "tokenPriceMantissa");
  if (minimum === 0n || price === 0n) throw new Error("Minimum USD profit and token price must be positive");
  return ((minimum * WAD) + price - 1n) / price;
}

export function buildLiquidationPairs(positions) {
  if (!Array.isArray(positions)) throw new Error("positions must be an array");
  const debts = positions.filter(p =>
    p && ADDRESS.test(p.market || "") &&
    p.underlying !== "native" && ADDRESS.test(p.underlying || "") &&
    uint(p.borrowBalanceRaw ?? "0", "borrow balance") > 0n
  );
  const collateral = positions.filter(p =>
    p && ADDRESS.test(p.market || "") &&
    p.underlying !== "native" && ADDRESS.test(p.underlying || "") &&
    uint(p.underlyingBalanceRaw ?? "0", "underlying balance") > 0n
  );
  const pairs = [];
  for (const debt of debts) for (const supply of collateral) {
    if (debt.market.toLowerCase() === supply.market.toLowerCase()) continue;
    if (debt.underlying.toLowerCase() === supply.underlying.toLowerCase()) continue;
    pairs.push({
      borrowedMarket: debt.market.toLowerCase(),
      collateralMarket: supply.market.toLowerCase(),
      debtToken: debt.underlying.toLowerCase(),
      collateralToken: supply.underlying.toLowerCase(),
      debtRaw: String(debt.borrowBalanceRaw),
      collateralRaw: String(supply.underlyingBalanceRaw)
    });
  }
  return pairs;
}

export function buildSwapPaths(tokenIn, tokenOut, bridgeTokens = []) {
  if (!ADDRESS.test(tokenIn || "") || !ADDRESS.test(tokenOut || "") ||
      tokenIn.toLowerCase() === tokenOut.toLowerCase()) {
    throw new Error("Swap path endpoints are invalid or identical");
  }
  const input = tokenIn.toLowerCase(), output = tokenOut.toLowerCase();
  const bridges = normalizeAddressList(bridgeTokens, "bridgeTokens");
  const paths = [[input, output]];
  for (const bridge of bridges) {
    if (bridge === input || bridge === output) continue;
    paths.push([input, bridge, output]);
  }
  return paths;
}

// ABI encoder for the legacy Venus Core flash-loan executor.
// It matches the exact LiquidationParams tuple in VenusCoreFlashExecutor.sol.
export function encodeFlashLiquidateCalldata({
  borrower, debtMarket, collateralMarket, router, path,
  repayAmountRaw, amountOutMinRaw, minProfitRaw, deadline
}) {
  if (!Array.isArray(path) || path.length < 2 || path.length > 5) throw new Error("path must contain 2-5 tokens");
  const normalizedPath = normalizeAddressList(path, "path");
  if (normalizedPath.length !== path.length) throw new Error("path contains duplicate tokens");
  const flashLoanMarket = debtMarket;
  const tupleHead = [
    addressWord(borrower, "borrower"),
    addressWord(debtMarket, "debtMarket"),
    addressWord(flashLoanMarket, "flashLoanMarket"),
    addressWord(collateralMarket, "collateralMarket"),
    word(repayAmountRaw),
    addressWord(router, "router"),
    word(10n * 32n),
    word(amountOutMinRaw),
    word(minProfitRaw),
    word(deadline)
  ].join("");
  const arrayTail = word(normalizedPath.length) + normalizedPath.map((a, i) => addressWord(a, "path[" + i + "]")).join("");
  const functionSelector = selector("flashLiquidate((address,address,address,address,uint256,address,address[],uint256,uint256,uint256))");
  return functionSelector + word(32) + tupleHead + arrayTail;
}

async function blockTimestamp(rpc, blockTag) {
  const block = await rpc("eth_getBlockByNumber", [blockTag, false]);
  if (!block || typeof block.timestamp !== "string" || !/^0x[0-9a-f]+$/i.test(block.timestamp)) {
    throw new Error("Pinned block timestamp is unavailable");
  }
  return BigInt(block.timestamp);
}

/**
 * Enumerate every supported debt/collateral pair and direct/one-bridge route
 * for a bounded candidate batch. Each route is evaluated independently at one
 * fixed block. Results remain screening-only and are never submitted.
 */
export async function scanAutonomousOpportunityBatch({
  rpc, blockTag, candidates, executor, executorCaller,
  allowedRouters, bridgeTokens = [], nativeMarkets = {},
  fundingMode = "venus_flashloan", pancakeFactory, pancakePairToken,
  minimumProfitUsdWad = "0", maxGasLimit = "0", maxRepayUsdWad = "0", minExecutorProfitRaw = "1",
  slippageBps = 100, maxFeePerGasWei, gasBufferBps = 12_000,
  maxChecks = 20, readers, resumeCursor, screenCandidate = screenBnbCoreCandidate
}) {
  if (typeof rpc !== "function" || !/^0x[0-9a-f]+$/i.test(blockTag || "")) {
    throw new Error("RPC and a fixed blockTag are required");
  }
  if (!ADDRESS.test(executor || "") || !ADDRESS.test(executorCaller || "")) {
    return { status: "not_configured", reason: "EXECUTOR_ADDRESS and EXECUTOR_CALLER_ADDRESS are required", results: [], execution: "disabled" };
  }
  if (fundingMode !== "venus_flashloan" && fundingMode !== "pancake_v2_flashswap") throw new Error("Unsupported fundingMode");
  if (fundingMode === "pancake_v2_flashswap" && (!ADDRESS.test(pancakeFactory || "") || !ADDRESS.test(pancakePairToken || ""))) {
    return { status: "not_configured", reason: "PANCAKE_V2_FACTORY and PANCAKE_PAIR_TOKEN are required", results: [], execution: "disabled" };
  }
  const routers = normalizeAddressList(allowedRouters, "allowedRouters");
  const bridges = normalizeAddressList(bridgeTokens, "bridgeTokens");
  if (!routers.length) return { status: "not_configured", reason: "DEX router allowlist is empty", results: [] };
  if (!maxFeePerGasWei) return { status: "not_configured", reason: "MAX_FEE_PER_GAS_WEI is missing", results: [] };
  if (!Number.isSafeInteger(maxChecks) || maxChecks < 1 || maxChecks > 100) {
    throw new Error("maxChecks must be between 1 and 100");
  }
  const uniqueCandidates = [...new Set(candidates.map(x => String(x).toLowerCase()))];
  const results = [];
  let checks = 0;
  let skippedPairs = 0;
  let timestamp;
  let continuationCursor = null;
  const cursorFields = ["candidateIndex", "pairIndex", "pathIndex", "routerIndex"];
  if (resumeCursor !== undefined && resumeCursor !== null) {
    if (!resumeCursor || typeof resumeCursor !== "object" || Array.isArray(resumeCursor) ||
        cursorFields.some(key => !Number.isSafeInteger(resumeCursor[key]) || resumeCursor[key] < 0) ||
        resumeCursor.blockTag !== blockTag ||
        !Array.isArray(resumeCursor.candidates) ||
        resumeCursor.candidates.length !== uniqueCandidates.length ||
        resumeCursor.candidates.some((address, index) => address !== uniqueCandidates[index]) ||
        resumeCursor.candidateIndex >= uniqueCandidates.length) {
      throw new Error("Stored opportunity continuation cursor is malformed or does not match the pinned candidate snapshot");
    }
  }
  const startCandidateIndex = resumeCursor ? resumeCursor.candidateIndex : 0;
  for (let candidateIndex = startCandidateIndex; candidateIndex < uniqueCandidates.length && continuationCursor === null; candidateIndex++) {
    const borrower = uniqueCandidates[candidateIndex];
    if (!ADDRESS.test(borrower)) {
      results.push({ status: "rejected", borrower, rejections: ["Invalid candidate address"] });
      continue;
    }
    if (checks >= maxChecks) { continuationCursor = { candidateIndex, pairIndex: 0, pathIndex: 0, routerIndex: 0 }; break; }
    try {
      const readPositions = readers?.readAccruedAccountPositions || readAccruedAccountPositions;
      const snapshot = await readPositions({
        rpc, comptroller: "0xfd36e2c2a6789db23113685031d7f16329158384",
        account: borrower, blockTag, nativeMarkets
      });
      const pairs = buildLiquidationPairs(snapshot.positions);
      const resumingCandidate = Boolean(resumeCursor) && candidateIndex === startCandidateIndex;
      const startPairIndex = resumingCandidate ? resumeCursor.pairIndex : 0;
      if (resumingCandidate && startPairIndex >= pairs.length) {
        throw new Error("Stored opportunity continuation pairIndex is outside the pinned candidate's pair list");
      }
      for (let pairIndex = startPairIndex; pairIndex < pairs.length && continuationCursor === null; pairIndex++) {
        const pair = pairs[pairIndex];
        if (checks >= maxChecks) { continuationCursor = { candidateIndex, pairIndex, pathIndex: 0, routerIndex: 0 }; break; }
        const paths = buildSwapPaths(pair.collateralToken, pair.debtToken, bridges);
        const resumingPair = resumingCandidate && pairIndex === startPairIndex;
        const startPathIndex = resumingPair ? resumeCursor.pathIndex : 0;
        if (resumingPair && startPathIndex >= paths.length) {
          throw new Error("Stored opportunity continuation pathIndex is outside the pinned pair's path list");
        }
        for (let pathIndex = startPathIndex; pathIndex < paths.length && continuationCursor === null; pathIndex++) {
          const path = paths[pathIndex];
          if (checks >= maxChecks) { continuationCursor = { candidateIndex, pairIndex, pathIndex, routerIndex: 0 }; break; }
          const resumingPath = resumingPair && pathIndex === startPathIndex;
          const startRouterIndex = resumingPath ? resumeCursor.routerIndex : 0;
          if (resumingPath && startRouterIndex >= routers.length) {
            throw new Error("Stored opportunity continuation routerIndex is outside the router allowlist");
          }
          for (let routerIndex = startRouterIndex; routerIndex < routers.length && continuationCursor === null; routerIndex++) {
            const router = routers[routerIndex];
            if (checks >= maxChecks) { continuationCursor = { candidateIndex, pairIndex, pathIndex, routerIndex }; break; }
            checks++;
            try {
              if (timestamp === undefined) timestamp = await blockTimestamp(rpc, blockTag);
              const result = await screenCandidate({
                rpc, blockTag, borrower,
                borrowedMarket: pair.borrowedMarket,
                collateralMarket: pair.collateralMarket,
                executor, executorCaller, router, allowedRouters: routers, swapPath: path,
                fundingMode, pancakeFactory, pancakePairToken,
                nativeMarkets, positionsSnapshot: snapshot, minimumProfitUsdWad, maxGasLimit, maxRepayUsdWad, slippageBps,
                maxFeePerGasWei, gasBufferBps,
                transactionBuilder: async ({ pair: sizedPair, swapQuote, marketSnapshot }) => {
                  const price = marketSnapshot?.oraclePrices?.[pair.borrowedMarket]?.raw;
                  const onchainMinimumProfitRaw = minimumProfitRawFromUsdWad(minimumProfitUsdWad, price);
                  return {
                  from: executorCaller,
                  to: executor,
                  value: "0x0",
                  data: fundingMode === "pancake_v2_flashswap"
                    ? encodePancakeFlashLiquidateCalldata({
                        factory: pancakeFactory,
                        borrower,
                        debtMarket: pair.borrowedMarket,
                        collateralMarket: pair.collateralMarket,
                        pairToken: pancakePairToken,
                        router,
                        path,
                        repayAmountRaw: sizedPair.executableRepayRaw,
                        amountOutMinRaw: swapQuote.amountOutMinRaw,
                        minProfitRaw: onchainMinimumProfitRaw > BigInt(minExecutorProfitRaw) ? onchainMinimumProfitRaw.toString() : minExecutorProfitRaw,
                        deadline: (timestamp + 120n).toString()
                      })
                    : encodeFlashLiquidateCalldata({
                        borrower,
                        debtMarket: pair.borrowedMarket,
                        collateralMarket: pair.collateralMarket,
                        router,
                        path,
                        repayAmountRaw: sizedPair.executableRepayRaw,
                        amountOutMinRaw: swapQuote.amountOutMinRaw,
                        minProfitRaw: onchainMinimumProfitRaw > BigInt(minExecutorProfitRaw) ? onchainMinimumProfitRaw.toString() : minExecutorProfitRaw,
                        deadline: (timestamp + 120n).toString()
                      })
                  };
                },
                readers
              });
              results.push({
                ...result,
                fundingMode,
                pairToken: fundingMode === "pancake_v2_flashswap" ? pancakePairToken.toLowerCase() : null,
                router,
                swapPath: path,
                borrowedMarket: pair.borrowedMarket,
                collateralMarket: pair.collateralMarket
              });
            } catch (error) {
              // Cursor integrity errors must abort the batch; they are not
              // candidate-level rejections and must never be swallowed here.
              if (String(error?.message || error).startsWith("Stored opportunity continuation ")) throw error;
              results.push({
                status: "rejected", verified: false, alertEligible: false, blockTag,
                borrower, fundingMode, pairToken: fundingMode === "pancake_v2_flashswap" ? pancakePairToken.toLowerCase() : null, router, swapPath: path,
                borrowedMarket: pair.borrowedMarket,
                collateralMarket: pair.collateralMarket,
                rejections: [String(error?.message || error).slice(0, 400)]
              });
            }
          }
        }
      }
      if (!pairs.length) skippedPairs++;
    } catch (error) {
      // A malformed saved cursor is a state-integrity failure, not a candidate
      // rejection. Propagate it so the worker cannot mark this batch complete.
      if (String(error?.message || error).startsWith("Stored opportunity continuation ")) throw error;
      results.push({
        status: "rejected", verified: false, alertEligible: false, blockTag,
        borrower, fundingMode, pairToken: fundingMode === "pancake_v2_flashswap" ? pancakePairToken.toLowerCase() : null, rejections: [String(error?.message || error).slice(0, 400)]
      });
    }
  }
  return {
    status: "screened",
    chainId: 56,
    blockTag,
    candidatesRequested: candidates.length,
    candidatesUnique: uniqueCandidates.length,
    checks,
    continuationCursor: continuationCursor ? { ...continuationCursor, candidates: uniqueCandidates, blockTag } : null,
    completed: continuationCursor === null,
    skippedCandidatesWithoutDebtCollateralPair: skippedPairs,
    screenedProfitable: results.filter(r => r.status === "screened_profitable").length,
    screenedNotProfitable: results.filter(r => r.status === "screened_not_profitable").length,
    rejected: results.filter(r => r.status === "rejected").length,
    results,
    execution: "disabled",
    note: "A screened_profitable result is a fixed-block estimate only. It is not transaction-verified, alert-authorized or submitted; revalidate and fork-simulate the exact transaction before execution."
  };
}
