import {
  readAccruedAccountPositions,
  calculateCoreLiquidationPair
} from "./liquidation-engine.js";
import {
  inspectVenusCoreMarkets,
  verifyCoreFlashLoanExecutor,
  verifyExecutorCaller,
  verifyExecutorCaller
} from "./venus-market-inspector.js";
import {
  verifyVenusLiquidator,
  VENUS_LIQUIDATOR_ADDRESSES
} from "./venus-liquidator-verifier.js";
import {
  readCoreBorrowerPolicy,
  screenVerifiedCoreOpportunity
} from "./opportunity-evaluator.js";
import { verifyPancakeFlashSwapExecutor } from "./pancake-flashswap-adapter.js";
import {
  quoteV2ExactInputAtBlock,
  estimateTransactionGasAtBlock,
  simulateTransactionAtBlock
} from "./pinned-dex-gas-adapters.js";

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const WAD = 10n ** 18n;
const DEFAULT_READERS = {
  readAccruedAccountPositions,
  calculateCoreLiquidationPair,
  inspectVenusCoreMarkets,
  verifyCoreFlashLoanExecutor,
  verifyPancakeFlashSwapExecutor,
  verifyVenusLiquidator,
  readCoreBorrowerPolicy,
  screenVerifiedCoreOpportunity,
  quoteV2ExactInputAtBlock,
  estimateTransactionGasAtBlock,
  simulateTransactionAtBlock
};
const reject = (reason, blockTag) => ({
  status: "rejected",
  verified: false,
  alertEligible: false,
  blockTag,
  rejections: [String(reason).slice(0, 400)]
});

/**
 * Compose the existing pinned-block readers into one read-only candidate screen.
 *
 * The caller must provide a reviewed DEX router allowlist and path, plus a
 * transactionBuilder that returns the exact custom-executor calldata. There is
 * intentionally no default executor ABI or transaction construction.
 *
 * The returned evaluator result remains unverified/non-alertable. This module
 * never signs, sends, stores, or schedules transactions.
 */
export async function screenBnbCoreCandidate({
  rpc,
  blockTag,
  borrower,
  borrowedMarket,
  collateralMarket,
  executor,
  executorCaller,
  router,
  allowedRouters,
  swapPath,
  nativeGasMarket = VENUS_LIQUIDATOR_ADDRESSES.vBnb,
  nativeMarkets = {},
  positionsSnapshot,
  minimumProfitUsdWad = "0",
  maxGasLimit = "0",
  maxRepayUsdWad = "0",
  fundingMode = "venus_flashloan",
  pancakeFactory,
  pancakePairToken,
  slippageBps = 100,
  maxFeePerGasWei,
  gasBufferBps = 12_000,
  transactionBuilder,
  readers = DEFAULT_READERS
}) {
  try {
    if (typeof rpc !== "function" || !/^0x[0-9a-fA-F]+$/.test(blockTag || "")) {
      throw new Error("RPC and an explicit fixed blockTag are required");
    }
    for (const [label, address] of Object.entries({
      borrower, borrowedMarket, collateralMarket, executor, router, nativeGasMarket
    })) {
      if (!ADDRESS.test(address || "")) throw new Error(label + " address is invalid");
    }
    if (borrowedMarket.toLowerCase() === collateralMarket.toLowerCase()) {
      throw new Error("Borrow and collateral markets must be different");
    }
    if (!Array.isArray(swapPath) || swapPath.length < 2 ||
        swapPath.some(token => !ADDRESS.test(token || ""))) {
      throw new Error("An explicit reviewed DEX token path is required");
    }
    if (typeof transactionBuilder !== "function") {
      throw new Error("Exact custom-executor transactionBuilder is required; no guessed calldata is permitted");
    }
    if (!ADDRESS.test(executorCaller || "")) {
      throw new Error("A concrete executorCaller address is required; sender authorization cannot be assumed");
    }
    const callerAuthorization = await readers.verifyExecutorCaller({
      rpc, executor, caller: executorCaller, blockTag
    });
    if (callerAuthorization.blockTag !== blockTag ||
        callerAuthorization.executor?.toLowerCase() !== executor.toLowerCase() ||
        callerAuthorization.caller?.toLowerCase() !== executorCaller.toLowerCase() ||
        callerAuthorization.authorized !== true) {
      throw new Error("Transaction sender is not verified as executor owner or enabled operator at the pinned block");
    }

    const comptroller = VENUS_LIQUIDATOR_ADDRESSES.comptroller;
    const positions = positionsSnapshot || await readers.readAccruedAccountPositions({
      rpc, comptroller, account: borrower, blockTag, nativeMarkets
    });
    if (positions.blockTag !== blockTag ||
        positions.account?.toLowerCase() !== borrower.toLowerCase() ||
        positions.comptroller?.toLowerCase() !== comptroller.toLowerCase()) {
      throw new Error("Accrued position reader returned mismatched identity or block");
    }
    const debtPosition = positions.positions?.find(p =>
      p.market?.toLowerCase() === borrowedMarket.toLowerCase());
    const collateralPosition = positions.positions?.find(p =>
      p.market?.toLowerCase() === collateralMarket.toLowerCase());
    if (!debtPosition || !collateralPosition) {
      throw new Error("Borrower lacks one of the requested entered markets");
    }
    if (debtPosition.underlying === "native" || collateralPosition.underlying === "native") {
      throw new Error("Native-asset debt/collateral swap paths are not supported by this screening adapter");
    }
    if (swapPath[0].toLowerCase() !== collateralPosition.underlying.toLowerCase() ||
        swapPath.at(-1).toLowerCase() !== debtPosition.underlying.toLowerCase()) {
      throw new Error("DEX path endpoints do not match collateral and debt underlyings");
    }

    const liquidatorSnapshot = await readers.verifyVenusLiquidator({
      rpc, blockTag, borrower,
      liquidatorAccount: executor
    });
    if (liquidatorSnapshot.blockTag !== blockTag ||
        liquidatorSnapshot.borrowerRestriction?.borrower?.toLowerCase() !== borrower.toLowerCase() ||
        liquidatorSnapshot.borrowerRestriction?.liquidator?.toLowerCase() !== executor.toLowerCase()) {
      throw new Error("Liquidator borrower restriction snapshot is not bound to this borrower/proxy");
    }

    const marketAddresses = [...new Set([
      borrowedMarket.toLowerCase(), collateralMarket.toLowerCase(), nativeGasMarket.toLowerCase()
    ])];
    const marketSnapshot = await readers.inspectVenusCoreMarkets({
      rpc, marketAddresses, blockTag, borrower, unitroller: comptroller
    });
    if (marketSnapshot.blockTag !== blockTag || marketSnapshot.unitroller?.toLowerCase() !== comptroller.toLowerCase()) {
      throw new Error("Market snapshot identity or block mismatch");
    }

    if (fundingMode !== "venus_flashloan" && fundingMode !== "pancake_v2_flashswap") {
      throw new Error("Unsupported fundingMode");
    }
    let executorAuthorization = null;
    if (fundingMode === "venus_flashloan") {
      executorAuthorization = await readers.verifyCoreFlashLoanExecutor({
        rpc, executor, blockTag, unitroller: comptroller
      });
      if (executorAuthorization.blockTag !== blockTag ||
          executorAuthorization.executor?.toLowerCase() !== executor.toLowerCase()) {
        throw new Error("Custom executor authorization is not bound to the configured executor/block");
      }
    }

    const borrowKey = borrowedMarket.toLowerCase();
    const collateralKey = collateralMarket.toLowerCase();
    const forced = marketSnapshot.forcedLiquidation?.[collateralKey];
    if (typeof forced?.marketWide !== "boolean" || typeof forced?.forUser !== "boolean") {
      throw new Error("Market-wide and borrower-specific forced-liquidation flags are not both verified");
    }
    const incentive = marketSnapshot.effectiveLiquidationIncentives?.[collateralKey];
    if (!incentive) throw new Error("Borrower-specific effective liquidation incentive is unavailable");
    const pair = await readers.calculateCoreLiquidationPair({
      rpc, comptroller, borrower, borrowedMarket, collateralMarket,
      debtRaw: debtPosition.borrowBalanceRaw,
      closeFactorMantissa: marketSnapshot.closeFactorMantissa,
      collateralVTokenBalanceRaw: collateralPosition.vTokenBalanceRaw,
      effectiveLiquidationIncentiveMantissa: incentive,
      treasuryPercentMantissa: liquidatorSnapshot.configuration?.treasuryPercentMantissa,
      forcedLiquidationEnabled: forced.marketWide || forced.forUser,
      blockTag
    });
    if (pair.blockTag !== blockTag || pair.borrower?.toLowerCase() !== borrower.toLowerCase()) {
      throw new Error("Liquidation-pair reader returned mismatched borrower/block");
    }

    const borrowerPolicy = await readers.readCoreBorrowerPolicy({
      rpc, comptroller, borrower, borrowedMarket, collateralMarket,
      liquidatorAccount: executor,
      repayAmountRaw: pair.executableRepayRaw,
      liquidatorSnapshot, blockTag
    });

    let fundingQuote = null;
    if (fundingMode === "pancake_v2_flashswap") {
      if (!ADDRESS.test(pancakeFactory || "") || !ADDRESS.test(pancakePairToken || "")) {
        throw new Error("Pancake V2 factory and pair token must be explicitly configured");
      }
      executorAuthorization = await readers.verifyPancakeFlashSwapExecutor({
        rpc, executor, executorCaller,
        factory: pancakeFactory, router, pairToken: pancakePairToken,
        debtToken: debtPosition.underlying, collateralToken: collateralPosition.underlying,
        path: swapPath, repayAmountRaw: pair.executableRepayRaw,
        blockTag, unitroller: comptroller
      });
      if (executorAuthorization.blockTag !== blockTag ||
          executorAuthorization.executor?.toLowerCase() !== executor.toLowerCase() ||
          executorAuthorization.authorized !== true) {
        throw new Error("Pancake executor owner/operator and on-chain configuration are not verified");
      }
      fundingQuote = executorAuthorization;
    }

    const seizedVTokens = BigInt(pair.liquidatorSeizeTokensRaw);
    const exchangeRate = BigInt(collateralPosition.exchangeRateMantissa);
    const collateralUnderlyingRaw = seizedVTokens * exchangeRate / WAD;
    if (collateralUnderlyingRaw <= 0n) throw new Error("Liquidator receives no positive collateral underlying amount");

    const swapQuote = await readers.quoteV2ExactInputAtBlock({
      rpc, router, allowedRouters, path: swapPath,
      amountInRaw: collateralUnderlyingRaw.toString(), blockTag, slippageBps
    });
    if (swapQuote.blockTag !== blockTag ||
        swapQuote.amountInRaw !== collateralUnderlyingRaw.toString()) {
      throw new Error("DEX adapter returned a quote for a different input amount or block");
    }

    const transaction = await transactionBuilder({
      blockTag, borrower, borrowedMarket, collateralMarket, executor, router, swapPath,
      pair, positions, marketSnapshot, liquidatorSnapshot,
      executorAuthorization, callerAuthorization, borrowerPolicy, swapQuote, fundingMode, fundingQuote
    });
    if (!transaction || transaction.to?.toLowerCase() !== executor.toLowerCase()) {
      throw new Error("Transaction builder must return calldata targeting the configured custom executor");
    }
    if (transaction.from?.toLowerCase() !== executorCaller.toLowerCase()) {
      throw new Error("Exact transaction sender does not match the pinned-block authorized executor caller");
    }
    const nativePrice = marketSnapshot.oraclePrices?.[nativeGasMarket.toLowerCase()];
    if (nativePrice?.status !== "ok" || !nativePrice.raw || BigInt(nativePrice.raw) <= 0n) {
      throw new Error("Pinned BNB native-asset oracle price is unavailable");
    }
    const exactSimulation = await readers.simulateTransactionAtBlock({
      rpc, transaction, blockTag, maxFeePerGasWei, maxGasLimit
    });
    if (exactSimulation.status !== "simulated_success" ||
        exactSimulation.blockTag !== blockTag ||
        exactSimulation.to?.toLowerCase() !== executor.toLowerCase()) {
      throw new Error("Exact executor transaction did not pass same-block EVM simulation");
    }
    const gasQuote = await readers.estimateTransactionGasAtBlock({
      rpc, transaction, blockTag, maxFeePerGasWei, gasBufferBps,
      nativePriceSnapshot: {
        status: "verified", chainId: 56, blockTag,
        asset: "native:BNB",
        priceUsdWad: nativePrice.raw
      }
    });
    if (gasQuote.blockTag !== blockTag) throw new Error("Gas estimate block mismatch");

    const prices = {
      status: "verified",
      chainId: 56,
      comptroller,
      blockTag,
      prices: {
        [borrowKey]: marketSnapshot.oraclePrices?.[borrowKey]?.raw,
        [collateralKey]: marketSnapshot.oraclePrices?.[collateralKey]?.raw
      }
    };
    if (!prices.prices[borrowKey] || !prices.prices[collateralKey]) {
      throw new Error("Pinned oracle prices are missing for the debt/collateral markets");
    }

    const result = readers.screenVerifiedCoreOpportunity({
      blockTag, borrower, borrowedMarket, collateralMarket, executor,
      positions, pair, marketSnapshot, liquidatorSnapshot, prices,
      borrowerPolicy, executorAuthorization, callerAuthorization, swapQuote, exactSimulation, gasQuote, fundingMode, fundingQuote,
      minimumProfitUsdWad, maxGasLimit, maxRepayUsdWad
    });
    return {
      ...result,
      verified: false,
      alertEligible: false,
      orchestration: "read-only fixed-block candidate pipeline",
      transactionBuiltForGasEstimationOnly: true,
      exactTransactionSimulation: exactSimulation,
      transactionSubmitted: false
    };
  } catch (error) {
    return reject(error?.message || error, blockTag);
  }
}
