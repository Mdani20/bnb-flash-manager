import { venusLiquidatorSelector as selector } from "./venus-liquidator-verifier.js";

// Conservative, read-only BNB Core opportunity screening.
// This module deliberately does not mark a candidate transaction-verified or
// Telegram-alertable. A fork simulation and executor authorization are still
// required before a signal may use status="profitable", verified=true.
const WAD = 10n ** 18n;
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const BLOCK = /^0x[0-9a-fA-F]+$/;

function uint(value, label) {
  if (value === undefined || value === null || value === "") throw new Error(label + " is missing");
  let n;
  try { n = BigInt(value); } catch { throw new Error(label + " is invalid"); }
  if (n < 0n) throw new Error(label + " cannot be negative");
  return n;
}
function sameBlock(blockTag, ...snapshots) {
  if (!BLOCK.test(blockTag || "")) throw new Error("A fixed blockTag is required");
  for (const [label, snapshot] of snapshots) {
    if (!snapshot || snapshot.blockTag !== blockTag) {
      throw new Error(label + " is missing or not pinned to the evaluation block");
    }
  }
}
function requireTrue(value, label) {
  if (value !== true) throw new Error(label + " is not positively verified");
}
function encodeAddress(address) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address || "")) throw new Error("Invalid address");
  return address.slice(2).toLowerCase().padStart(64, "0");
}
function decodeWord(data, label) {
  if (typeof data !== "string" || !/^0x[0-9a-fA-F]{64,}$/.test(data) || (data.length - 2) % 64 !== 0) {
    throw new Error("Malformed ABI response for " + label);
  }
  return BigInt("0x" + data.slice(2, 66));
}
async function pinnedCall(rpc, to, data, blockTag, label) {
  const result = await rpc("eth_call", [{ to, data }, blockTag]);
  return decodeWord(result, label);
}

/**
 * Read the actual borrower's health and liquidation policy at one block.
 * The Liquidator verifier must have been run for this borrower and its proxy.
 * A non-zero VAI debt is deliberately rejected by the opportunity screener;
 * VAI liquidation is a separate execution path and is not modeled here.
 */
export async function readCoreBorrowerPolicy({
  rpc, comptroller, borrower, borrowedMarket, collateralMarket,
  liquidatorAccount, repayAmountRaw, liquidatorSnapshot, blockTag
}) {
  for (const address of [comptroller, borrower, borrowedMarket, collateralMarket, liquidatorAccount]) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(address || "")) throw new Error("Invalid borrower-policy address");
  }
  if (typeof rpc !== "function" || !BLOCK.test(blockTag || "")) throw new Error("RPC and fixed blockTag are required");
  if (liquidatorSnapshot?.status !== "verified_liquidator_configuration" ||
      liquidatorSnapshot.blockTag !== blockTag ||
      liquidatorSnapshot.chainId !== "56") throw new Error("Liquidator configuration is not pinned and verified");
  const proxy = liquidatorSnapshot.proxy;
  const vaiController = liquidatorSnapshot.configuration?.vaiController;
  if (!/^0x[0-9a-fA-F]{40}$/.test(proxy || "") ||
      !/^0x[0-9a-fA-F]{40}$/.test(vaiController || "")) {
    throw new Error("Verified Liquidator proxy or VAI Controller address is missing");
  }
  const restriction = liquidatorSnapshot.borrowerRestriction;
  if (!restriction || restriction.borrower?.toLowerCase() !== borrower.toLowerCase() ||
      restriction.liquidator?.toLowerCase() !== liquidatorAccount.toLowerCase()) {
    throw new Error("Liquidator restriction/allowlist check was not performed for this borrower and actual Liquidator caller");
  }
  const policyCode = await pinnedCall(rpc, comptroller,
      selector("liquidateBorrowAllowed(address,address,address,address,uint256)") +
      encodeAddress(borrowedMarket) + encodeAddress(collateralMarket) +
      encodeAddress(proxy) + encodeAddress(borrower) +
      uint(repayAmountRaw, "Repay amount").toString(16).padStart(64, "0"),
      blockTag, "liquidation policy");
  const healthData = await rpc("eth_call", [{
    to: comptroller,
    data: selector("getAccountLiquidity(address)") + encodeAddress(borrower)
  }, blockTag]);
  if (typeof healthData !== "string" || !/^0x[0-9a-fA-F]{192,}$/.test(healthData)) {
    throw new Error("Malformed account liquidity response");
  }
  const healthWords = [0,1,2].map(i => BigInt("0x" + healthData.slice(2+i*64,2+(i+1)*64)));
  const vaiDebtRaw = await pinnedCall(rpc, vaiController,
    selector("getVAIRepayAmount(address)") + encodeAddress(borrower), blockTag, "VAI repay amount");
  if (healthWords[0] !== 0n) throw new Error("Comptroller getAccountLiquidity returned error " + healthWords[0]);
  return {
    status: "verified",
    blockTag,
    borrower: borrower.toLowerCase(),
    liquidator: proxy.toLowerCase(),
    liquidatorAccount: liquidatorAccount.toLowerCase(),
    shortfallDetected: healthWords[2] > 0n,
    shortfallRaw: healthWords[2].toString(),
    liquidationRestricted: restriction.restricted === true,
    allowedLiquidator: restriction.allowlisted === true,
    allowedByThisCheck: restriction.allowedByThisCheck === true,
    vaiDebtRaw: vaiDebtRaw.toString(),
    vaiDebtClear: vaiDebtRaw === 0n,
    liquidateBorrowAllowed: policyCode === 0n,
    liquidateBorrowAllowedCode: policyCode.toString()
  };
}

function priceToUsdWad(amountRaw, priceMantissa) {
  return amountRaw * priceMantissa / WAD;
}

/**
 * Screen one borrower/borrow-market/collateral-market pair.
 *
 * Inputs are outputs of the existing pinned-block readers/verifiers:
 * - positions: readAccruedAccountPositions()
 * - pair: calculateCoreLiquidationPair()
 * - marketSnapshot: inspectVenusCoreMarkets()
 * - liquidatorSnapshot: verifyVenusLiquidator()
 * - prices: readCoreMarketPrices()
 *
 * swapQuote.amountOutMinRaw must be a same-block quote denominated in the
 * borrowed underlying asset. amountInRaw must equal the exact redeemable
 * underlying collateral amount after the liquidator's treasury share.
 * Fees and slippage must already be reflected in amountOutMinRaw.
 */
export function screenVerifiedCoreOpportunity({
  blockTag, borrower, borrowedMarket, collateralMarket, executor,
  flashLoanMarket = borrowedMarket, flashLoanSourceSnapshot,
  positions, pair, marketSnapshot, liquidatorSnapshot, prices,
  borrowerPolicy, executorAuthorization, swapQuote, gasQuote,
  minimumProfitUsdWad = "0"
}) {
  const rejections = [];
  const reject = message => rejections.push(message);
  try {
    if (!ADDRESS.test(borrower || "") || !ADDRESS.test(borrowedMarket || "") ||
        !ADDRESS.test(collateralMarket || "")) throw new Error("Borrower or market address is invalid");
    sameBlock(blockTag,
      ["accrued positions", positions], ["liquidation pair", pair],
      ["market snapshot", marketSnapshot], ["liquidator snapshot", liquidatorSnapshot],
      ["oracle prices", prices], ["borrower policy", borrowerPolicy],
      ["executor authorization", executorAuthorization],
      ["DEX quote", swapQuote], ["gas quote", gasQuote]);

    if (positions.account?.toLowerCase() !== borrower.toLowerCase()) reject("Positions do not belong to borrower");
    if (!ADDRESS.test(executor || "") || executorAuthorization.executor?.toLowerCase() !== executor.toLowerCase()) reject("Executor authorization does not match the configured executor");
    if (positions.comptroller?.toLowerCase() !== marketSnapshot.unitroller?.toLowerCase() || prices.comptroller?.toLowerCase() !== marketSnapshot.unitroller?.toLowerCase()) reject("Position/oracle snapshots do not match the verified Comptroller");
    if (liquidatorSnapshot.proxy?.toLowerCase() !== marketSnapshot.liquidatorContract?.toLowerCase()) reject("Liquidator configuration does not match the market snapshot");
    if (borrowerPolicy.borrower?.toLowerCase() !== borrower.toLowerCase() ||
        borrowerPolicy.liquidator?.toLowerCase() !== liquidatorSnapshot.proxy?.toLowerCase() ||
        borrowerPolicy.liquidatorAccount?.toLowerCase() !== executor.toLowerCase()) {
      reject("Borrower policy identity does not match the candidate, Liquidator proxy and actual executor caller");
    }
    if (positions.accountingMode !== "accrued via pinned-block eth_call; no state changes persisted") {
      reject("Accrued position accounting is not confirmed");
    }
    if (pair.borrower?.toLowerCase() !== borrower.toLowerCase() ||
        pair.borrowedMarket?.toLowerCase() !== borrowedMarket.toLowerCase() ||
        pair.collateralMarket?.toLowerCase() !== collateralMarket.toLowerCase()) {
      reject("Liquidation pair identity does not match the requested candidate");
    }
    if (pair.eligibleForFurtherChecks !== true) reject("Liquidation pair is not executable");
    if (marketSnapshot.status !== "verified_market_reads" || marketSnapshot.chainId !== "56") {
      reject("BNB Core market snapshot is not verified for chain 56");
    }
    if (liquidatorSnapshot.status !== "verified_liquidator_configuration") {
      reject("Liquidator configuration is not verified");
    }
    if (pair.treasuryPercentMantissa !== liquidatorSnapshot.configuration?.treasuryPercentMantissa) {
      reject("Liquidation pair treasury share does not match the live Liquidator configuration");
    }
    if (pair.effectiveLiquidationIncentiveMantissa !== marketSnapshot.effectiveLiquidationIncentives?.[collateralMarket.toLowerCase()]) {
      reject("Liquidation pair incentive does not match the borrower-specific market snapshot");
    }
    if (marketSnapshot.protocolPaused !== false) reject("Protocol pause state is not explicitly false");
    if (marketSnapshot.flashLoan?.paused !== false) reject("Flash-loan pause state is not explicitly false");

    const borrowKey = borrowedMarket.toLowerCase();
    const collateralKey = collateralMarket.toLowerCase();
    const borrowConfig = marketSnapshot.marketConfigs?.[borrowKey];
    const collateralConfig = marketSnapshot.marketConfigs?.[collateralKey];
    if (borrowConfig?.isListed !== true) reject("Borrow market is not verified as listed");
    if (collateralConfig?.isListed !== true) reject("Collateral market is not verified as listed");
    if (marketSnapshot.liquidationPause?.[borrowKey] !== false) reject("Borrow-market liquidation pause is unknown or enabled");
    if (marketSnapshot.seizePause?.[collateralKey] !== false) reject("Collateral-market seize pause is unknown or enabled");
    if (marketSnapshot.redeemPause?.[collateralKey] !== false) reject("Collateral-market redemption pause is unknown or enabled");

    const forced = marketSnapshot.forcedLiquidation?.[collateralKey];
    if (typeof forced?.marketWide !== "boolean" || typeof forced?.forUser !== "boolean") {
      reject("Forced-liquidation flags are incomplete");
    }
    const forcedLiquidationEnabled = forced?.marketWide === true || forced?.forUser === true;
    if (pair.forcedLiquidationEnabled !== forcedLiquidationEnabled) {
      reject("Liquidation pair forced-liquidation mode does not match the live market snapshot");
    }

    if (borrowerPolicy.status !== "verified" || borrowerPolicy.blockTag !== blockTag) {
      reject("Borrower liquidation policy is not verified at this block");
    }
    requireTrue(borrowerPolicy.shortfallDetected === true && uint(borrowerPolicy.shortfallRaw, "Borrower shortfall") > 0n, "Borrower shortfall check");
    requireTrue(borrowerPolicy.allowedByThisCheck === true, "Borrower restriction/allowlist check");
    requireTrue(borrowerPolicy.vaiDebtClear === true, "VAI debt/eligibility check");
    requireTrue(borrowerPolicy.liquidateBorrowAllowed === true, "Comptroller liquidation policy hook");

    if (executorAuthorization.status !== "verified" || executorAuthorization.blockTag !== blockTag) {
      reject("Custom flash-loan executor authorization is not verified");
    }
    requireTrue(executorAuthorization.authorized === true, "Custom executor authorization");
    requireTrue(executorAuthorization.flashLoanPaused === false, "Executor flash-loan pause check");
    requireTrue(executorAuthorization.executeFlashLoanRouteAvailable === true, "Executor flash-loan route check");

    if (!ADDRESS.test(flashLoanMarket || "")) reject("Flash-loan source market address is invalid");
    const flashKey = flashLoanMarket.toLowerCase();
    let flash;
    if (flashKey === borrowKey) {
      // Backward-compatible same-market path, using the borrower market snapshot.
      flash = marketSnapshot.flashLoanMarkets?.[borrowKey];
    } else {
      if (!flashLoanSourceSnapshot) {
        reject("Alternate flash-loan source discovery snapshot is required");
      } else {
        sameBlock(blockTag, ["flash-loan source discovery", flashLoanSourceSnapshot]);
        if (flashLoanSourceSnapshot.status !== "verified_core_market_discovery" ||
            flashLoanSourceSnapshot.chainId !== "56" ||
            flashLoanSourceSnapshot.unitroller?.toLowerCase() !== marketSnapshot.unitroller?.toLowerCase() ||
            flashLoanSourceSnapshot.discoveryComplete !== true ||
            flashLoanSourceSnapshot.flashLoanPaused !== false) {
          reject("Alternate flash-loan source discovery is not complete and verified for this Core block");
        }
        flash = flashLoanSourceSnapshot.sources?.find(source =>
          source.market?.toLowerCase() === flashKey);
        if (!flash || flash.status !== "verified_flash_source_state" ||
            flash.readComplete !== true || flash.isListed !== true ||
            flash.enabled !== true || !ADDRESS.test(flash.underlying || "")) {
          reject("Alternate flash-loan source is not fully verified, listed and enabled");
        }
      }
    }
    if (flash?.enabled !== true) reject(flashKey === borrowKey
      ? "Flash loan is not explicitly enabled for the debt market"
      : "Flash-loan source is not explicitly enabled");
    const feeMantissa = uint(flash?.feeMantissa, "Flash-loan fee mantissa");
    const flashCash = uint(flash?.cashRaw, "Flash-loan source cash");
    const repayRaw = uint(pair.executableRepayRaw, "Executable repay amount");
    if (flashCash < repayRaw) reject("Flash-loan source cash is below the repay amount");

    const borrowPosition = positions.positions?.find(p => p.market?.toLowerCase() === borrowKey);
    const collateralPosition = positions.positions?.find(p => p.market?.toLowerCase() === collateralKey);
    if (flashKey !== borrowKey &&
        flash.underlying?.toLowerCase() !== borrowPosition?.underlying?.toLowerCase()) {
      reject("Alternate flash-loan source underlying does not match the borrowed asset");
    }
    if (!borrowPosition || !collateralPosition) reject("Borrow or collateral position is missing from accrued positions");
    if (borrowPosition.borrowBalanceRaw !== pair.debtRaw) {
      // The pair is expected to be sized from this exact accrued debt.
      reject("Liquidation pair debt does not match the accrued borrower debt");
    }
    if (collateralPosition.vTokenBalanceRaw !== pair.collateralAvailableRaw) {
      reject("Liquidation pair collateral does not match the accrued vToken balance");
    }

    if (prices.chainId !== 56) reject("Oracle price snapshot is not verified for BNB Chain");
    const borrowedPrice = uint(prices.prices?.[borrowKey], "Borrow-asset oracle price");
    const collateralPrice = uint(prices.prices?.[collateralKey], "Collateral oracle price");
    if (collateralPrice === 0n) reject("Collateral oracle price is zero");
    const collateralExchangeRate = uint(collateralPosition.exchangeRateMantissa, "Collateral exchange rate");
    if (borrowedPrice === 0n || collateralExchangeRate === 0n) reject("Borrow price or collateral exchange rate is zero");

    const seizedVTokens = uint(pair.liquidatorSeizeTokensRaw, "Liquidator seized vToken amount");
    const collateralUnderlyingRaw = seizedVTokens * collateralExchangeRate / WAD;
    if (collateralUnderlyingRaw === 0n) reject("Liquidator receives no redeemable collateral");
    const collateralCash = uint(marketSnapshot.flashLoanMarkets?.[collateralKey]?.cashRaw, "Collateral-market redemption cash");
    if (collateralCash < collateralUnderlyingRaw) reject("Collateral market cash is insufficient to redeem the seized vTokens");
    if (collateralPosition.underlying === "native") reject("Native-asset swap routing is not supported by this evaluator");
    if (swapQuote.status !== "verified" || swapQuote.blockTag !== blockTag) reject("DEX quote is not verified at the pinned block");
    if (swapQuote.tokenIn?.toLowerCase() !== collateralPosition.underlying.toLowerCase()) reject("DEX quote input token does not match collateral underlying");
    if (swapQuote.tokenOut?.toLowerCase() !== borrowPosition.underlying.toLowerCase()) reject("DEX quote output token does not match borrowed underlying");
    if (uint(swapQuote.amountInRaw, "DEX quote input amount") !== collateralUnderlyingRaw) reject("DEX quote input amount does not match seized collateral");
    const amountOutMin = uint(swapQuote.amountOutMinRaw, "DEX minimum output amount");
    requireTrue(swapQuote.feesIncluded === true, "DEX fee inclusion");
    requireTrue(swapQuote.slippageIncluded === true, "DEX slippage protection");
    if (amountOutMin === 0n) reject("DEX minimum output is zero");

    if (gasQuote.status !== "verified" || gasQuote.blockTag !== blockTag) reject("Gas estimate is not verified at the pinned block");
    const gasLimit = uint(gasQuote.gasLimit, "Gas limit");
    const maxFeePerGas = uint(gasQuote.maxFeePerGasWei, "Maximum fee per gas");
    const nativePrice = uint(gasQuote.nativePriceUsdWad, "Native-asset USD price");
    if (gasLimit === 0n || maxFeePerGas === 0n || nativePrice === 0n) reject("Gas limit, gas price and native price must be positive");

    const minimumProfit = uint(minimumProfitUsdWad, "Minimum profit");
    if (rejections.length) return { status: "rejected", verified: false, blockTag, rejections };

    const flashFeeRaw = repayRaw * feeMantissa / WAD;
    const outputUsdWad = priceToUsdWad(amountOutMin, borrowedPrice);
    const repayUsdWad = priceToUsdWad(repayRaw, borrowedPrice);
    const flashFeeUsdWad = priceToUsdWad(flashFeeRaw, borrowedPrice);
    const gasCostWei = gasLimit * maxFeePerGas;
    const gasCostUsdWad = priceToUsdWad(gasCostWei, nativePrice);
    const netProfitUsdWad = outputUsdWad - repayUsdWad - flashFeeUsdWad - gasCostUsdWad;

    return {
      status: netProfitUsdWad > 0n && netProfitUsdWad >= minimumProfit ? "screened_profitable" : "screened_not_profitable",
      verified: false,
      chainId: 56,
      blockTag,
      borrower: borrower.toLowerCase(),
      borrowedMarket: borrowKey,
      collateralMarket: collateralKey,
      repayRaw: repayRaw.toString(),
      seizedVTokensRaw: seizedVTokens.toString(),
      collateralUnderlyingRaw: collateralUnderlyingRaw.toString(),
      swapMinimumOutputRaw: amountOutMin.toString(),
      flashFeeRaw: flashFeeRaw.toString(),
      outputUsdWad: outputUsdWad.toString(),
      repayUsdWad: repayUsdWad.toString(),
      flashFeeUsdWad: flashFeeUsdWad.toString(),
      gasCostUsdWad: gasCostUsdWad.toString(),
      netProfitUsdWad: netProfitUsdWad.toString(),
      minimumProfitUsdWad: minimumProfit.toString(),
      alertEligible: false,
      limitations: [
        "This is a conservative screening result, not a transaction-level profitability proof.",
        "A fork simulation of the exact Liquidator/flash-loan/swap path is still required.",
        "The custom executor must remain independently authorized at execution time.",
        "DEX minimum output must include all swap fees and the stated slippage protection."
      ]
    };
  } catch (error) {
    return { status: "rejected", verified: false, blockTag, rejections: [String(error.message || error)] };
  }
}
