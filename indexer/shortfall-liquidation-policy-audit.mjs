import { writeFileSync } from "node:fs";
import { rpc, selectSafeBlock } from "./worker.js";
import { readAccruedAccountPositions, calculateCoreLiquidationPair } from "./liquidation-engine.js";
import { multicall3 } from "./multicall3.js";
import { inspectVenusCoreMarkets } from "./venus-market-inspector.js";
import { verifyVenusLiquidator, VENUS_LIQUIDATOR_ADDRESSES, venusLiquidatorSelector as selector } from "./venus-liquidator-verifier.js";
import { decodeAbiString } from "./venus-market-discovery.js";
import { comptrollerErrorName, requiresVAIRepaymentFirst, conservativePolicyRepay } from "./liquidation-policy-gates.js";

const HEALTH_URL = process.env.PREVIEW_HEALTH_CANDIDATES_URL ||
  "https://bnb-flash-manager-readonly-preview.mohsendani20.workers.dev/health-candidates?limit=100";
const ZERO = "0x0000000000000000000000000000000000000000";
const MAX_CANDIDATES = Math.max(1, Math.min(25, Number(process.env.MAX_CANDIDATES || 15)));
const MAX_PAIRS = Math.max(1, Math.min(100, Number(process.env.MAX_PAIRS || 80)));
const env = {
  SOLIDRPC_BSC_RPC_URL: process.env.SOLIDRPC_BSC_RPC_URL || "",
  BSC_RPC_URL: process.env.BSC_RPC_URL || "",
  BSC_RPC_URLS: process.env.BSC_RPC_URLS || "",
  TRIPORT_BSC_RPC_URL: process.env.TRIPORT_BSC_RPC_URL || ""
};
let rpcQueue = Promise.resolve();
let nextRpcAt = 0;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function rpcCall(method, params) {
  const job = rpcQueue.then(async () => {
    const wait = Math.max(0, nextRpcAt - Date.now());
    if (wait) await sleep(wait);
    nextRpcAt = Date.now() + 200;
    let lastError;
    for (let attempt = 0; attempt < 4; attempt++) {
      try {
        return await rpc(env, method, params);
      } catch (error) {
        lastError = error;
        const message = String(error?.message || error);
        if (!/HTTP 429|rate.?limit|too many requests/i.test(message) || attempt === 3) throw error;
        await sleep(500 * (attempt + 1));
        nextRpcAt = Math.max(nextRpcAt, Date.now() + 200);
      }
    }
    throw lastError;
  });
  rpcQueue = job.catch(() => {});
  return job;
}
const addressWord = address => {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address || "")) throw new Error("Invalid address argument");
  return address.slice(2).toLowerCase().padStart(64, "0");
};
const uintWord = value => BigInt(value).toString(16).padStart(64, "0");
function decodeWords(data, minimum = 1) {
  if (typeof data !== "string" || !/^0x(?:[0-9a-fA-F]{64})+$/.test(data)) {
    throw new Error("Malformed or truncated ABI response");
  }
  const words = data.slice(2).match(/.{64}/g) || [];
  if (words.length < minimum) throw new Error("ABI response has too few words");
  return words.map(word => BigInt("0x" + word));
}
async function callUint(to, signature, args, blockTag) {
  const data = selector(signature) + args.map(x => typeof x === "string" ? addressWord(x) : uintWord(x)).join("");
  return decodeWords(await rpcCall("eth_call", [{ to, data }, blockTag]))[0];
}
function safeError(error) {
  return String(error?.message || error || "unknown error")
    .replace(/https?:\/\/[^\s]+/gi, "[rpc-endpoint-redacted]")
    .replace(/0x[0-9a-f]{40}/gi, "[address-redacted]")
    .replace(/[?&](?:key|token|apikey|api_key)=[^&\s]+/gi, "[credential-redacted]")
    .slice(0, 320);
}
async function symbolOf(address, blockTag, cache) {
  const key = address.toLowerCase();
  if (cache.has(key)) return cache.get(key);
  let value = key.slice(0, 8) + "…" + key.slice(-4);
  try {
    const raw = await rpcCall("eth_call", [{ to: key, data: selector("symbol()") }, blockTag]);
    value = decodeAbiString(raw);
  } catch {}
  cache.set(key, value);
  return value;
}
function shortCandidate(index) { return "candidate-" + String(index).padStart(2, "0"); }

async function main() {
  if (!env.SOLIDRPC_BSC_RPC_URL && !env.BSC_RPC_URL && !env.BSC_RPC_URLS) {
    throw new Error("A configured read-only BNB RPC secret is required");
  }
  const response = await fetch(HEALTH_URL, { signal: AbortSignal.timeout(20000) });
  if (!response.ok) throw new Error("Preview health-candidates endpoint returned HTTP " + response.status);
  const payload = await response.json();
  if (payload?.ok !== true || !Array.isArray(payload.debtCandidates)) {
    throw new Error("Preview health-candidates response is malformed");
  }
  const candidates = payload.debtCandidates.slice(0, MAX_CANDIDATES);
  if (!candidates.length) {
    const empty = { status: "no_shortfall_candidates", candidateCount: 0, note: "No candidate addresses were returned by the read-only Preview endpoint." };
    writeFileSync("shortfall-policy-audit.json", JSON.stringify(empty, null, 2));
    console.log(JSON.stringify(empty, null, 2));
    return;
  }

  const chainHex = await rpcCall("eth_chainId", []);
  if (BigInt(chainHex) !== 56n) throw new Error("Configured RPC is not BNB Chain 56");
  const latest = Number(BigInt(await rpcCall("eth_blockNumber", [])));
  // This audit evaluates current Shortfall candidates. Pin one block behind the
  // observed head instead of requesting older finalized state from public RPCs,
  // which may prune historical trie nodes. All subsequent reads use this exact block.
  const safeBlock = selectSafeBlock({ latest, finalized: null, finalityBlocks: 1 });
  const blockTag = "0x" + safeBlock.toString(16);
  const comptroller = VENUS_LIQUIDATOR_ADDRESSES.comptroller;
  const liquidatorBase = await verifyVenusLiquidator({ rpc: rpcCall, blockTag });
  if (liquidatorBase.status !== "verified_liquidator_configuration") {
    throw new Error("Venus Liquidator proxy configuration did not verify at the pinned block");
  }

  const nativeMarkets = { [VENUS_LIQUIDATOR_ADDRESSES.vBnb.toLowerCase()]: 18 };
  const symbolCache = new Map();
  const results = [];
  let pairCount = 0;
  let truncatedPairs = false;

  for (let index = 0; index < candidates.length; index++) {
    const borrower = String(candidates[index]?.address || "").toLowerCase();
    const item = { candidate: shortCandidate(index + 1), status: "error", pairs: [] };
    if (!/^0x[0-9a-f]{40}$/.test(borrower)) {
      item.reason = "Preview candidate address is malformed";
      results.push(item);
      continue;
    }
    try {
      const positions = await readAccruedAccountPositions({
        rpc: rpcCall,
        multicall: (calls, pinnedBlockTag) => multicall3(rpcCall, calls, pinnedBlockTag),
        comptroller, account: borrower, blockTag, nativeMarkets
      });
      const healthData = await rpcCall("eth_call", [{
        to: comptroller,
        data: selector("getAccountLiquidity(address)") + addressWord(borrower)
      }, blockTag]);
      const healthWords = decodeWords(healthData, 3);
      const errorCode = healthWords[0];
      const shortfallRaw = healthWords[2];
      if (errorCode !== 0n) throw new Error("Comptroller getAccountLiquidity returned error " + errorCode);
      item.shortfallRaw = shortfallRaw.toString();
      item.marketCount = positions.marketCount;
      if (shortfallRaw === 0n) {
        item.status = "no_longer_shortfall_at_audit_block";
        results.push(item);
        continue;
      }

      const debtPositions = positions.positions.filter(p => BigInt(p.borrowBalanceRaw) > 0n);
      const collateralPositions = positions.positions.filter(p =>
        BigInt(p.vTokenBalanceRaw) > 0n && BigInt(p.underlyingBalanceRaw) > 0n);
      item.debtMarketCount = debtPositions.length;
      item.collateralMarketCount = collateralPositions.length;
      if (!debtPositions.length || !collateralPositions.length) {
        item.status = "shortfall_without_usable_debt_collateral_pair";
        results.push(item);
        continue;
      }

      const vaiDebtRaw = await callUint(
        liquidatorBase.configuration.vaiController,
        "getVAIRepayAmount(address)", [borrower], blockTag
      );
      item.vaiDebtRaw = vaiDebtRaw.toString();
      item.forceVAILiquidate = liquidatorBase.configuration.forceVAILiquidate;
      item.minLiquidatableVAI = liquidatorBase.configuration.minLiquidatableVAI;
      const restrictedWord = await callUint(liquidatorBase.proxy, "liquidationRestricted(address)", [borrower], blockTag);
      if (restrictedWord !== 0n && restrictedWord !== 1n) throw new Error("Liquidator returned malformed restriction flag");
      item.liquidationRestricted = restrictedWord === 1n;
      item.callerGate = item.liquidationRestricted
        ? "actual executor caller must be configured and allowlisted; not assumed by this audit"
        : "unrestricted; caller allowlist not required";

      const marketAddresses = [...new Set([
        ...debtPositions.map(p => p.market.toLowerCase()),
        ...collateralPositions.map(p => p.market.toLowerCase()),
        VENUS_LIQUIDATOR_ADDRESSES.vBnb.toLowerCase()
      ])];
      const marketSnapshot = await inspectVenusCoreMarkets({
        rpc: rpcCall, marketAddresses, blockTag, borrower, unitroller: comptroller
      });
      if (marketSnapshot.status !== "verified_market_reads" || marketSnapshot.chainId !== "56") {
        throw new Error("Pinned Venus market configuration did not verify");
      }

      const pairs = [];
      for (const debt of debtPositions) {
        for (const collateral of collateralPositions) {
          if (debt.market.toLowerCase() === collateral.market.toLowerCase()) continue;
          if (pairCount >= MAX_PAIRS) {
            truncatedPairs = true;
            break;
          }
          pairCount++;
          const debtKey = debt.market.toLowerCase();
          const collateralKey = collateral.market.toLowerCase();
          const forced = marketSnapshot.forcedLiquidation?.[collateralKey];
          if (typeof forced?.marketWide !== "boolean" || typeof forced?.forUser !== "boolean") {
            pairs.push({ debtMarket: await symbolOf(debtKey, blockTag, symbolCache), collateralMarket: await symbolOf(collateralKey, blockTag, symbolCache), status: "unknown_forced_liquidation_flags" });
            continue;
          }
          const incentive = marketSnapshot.effectiveLiquidationIncentives?.[collateralKey];
          if (!incentive) {
            pairs.push({ debtMarket: await symbolOf(debtKey, blockTag, symbolCache), collateralMarket: await symbolOf(collateralKey, blockTag, symbolCache), status: "unknown_liquidation_incentive" });
            continue;
          }
          const pair = await calculateCoreLiquidationPair({
            rpc: rpcCall, comptroller, borrower,
            borrowedMarket: debtKey, collateralMarket: collateralKey,
            debtRaw: debt.borrowBalanceRaw,
            closeFactorMantissa: marketSnapshot.closeFactorMantissa,
            collateralVTokenBalanceRaw: collateral.vTokenBalanceRaw,
            effectiveLiquidationIncentiveMantissa: incentive,
            treasuryPercentMantissa: liquidatorBase.configuration.treasuryPercentMantissa,
            forcedLiquidationEnabled: forced.marketWide || forced.forUser,
            blockTag
          });
          const storedBorrowBalanceRaw = await callUint(
            debtKey, "borrowBalanceStored(address)", [borrower], blockTag
          );
          const policyCheckRepayRaw = conservativePolicyRepay({
            executableRepayRaw: pair.executableRepayRaw,
            storedBorrowBalanceRaw,
            closeFactorMantissa: marketSnapshot.closeFactorMantissa
          });
          const policyCode = policyCheckRepayRaw === 0n ? null : await callUint(
            comptroller,
            "liquidateBorrowAllowed(address,address,address,address,uint256)",
            [debtKey, collateralKey, liquidatorBase.proxy, borrower, policyCheckRepayRaw],
            blockTag
          );
          const borrowConfig = marketSnapshot.marketConfigs?.[debtKey];
          const collateralConfig = marketSnapshot.marketConfigs?.[collateralKey];
          const marketChecks = {
            protocolUnpaused: marketSnapshot.protocolPaused === false,
            borrowListed: borrowConfig?.isListed === true,
            collateralListed: collateralConfig?.isListed === true,
            borrowLiquidationUnpaused: marketSnapshot.liquidationPause?.[debtKey] === false,
            collateralSeizeUnpaused: marketSnapshot.seizePause?.[collateralKey] === false,
            collateralRedeemUnpaused: marketSnapshot.redeemPause?.[collateralKey] === false
          };
          const marketChecksPass = Object.values(marketChecks).every(Boolean);
          const callerPass = !item.liquidationRestricted;
          const policyPass = policyCode === 0n;
          const vaiFirstRequired = requiresVAIRepaymentFirst({
            forceVAILiquidate: liquidatorBase.configuration.forceVAILiquidate,
            vaiDebtRaw,
            minLiquidatableVAI: liquidatorBase.configuration.minLiquidatableVAI,
            borrowedMarket: debtKey,
            vaiController: liquidatorBase.configuration.vaiController
          });
          const vaiPass = !vaiFirstRequired;
          const repayPass = pair.eligibleForFurtherChecks === true && BigInt(pair.executableRepayRaw) > 0n;
          const positiveSeizePass = BigInt(pair.liquidatorSeizeTokensRaw || "0") > 0n;
          let status = "policy_precheck_passed_pending_fresh_state_and_dex_gas";
          if (!repayPass) status = "no_positive_repay_after_close_factor_and_collateral";
          else if (!positiveSeizePass) status = "no_positive_liquidator_collateral_after_protocol_seize";
          else if (!policyPass) status = "comptroller_liquidation_policy_denied";
          else if (!vaiPass) status = "vai_repayment_required_first";
          else if (!callerPass) status = "caller_allowlist_unresolved";
          else if (!marketChecksPass) status = "market_pause_or_listing_gate_failed";
          pairs.push({
            debtMarket: await symbolOf(debtKey, blockTag, symbolCache),
            collateralMarket: await symbolOf(collateralKey, blockTag, symbolCache),
            status,
            liquidateBorrowAllowedCode: policyCode === null ? null : policyCode.toString(),
            liquidateBorrowAllowedError: policyCode === null ? null : comptrollerErrorName(policyCode),
            storedBorrowBalanceRaw: storedBorrowBalanceRaw.toString(),
            policyCheckRepayRaw: policyCheckRepayRaw.toString(),
            vaiFirstRequired,
            vaiDebtClear: vaiPass,
            callerGatePass: callerPass,
            marketChecks,
            maxRepayRaw: pair.maxRepayRaw,
            executableRepayRaw: pair.executableRepayRaw,
            grossSeizeTokensRaw: pair.grossSeizeTokensRaw,
            protocolSeizeTokensRaw: pair.protocolSeizeTokensRaw,
            liquidatorSeizeTokensRaw: pair.liquidatorSeizeTokensRaw,
            collateralLimited: pair.collateralLimited,
            forcedLiquidationEnabled: pair.forcedLiquidationEnabled
          });
        }
        if (truncatedPairs) break;
      }
      item.pairs = pairs;
      const passing = pairs.filter(p => p.status === "policy_precheck_passed_pending_fresh_state_and_dex_gas").length;
      item.protocolEligiblePairCount = passing;
      item.status = passing > 0 ? "policy_precheck_passed_pending_fresh_state_and_dex_gas" : "no_policy_precheck_passed_pair";
      if (item.liquidationRestricted) item.status = passing > 0 ? "caller_allowlist_unresolved" : item.status;
      results.push(item);
      console.log(JSON.stringify({ candidate: item.candidate, status: item.status, pairCount: item.pairs.length, shortfallRaw: item.shortfallRaw || null }));
    } catch (error) {
      const message = String(error?.message || error || "");
      if (/action is paused/i.test(message)) {
        item.status = "protocol_action_paused";
        item.reason = safeError(error);
        item.protocolGate = "paused";
      } else {
        item.status = "audit_error";
        item.reason = safeError(error);
      }
      results.push(item);
      console.log(JSON.stringify({ candidate: item.candidate, status: item.status, reason: item.reason }));
    }
  }

  const pairResults = results.flatMap(x => x.pairs || []);
  const summary = {
    status: "completed_read_only_policy_audit",
    chainId: 56,
    latestBlock: latest,
    evaluatedAtBlock: safeBlock,
    candidateCount: results.length,
    candidatesStillInShortfall: results.filter(x => BigInt(x.shortfallRaw || "0") > 0n).length,
    pairsChecked: pairResults.length,
    policyPrecheckPassedPairs: pairResults.filter(x => x.status === "policy_precheck_passed_pending_fresh_state_and_dex_gas").length,
    policyDeniedPairs: pairResults.filter(x => x.status === "comptroller_liquidation_policy_denied").length,
    callerAllowlistUnresolvedPairs: pairResults.filter(x => x.status === "caller_allowlist_unresolved").length,
    vaiFirstRequiredPairs: pairResults.filter(x => x.status === "vai_repayment_required_first").length,
    marketGateFailures: pairResults.filter(x => x.status === "market_pause_or_listing_gate_failed").length,
    noRepayPairs: pairResults.filter(x => x.status === "no_positive_repay_after_close_factor_and_collateral").length,
    noPositiveLiquidatorCollateralPairs: pairResults.filter(x => x.status === "no_positive_liquidator_collateral_after_protocol_seize").length,
    protocolActionPausedCandidates: results.filter(x => x.status === "protocol_action_paused").length,
    auditErrors: results.filter(x => x.status === "audit_error").length,
    truncatedPairs,
    results,
    note: "Read-only same-block policy precheck only. Stored-balance close-factor cap is conservative; actual VToken accrual and transaction-level Liquidator execution still require a fork simulation. No D1 writes, signatures, approvals, transaction submission, DEX quote, flash-loan fee or gas profitability check."
  };
  writeFileSync("shortfall-policy-audit.json", JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
  if (summary.auditErrors > 0 || truncatedPairs) process.exitCode = 1;
}

main().catch(error => {
  console.error("Shortfall policy audit failed:", safeError(error));
  process.exitCode = 1;
});
