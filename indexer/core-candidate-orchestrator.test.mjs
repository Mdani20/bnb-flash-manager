import test from "node:test";
import assert from "node:assert/strict";
import { screenBnbCoreCandidate } from "./core-candidate-orchestrator.js";

const blockTag = "0x1234";
const borrower = "0x1111111111111111111111111111111111111111";
const debtMarket = "0x2222222222222222222222222222222222222222";
const collateralMarket = "0x3333333333333333333333333333333333333333";
const nativeGasMarket = "0x4444444444444444444444444444444444444444";
const executor = "0x5555555555555555555555555555555555555555";
const executorCaller = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const router = "0x6666666666666666666666666666666666666666";
const debtToken = "0x7777777777777777777777777777777777777777";
const collateralToken = "0x8888888888888888888888888888888888888888";
const liquidator = "0x0870793286aaDA55D39CE7f82fb2766e8004cF43";
const comptroller = "0xfd36e2c2a6789db23113685031d7f16329158384";

function makeReaders(overrides = {}) {
  const calls = [];
  const readers = {
    readAccruedAccountPositions: async args => {
      calls.push(["positions", args.blockTag]);
      return {
        account: borrower, comptroller, blockTag, accountingMode: "accrued via pinned-block eth_call; no state changes persisted",
        positions: [
          {market: debtMarket, underlying: debtToken, underlyingDecimals: 18, vTokenDecimals: 8, borrowBalanceRaw: "100", vTokenBalanceRaw: "0", exchangeRateMantissa: "2000000000000000000"},
          {market: collateralMarket, underlying: collateralToken, underlyingDecimals: 18, vTokenDecimals: 8, borrowBalanceRaw: "0", vTokenBalanceRaw: "10", exchangeRateMantissa: "2000000000000000000"}
        ]
      };
    },
    verifyVenusLiquidator: async args => {
      calls.push(["liquidator", args.blockTag]);
      return {
        status: "verified_liquidator_configuration", blockTag, proxy: liquidator,
        configuration: {treasuryPercentMantissa: "100000000000000000"},
        borrowerRestriction: {borrower, liquidator: executor, restricted: false, allowlisted: false, allowedByThisCheck: true}
      };
    },
    inspectVenusCoreMarkets: async args => {
      calls.push(["markets", args.blockTag]);
      return {
        status: "verified_market_reads", chainId: "56", blockTag, unitroller: comptroller,
        closeFactorMantissa: "500000000000000000",
        effectiveLiquidationIncentives: {[collateralMarket]: "1100000000000000000"},
        forcedLiquidation: {[collateralMarket]: {marketWide: false, forUser: false}},
        oraclePrices: {
          [debtMarket]: {status: "ok", raw: "1000000000000000000"},
          [collateralMarket]: {status: "ok", raw: "1000000000000000000"},
          [nativeGasMarket]: {status: "ok", raw: "600000000000000000000"}
        }
      };
    },
    verifyExecutorCaller: async args => {
      calls.push(["callerAuthorization", args.blockTag]);
      return {status:"verified", blockTag, executor, caller:executorCaller, callerIsOwner:true, operatorAllowed:false, authorized:true};
    },
    verifyCoreFlashLoanExecutor: async args => {
      calls.push(["executor", args.blockTag]);
      return {status: "verified", blockTag, executor, authorized: true, flashLoanPaused: false, executeFlashLoanRouteAvailable: true};
    },
    calculateCoreLiquidationPair: async args => {
      calls.push(["pair", args.blockTag]);
      return {
        blockTag, borrower, borrowedMarket: debtMarket, collateralMarket,
        executableRepayRaw: "50", liquidatorSeizeTokensRaw: "10",
        eligibleForFurtherChecks: true, effectiveLiquidationIncentiveMantissa: "1100000000000000000",
        treasuryPercentMantissa: "100000000000000000", forcedLiquidationEnabled: false
      };
    },
    readCoreBorrowerPolicy: async args => {
      calls.push(["policy", args.blockTag]);
      assert.equal(args.liquidatorAccount, executor);
      return {status: "verified", blockTag, borrower, liquidator, liquidatorAccount: executor, shortfallDetected: true, shortfallRaw: "1",
        allowedByThisCheck: true, vaiDebtClear: true, liquidateBorrowAllowed: true};
    },
    quoteV2ExactInputAtBlock: async args => {
      calls.push(["quote", args.blockTag, args.amountInRaw]);
      return {status: "verified", blockTag, amountInRaw: "20", amountOutMinRaw: "30",
        tokenIn: collateralToken, tokenOut: debtToken, feesIncluded: true, slippageIncluded: true};
    },
    simulateTransactionAtBlock: async args => {
      calls.push(["simulation", args.blockTag]);
      return {status: "simulated_success", blockTag, to: executor, signed: false, submitted: false};
    },
    estimateTransactionGasAtBlock: async args => {
      calls.push(["gas", args.blockTag]);
      return {status: "verified", blockTag, gasLimit: "100000", maxFeePerGasWei: "3000000000",
        nativePriceUsdWad: "600000000000000000000"};
    },
    screenVerifiedCoreOpportunity: args => {
      calls.push(["screen", args.blockTag]);
      assert.equal(args.swapQuote.blockTag, blockTag);
      assert.equal(args.gasQuote.blockTag, blockTag);
      assert.equal(args.exactSimulation.status, "simulated_success");
      return {status: "screened_profitable", verified: false, alertEligible: false, netProfitUsdWad: "1"};
    },
    ...overrides
  };
  return {readers, calls};
}

test("composes every reader at one pinned block and keeps result non-verified/non-alertable", async () => {
  const {readers, calls} = makeReaders();
  const result = await screenBnbCoreCandidate({
    rpc: async () => "0x1", blockTag, borrower, borrowedMarket: debtMarket,
    collateralMarket, executor, executorCaller, router, allowedRouters: [router],
    swapPath: [collateralToken, debtToken], nativeGasMarket,
    maxFeePerGasWei: "3000000000", maxGasLimit: "500000",
    transactionBuilder: async () => ({from: executorCaller, to: executor, data: "0x1234", value: "0"}),
    readers
  });
  assert.equal(result.status, "screened_profitable");
  assert.equal(result.verified, false);
  assert.equal(result.alertEligible, false);
  assert.equal(result.transactionSubmitted, false);
  assert.deepEqual(calls.map(c => c[0]), [
    "callerAuthorization", "positions", "liquidator", "markets", "executor", "pair", "policy", "quote", "simulation", "gas", "screen"
  ]);
  assert.ok(calls.every(c => c[1] === blockTag));
  assert.equal(calls.find(c => c[0] === "quote")[2], "20");
});


test("uses Pancake pair verification and exact funding quote instead of Venus flash-loan verifier", async () => {
  let transactionBuilt = false;
  const fundingQuote = {
    status: "verified", chainId: 56, blockTag, fundingMode: "pancake_v2_flashswap",
    executor, authorized: true, pair: "0x9999999999999999999999999999999999999999",
    debtReserveRaw: "1000", flashAmountRaw: "50", pairRepaymentRaw: "51"
  };
  const {readers,calls} = makeReaders({
    verifyPancakeFlashSwapExecutor: async args => {
      calls.push(["pancakeExecutor", args.blockTag]);
      assert.equal(args.executorCaller, "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
      assert.equal(args.repayAmountRaw, "50");
      return fundingQuote;
    },
    verifyCoreFlashLoanExecutor: async () => { throw new Error("Legacy Venus executor verifier must not run"); },
    screenVerifiedCoreOpportunity: args => {
      calls.push(["screen", args.blockTag]);
      assert.equal(args.fundingMode, "pancake_v2_flashswap");
      assert.equal(args.fundingQuote, fundingQuote);
      return {status: "screened_not_profitable", verified: false, alertEligible: false};
    }
  });
  const result = await screenBnbCoreCandidate({
    rpc: async () => "0x1", blockTag, borrower, borrowedMarket: debtMarket,
    collateralMarket, executor, executorCaller,
    router, allowedRouters: [router], swapPath: [collateralToken, debtToken],
    nativeGasMarket, fundingMode: "pancake_v2_flashswap",
    pancakeFactory: "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    pancakePairToken: "0xcccccccccccccccccccccccccccccccccccccccc",
    maxFeePerGasWei: "3000000000", maxGasLimit: "500000",
    transactionBuilder: async args => {
      transactionBuilt = true;
      assert.equal(args.fundingMode, "pancake_v2_flashswap");
      assert.equal(args.fundingQuote, fundingQuote);
      return {from: executorCaller, to: executor, data: "0x1234", value: "0"};
    },
    readers
  });
  assert.equal(result.status, "screened_not_profitable");
  assert.equal(transactionBuilt, true);
  assert.equal(calls.some(c => c[0] === "pancakeExecutor"), true);
  assert.equal(calls.some(c => c[0] === "executor"), false);
});

test("fails closed without an exact custom-executor transaction builder", async () => {
  const {readers} = makeReaders();
  const result = await screenBnbCoreCandidate({
    rpc: async () => "0x1", blockTag, borrower, borrowedMarket: debtMarket,
    collateralMarket, executor, router, allowedRouters: [router],
    swapPath: [collateralToken, debtToken], nativeGasMarket,
    maxFeePerGasWei: "3000000000", readers
  });
  assert.equal(result.status, "rejected");
  assert.equal(result.verified, false);
  assert.equal(result.alertEligible, false);
  assert.match(result.rejections[0], /transactionBuilder/);
});

test("rejects mismatched DEX path endpoints before quoting", async () => {
  const {readers, calls} = makeReaders();
  const result = await screenBnbCoreCandidate({
    rpc: async () => "0x1", blockTag, borrower, borrowedMarket: debtMarket,
    collateralMarket, executor, router, allowedRouters: [router],
    swapPath: [debtToken, collateralToken], nativeGasMarket,
    maxFeePerGasWei: "3000000000",
    transactionBuilder: async () => ({from: borrower, to: executor, data: "0x", value: "0"}),
    readers
  });
  assert.equal(result.status, "rejected");
  assert.match(result.rejections[0], /path endpoints/);
  assert.equal(calls.some(c => c[0] === "quote"), false);
});


test("fails closed when the pinned-block sender is not an owner or enabled operator", async () => {
  const {readers,calls} = makeReaders({
    verifyExecutorCaller: async args => ({
      status:"verified", blockTag, executor, caller:executorCaller,
      callerIsOwner:false, operatorAllowed:false, authorized:false
    })
  });
  const result = await screenBnbCoreCandidate({
    rpc: async () => "0x1", blockTag, borrower, borrowedMarket: debtMarket,
    collateralMarket, executor, executorCaller, router, allowedRouters:[router],
    swapPath:[collateralToken,debtToken], nativeGasMarket,
    maxFeePerGasWei:"3000000000", maxGasLimit:"500000",
    transactionBuilder:async()=>({from:executorCaller,to:executor,data:"0x1234",value:"0"}),
    readers
  });
  assert.equal(result.status,"rejected");
  assert.match(result.rejections[0],/sender is not verified/);
  assert.equal(calls.some(c=>c[0]==="positions"),false);
});
