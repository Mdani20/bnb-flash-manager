import test from "node:test";
import assert from "node:assert/strict";
import { readCoreBorrowerPolicy, screenVerifiedCoreOpportunity } from "./opportunity-evaluator.js";
import { venusLiquidatorSelector as selector } from "./venus-liquidator-verifier.js";

const blockTag = "0x1234";
const borrower = "0x1111111111111111111111111111111111111111";
const borrow = "0x2222222222222222222222222222222222222222";
const collateral = "0x3333333333333333333333333333333333333333";
const debtToken = "0x4444444444444444444444444444444444444444";
const collateralToken = "0x5555555555555555555555555555555555555555";
const unitroller = "0xfd36e2c2a6789db23113685031d7f16329158384";
const proxy = "0x6666666666666666666666666666666666666666";
const executor = "0x8888888888888888888888888888888888888888";
const WAD = 10n ** 18n;

function fixture(overrides = {}) {
  const positions = {
    account: borrower,
    comptroller: unitroller,
    blockTag,
    accountingMode: "accrued via pinned-block eth_call; no state changes persisted",
    positions: [
      { market: borrow, underlying: debtToken, borrowBalanceRaw: (100n*WAD).toString(), vTokenBalanceRaw: "0", exchangeRateMantissa: "20000000000000000000" },
      { market: collateral, underlying: collateralToken, borrowBalanceRaw: "0", vTokenBalanceRaw: (100n*WAD).toString(), exchangeRateMantissa: "2000000000000000000" }
    ]
  };
  const pair = {
    blockTag, borrower, borrowedMarket: borrow, collateralMarket: collateral,
    debtRaw: (100n*WAD).toString(), collateralAvailableRaw: (100n*WAD).toString(),
    executableRepayRaw: (50n*WAD).toString(), liquidatorSeizeTokensRaw: (60n*WAD).toString(),
    eligibleForFurtherChecks: true, forcedLiquidationEnabled: false,
    treasuryPercentMantissa: "500000000000000000", effectiveLiquidationIncentiveMantissa: "1100000000000000000"
  };
  const marketSnapshot = {
    status: "verified_market_reads", chainId: "56", blockTag, unitroller, liquidatorContract: proxy, protocolPaused: false,
    flashLoan: { paused: false },
    marketConfigs: {
      [borrow]: { isListed: true }, [collateral]: { isListed: true }
    },
    liquidationPause: { [borrow]: false },
    seizePause: { [collateral]: false },
    redeemPause: { [collateral]: false },
    forcedLiquidation: { [collateral]: { marketWide: false, forUser: false } },
    effectiveLiquidationIncentives: { [collateral]: "1100000000000000000" },
    flashLoanMarkets: {
      [borrow]: { enabled: true, feeMantissa: "900000000000000", cashRaw: (1000n*WAD).toString() },
      [collateral]: { cashRaw: (1000n*WAD).toString() }
    }
  };
  const liquidatorSnapshot = { status: "verified_liquidator_configuration", chainId: "56", blockTag, proxy, configuration: { vaiController: "0x7777777777777777777777777777777777777777", treasuryPercentMantissa: "500000000000000000" } };
  const prices = { chainId: 56, blockTag, comptroller: unitroller, prices: { [borrow]: WAD.toString(), [collateral]: (2n*WAD).toString() } };
  const borrowerPolicy = {
    status: "verified", blockTag, borrower, liquidator: proxy, liquidatorAccount: executor, shortfallDetected: true, shortfallRaw: "1", liquidationRestricted: false,
    allowedLiquidator: true, allowedByThisCheck: true, vaiDebtClear: true, liquidateBorrowAllowed: true
  };
  const executorAuthorization = { status: "verified", blockTag, executor, authorized: true, flashLoanPaused: false, executeFlashLoanRouteAvailable: true };
  const swapQuote = {
    status: "verified", blockTag, tokenIn: collateralToken, tokenOut: debtToken,
    amountInRaw: (120n*WAD).toString(), amountOutMinRaw: (130n*WAD).toString(),
    feesIncluded: true, slippageIncluded: true
  };
  const gasQuote = {
    status: "verified", blockTag, gasLimit: "300000", maxFeePerGasWei: "3000000000",
    nativePriceUsdWad: (600n*WAD).toString()
  };
  return {
    blockTag, borrower, borrowedMarket: borrow, collateralMarket: collateral, executor,
    positions, pair, marketSnapshot, liquidatorSnapshot, prices,
    borrowerPolicy, executorAuthorization, swapQuote, gasQuote,
    minimumProfitUsdWad: WAD.toString(),
    maxGasLimit: "500000",
    maxRepayUsdWad: (200n*WAD).toString(),
    ...overrides
  };
}

test("screens a pinned-block candidate with conservative swap minimum and all execution costs", () => {
  const result = screenVerifiedCoreOpportunity(fixture());
  assert.equal(result.status, "screened_profitable");
  assert.equal(result.verified, false);
  assert.equal(result.alertEligible, false);
  assert.equal(result.repayRaw, (50n*WAD).toString());
  assert.equal(result.collateralUnderlyingRaw, (120n*WAD).toString());
  assert.equal(result.swapMinimumOutputRaw, (130n*WAD).toString());
  assert.equal(result.flashFeeRaw, (45n*10n**15n).toString());
  assert.ok(BigInt(result.netProfitUsdWad) > 0n);
});

test("rejects incomplete or mismatched block snapshots", () => {
  const f = fixture();
  f.prices = { ...f.prices, blockTag: "0x1235" };
  const result = screenVerifiedCoreOpportunity(f);
  assert.equal(result.status, "rejected");
  assert.match(result.rejections.join(" "), /oracle prices/);
});

test("rejects shortfall/policy and executor authorization gaps", () => {
  let f = fixture({ borrowerPolicy: { status: "verified", blockTag, borrower, liquidator: proxy, liquidatorAccount: executor, shortfallDetected: true, shortfallRaw: "1", liquidationRestricted: false, allowedLiquidator: true, allowedByThisCheck: true, vaiDebtClear: false, liquidateBorrowAllowed: true } });
  assert.match(screenVerifiedCoreOpportunity(f).rejections.join(" "), /VAI debt/);
  f = fixture({ executorAuthorization: { status: "verified", blockTag, authorized: false } });
  assert.match(screenVerifiedCoreOpportunity(f).rejections.join(" "), /executor authorization/);
});

test("rejects disabled markets, pauses, missing forced-liquidation flags and unavailable flash loans", () => {
  const f = fixture();
  f.marketSnapshot.seizePause[collateral] = true;
  f.marketSnapshot.redeemPause[collateral] = true;
  f.marketSnapshot.forcedLiquidation[collateral].forUser = undefined;
  f.marketSnapshot.flashLoanMarkets[borrow].enabled = false;
  const result = screenVerifiedCoreOpportunity(f);
  assert.equal(result.status, "rejected");
  assert.match(result.rejections.join(" "), /seize pause/);
  assert.match(result.rejections.join(" "), /redemption pause/);
  assert.match(result.rejections.join(" "), /Forced-liquidation flags/);
  assert.match(result.rejections.join(" "), /Flash loan is not explicitly enabled/);
});


test("screens Pancake V2 flash-swap without Venus flash-loan authorization or fee state", () => {
  const repay = 50n * WAD;
  const pairRepayment = (repay * 10_000n + 9_975n - 1n) / 9_975n;
  const f = fixture({
    fundingMode: "pancake_v2_flashswap",
    fundingQuote: {
      status: "verified", chainId: 56, blockTag, fundingMode: "pancake_v2_flashswap",
      executor, pair: "0x9999999999999999999999999999999999999999",
      debtReserveRaw: (1000n * WAD).toString(),
      flashAmountRaw: repay.toString(),
      pairRepaymentRaw: pairRepayment.toString()
    },
    executorAuthorization: { status: "verified", blockTag, executor, authorized: true },
    marketSnapshot: {
      ...fixture().marketSnapshot,
      flashLoan: { paused: true },
      flashLoanMarkets: {
        [borrow]: { enabled: false, feeMantissa: { status: "read_error" }, cashRaw: "0" },
        [collateral]: { cashRaw: (1000n * WAD).toString() }
      }
    }
  });
  const result = screenVerifiedCoreOpportunity(f);
  assert.equal(result.status, "screened_profitable");
  assert.equal(result.fundingMode, "pancake_v2_flashswap");
  assert.equal(result.pairRepaymentRaw, pairRepayment.toString());
  assert.equal(result.flashFeeRaw, (pairRepayment - repay).toString());
});

test("rejects Pancake funding quote with incorrect V2 pair repayment", () => {
  const f = fixture({
    fundingMode: "pancake_v2_flashswap",
    fundingQuote: {
      status: "verified", chainId: 56, blockTag, fundingMode: "pancake_v2_flashswap",
      executor, debtReserveRaw: (1000n * WAD).toString(),
      flashAmountRaw: (50n * WAD).toString(),
      pairRepaymentRaw: (50n * WAD).toString()
    },
    executorAuthorization: { status: "verified", blockTag, executor, authorized: true }
  });
  const result = screenVerifiedCoreOpportunity(f);
  assert.equal(result.status, "rejected");
  assert.match(result.rejections.join(" "), /Pancake pair repayment/);
});

test("rejects a DEX quote whose input amount is not exact seized collateral", () => {
  const f = fixture();
  f.swapQuote.amountInRaw = "1";
  const result = screenVerifiedCoreOpportunity(f);
  assert.match(result.rejections.join(" "), /input amount does not match seized collateral/);
});

test("rejects a pair whose debt or collateral differs from accrued account positions", () => {
  const f = fixture();
  f.pair.debtRaw = "1";
  const result = screenVerifiedCoreOpportunity(f);
  assert.match(result.rejections.join(" "), /debt does not match/);
});

test("negative or below-threshold economics never becomes profitable", () => {
  const f = fixture();
  f.swapQuote.amountOutMinRaw = "1";
  f.minimumProfitUsdWad = (10n*WAD).toString();
  const result = screenVerifiedCoreOpportunity(f);
  assert.equal(result.status, "screened_not_profitable");
  assert.equal(result.alertEligible, false);
});


test("rejects opportunities above configured gas and repay-notional caps", () => {
  let result = screenVerifiedCoreOpportunity(fixture({ maxGasLimit: "200000" }));
  assert.equal(result.status, "rejected");
  assert.match(result.rejections.join(" "), /gas limit exceeds configured maximum/);

  result = screenVerifiedCoreOpportunity(fixture({ maxRepayUsdWad: (10n * WAD).toString() }));
  assert.equal(result.status, "rejected");
  assert.match(result.rejections.join(" "), /repay notional exceeds configured maximum/i);
});

test("rejects native underlying until a verified wrapped-native swap path exists", () => {
  const f = fixture();
  f.positions.positions[1].underlying = "native";
  const result = screenVerifiedCoreOpportunity(f);
  assert.match(result.rejections.join(" "), /Native-asset swap routing/);
});


test("reads borrower shortfall, VAI debt, restriction and liquidation policy at one pinned block", async () => {
 const comptroller="0x8888888888888888888888888888888888888888";
 const proxy="0x6666666666666666666666666666666666666666";
 const vaiController="0x7777777777777777777777777777777777777777";
 const repay=50n*WAD;
 const calls=[];
 const liquidatorSnapshot={
  status:"verified_liquidator_configuration",chainId:"56",blockTag,proxy,
  configuration:{vaiController},
  borrowerRestriction:{borrower,liquidator:executor,restricted:false,allowlisted:true,allowedByThisCheck:true}
 };
 const rpc=async(method,params)=>{
  assert.equal(method,"eth_call");
  assert.equal(params[1],blockTag);
  const {to,data}=params[0];
  calls.push({to,data});
  const sel=data.slice(0,10);
  if(to===comptroller && sel===selector("getAccountLiquidity(address)")) return "0x"+[0n,0n,123n].map(n=>n.toString(16).padStart(64,"0")).join("");
  if(to===comptroller && sel===selector("liquidateBorrowAllowed(address,address,address,address,uint256)")) return "0x"+0n.toString(16).padStart(64,"0");
  if(to===vaiController && sel===selector("getVAIRepayAmount(address)")) return "0x"+0n.toString(16).padStart(64,"0");
  throw new Error("Unexpected RPC call "+to+" "+sel);
 };
 const result=await readCoreBorrowerPolicy({
  rpc,comptroller,borrower,borrowedMarket:borrow,collateralMarket:collateral,
  liquidatorAccount:executor,repayAmountRaw:repay.toString(),liquidatorSnapshot,blockTag
 });
 assert.equal(result.status,"verified");
 assert.equal(result.shortfallDetected,true);
 assert.equal(result.shortfallRaw,"123");
 assert.equal(result.vaiDebtClear,true);
 assert.equal(result.allowedByThisCheck,true);
 assert.equal(result.liquidateBorrowAllowed,true);
 assert.equal(result.liquidatorAccount,executor);
 assert.equal(calls.length,3);
});

test("non-zero VAI debt is explicitly surfaced and cannot pass the opportunity screen", async () => {
 const comptroller="0x8888888888888888888888888888888888888888";
 const proxy="0x6666666666666666666666666666666666666666";
 const vaiController="0x7777777777777777777777777777777777777777";
 const liquidatorSnapshot={
  status:"verified_liquidator_configuration",chainId:"56",blockTag,proxy,
  configuration:{vaiController},
  borrowerRestriction:{borrower,liquidator:executor,restricted:false,allowlisted:true,allowedByThisCheck:true}
 };
 const rpc=async(_method,params)=>{
  const {to,data}=params[0];
  const sel=data.slice(0,10);
  if(to===comptroller && sel===selector("getAccountLiquidity(address)")) return "0x"+[0n,0n,123n].map(n=>n.toString(16).padStart(64,"0")).join("");
  if(to===comptroller && sel===selector("liquidateBorrowAllowed(address,address,address,address,uint256)")) return "0x"+0n.toString(16).padStart(64,"0");
  if(to===vaiController && sel===selector("getVAIRepayAmount(address)")) return "0x"+5n.toString(16).padStart(64,"0");
  throw new Error("Unexpected RPC");
 };
 const policy=await readCoreBorrowerPolicy({
  rpc,comptroller,borrower,borrowedMarket:borrow,collateralMarket:collateral,
  liquidatorAccount:executor,repayAmountRaw:(50n*WAD).toString(),liquidatorSnapshot,blockTag
 });
 assert.equal(policy.vaiDebtClear,false);
 assert.equal(policy.vaiDebtRaw,"5");
 const f=fixture({borrowerPolicy:policy});
 assert.match(screenVerifiedCoreOpportunity(f).rejections.join(" "),/VAI debt/);
});


test("rejects collateral redemption when market cash is insufficient", () => {
 const f=fixture();
 f.marketSnapshot.flashLoanMarkets[collateral].cashRaw = "1";
 const result=screenVerifiedCoreOpportunity(f);
 assert.match(result.rejections.join(" "), /cash is insufficient to redeem/);
});


test("rejects a borrower restriction proof bound to the Liquidator proxy instead of the actual executor caller", () => {
 const f=fixture();
 f.borrowerPolicy.liquidatorAccount=proxy;
 const result=screenVerifiedCoreOpportunity(f);
 assert.equal(result.status,"rejected");
 assert.match(result.rejections.join(" "),/actual executor caller/);
});



test("rounds flash fees and all liabilities upward while revenue stays rounded down", () => {
  const f = fixture();
  f.pair.executableRepayRaw = (50n*WAD + 1n).toString();
  f.marketSnapshot.flashLoanMarkets[borrow].feeMantissa = "900000000000000";
  const result = screenVerifiedCoreOpportunity(f);
  assert.equal(result.flashFeeRaw, "45000000000000001");
  assert.equal(result.status, "screened_profitable");
});

test("fails closed when minimum profit or risk caps are zero", () => {
  for (const overrides of [
    { minimumProfitUsdWad: "0" },
    { maxGasLimit: "0" },
    { maxRepayUsdWad: "0" }
  ]) {
    const result = screenVerifiedCoreOpportunity(fixture(overrides));
    assert.equal(result.status, "rejected");
  }
});
