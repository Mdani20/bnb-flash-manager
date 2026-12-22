import test from "node:test";
import assert from "node:assert/strict";
import { calculateLiquidationPair, calculateCoreLiquidationPair, readAccruedAccountPositions, simulateNetProfit, calculateOpportunityEconomics, readCoreMarketPrices, summarizeAccruedPositions } from "./liquidation-engine.js";
import { venusLiquidatorSelector as selector } from "./venus-liquidator-verifier.js";

test("simulation computes gas and net profit using integer arithmetic", () => {
  const result = simulateNetProfit({
    grossRevenueRaw: "1000000",
    repayValueRaw: "700000",
    flashFeeRaw: "10000",
    gasLimit: "100",
    maxFeePerGasRaw: "100",
    swapFeeRaw: "5000",
    slippageRaw: "5000",
    minimumProfitRaw: "100000"
  });
  assert.equal(result.gasCostRaw, "10000");
  assert.equal(result.netProfitRaw, "270000");
  assert.equal(result.eligible, true);
});

test("simulation rejects a negative or below-threshold result", () => {
  const result = simulateNetProfit({
    grossRevenueRaw: "100",
    repayValueRaw: "90",
    flashFeeRaw: "5",
    gasLimit: "1",
    maxFeePerGasRaw: "10",
    minimumProfitRaw: "1"
  });
  assert.equal(result.netProfitRaw, "-5");
  assert.equal(result.eligible, false);
});

test("liquidation calculation uses close factor and flags insufficient collateral", async () => {
  const rpc = async (_method, params) => {
    assert.equal(params[1], "0x123");
    const repayRaw = BigInt("0x" + params[0].data.slice(-64));
    const seized = repayRaw * 75n / 500n;
    // ABI: error=0, gross seized vTokens proportional to repay.
    return "0x" + "0".repeat(64) + seized.toString(16).padStart(64, "0");
  };
  const result = await calculateLiquidationPair({
    rpc,
    comptroller: "0x1111111111111111111111111111111111111111",
    borrowedMarket: "0x2222222222222222222222222222222222222222",
    collateralMarket: "0x3333333333333333333333333333333333333333",
    debtRaw: "1000",
    closeFactorMantissa: "500000000000000000",
    collateralVTokenBalanceRaw: "50",
    seizeTokensSelector: "0x12345678",
    blockTag: "0x123"
  });
  assert.equal(result.maxRepayRaw, "500");
  assert.equal(result.executableRepayRaw, "339");
  assert.equal(result.grossSeizeTokensRaw, "50");
  assert.equal(result.collateralLimited, true);
  assert.equal(result.eligibleForFurtherChecks, true);
});


test("BNB Core v10.4 borrower-aware seize calculation applies close factor and treasury share only to bonus",async()=>{
 const borrower="0x1111111111111111111111111111111111111111";
 const borrowed="0x2222222222222222222222222222222222222222";
 const collateral="0x3333333333333333333333333333333333333333";
 const comptroller="0x4444444444444444444444444444444444444444";
 const blockTag="0x123";
 const rpc=async(method,params)=>{
  assert.equal(method,"eth_call");
  assert.equal(params[1],blockTag);
  const data=params[0].data;
  assert.equal(data.slice(0,10),selector("liquidateCalculateSeizeTokens(address,address,address,uint256)"));
  assert.equal(data.slice(10,74),borrower.slice(2).toLowerCase().padStart(64,"0"));
  assert.equal(data.slice(74,138),borrowed.slice(2).toLowerCase().padStart(64,"0"));
  assert.equal(data.slice(138,202),collateral.slice(2).toLowerCase().padStart(64,"0"));
  const repay=BigInt("0x"+data.slice(-64));
  const seized=repay*75n/500n;
  return "0x"+ "0".repeat(64)+seized.toString(16).padStart(64,"0");
 };
 const result=await calculateCoreLiquidationPair({
  rpc,comptroller,borrower,borrowedMarket:borrowed,collateralMarket:collateral,
  debtRaw:"1000",closeFactorMantissa:"500000000000000000",
  collateralVTokenBalanceRaw:"50",
  effectiveLiquidationIncentiveMantissa:"1100000000000000000",
  treasuryPercentMantissa:"500000000000000000",
  blockTag
 });
 assert.equal(result.maxRepayRaw,"500");
 assert.equal(result.executableRepayRaw,"339");
 assert.equal(result.grossSeizeTokensRaw,"50");
 assert.equal(result.protocolSeizeTokensRaw,"2");
 assert.equal(result.liquidatorSeizeTokensRaw,"48");
 assert.equal(result.collateralLimited,true);
 assert.equal(result.eligibleForFurtherChecks,true);
});

test("BNB Core forced liquidation bypasses close factor but remains collateral bounded",async()=>{
 const borrower="0x1111111111111111111111111111111111111111";
 const borrowed="0x2222222222222222222222222222222222222222";
 const collateral="0x3333333333333333333333333333333333333333";
 const comptroller="0x4444444444444444444444444444444444444444";
 const rpc=async(_method,params)=>{
  const repay=BigInt("0x"+params[0].data.slice(-64));
  const seized=repay*75n/500n;
  return "0x"+"0".repeat(64)+seized.toString(16).padStart(64,"0");
 };
 const result=await calculateCoreLiquidationPair({
  rpc,comptroller,borrower,borrowedMarket:borrowed,collateralMarket:collateral,
  debtRaw:"1000",closeFactorMantissa:"500000000000000000",
  collateralVTokenBalanceRaw:"150",
  effectiveLiquidationIncentiveMantissa:"1100000000000000000",
  treasuryPercentMantissa:"500000000000000000",
  forcedLiquidationEnabled:true,blockTag:"0x123"
 });
 assert.equal(result.maxRepayRaw,"1000");
 assert.equal(result.executableRepayRaw,"1000");
 assert.equal(result.forcedLiquidationEnabled,true);
 assert.equal(result.collateralLimited,false);
});

test("BNB Core seize calculator rejects invalid incentive and missing block pin",async()=>{
 const base={
  rpc:async()=> "0x"+"0".repeat(128),
  comptroller:"0x4444444444444444444444444444444444444444",
  borrower:"0x1111111111111111111111111111111111111111",
  borrowedMarket:"0x2222222222222222222222222222222222222222",
  collateralMarket:"0x3333333333333333333333333333333333333333",
  debtRaw:"1000",closeFactorMantissa:"500000000000000000",
  collateralVTokenBalanceRaw:"1000",effectiveLiquidationIncentiveMantissa:"1",
  treasuryPercentMantissa:"500000000000000000",blockTag:"0x123"
 };
 await assert.rejects(calculateCoreLiquidationPair(base),/incentive or treasury/);
 await assert.rejects(calculateCoreLiquidationPair({...base,effectiveLiquidationIncentiveMantissa:"1100000000000000000",blockTag:undefined}),/fixed blockTag/);
});


test("reads accrued borrower debt and exchange rate using pinned eth_call without writes",async()=>{
 const account="0x1111111111111111111111111111111111111111";
 const market="0x2222222222222222222222222222222222222222";
 const underlying="0x3333333333333333333333333333333333333333";
 const comptroller="0x4444444444444444444444444444444444444444";
 const blockTag="0xabc";
 const word=n=>BigInt(n).toString(16).padStart(64,"0");
 const addressWord=a=>a.slice(2).toLowerCase().padStart(64,"0");
 const words=(...v)=>"0x"+v.map(word).join("");
 const rpc=async(method,params)=>{
  assert.equal(method,"eth_call");
  assert.equal(params[1],blockTag);
  const to=params[0].to.toLowerCase();
  const data=params[0].data;
  const sig=data.slice(0,10);
  if(to===comptroller && sig==="0xabfceffc") return words(32n,1n,BigInt(market));
  if(to===market && sig==="0xc37f68e2") return words(0n,100n*10n**8n,50n*10n**18n,2n*10n**28n);
  if(to===market && sig==="0x313ce567") return words(8n);
  if(to===market && sig==="0x6f307dc3") return "0x"+addressWord(underlying);
  if(to===underlying && sig==="0x313ce567") return words(18n);
  if(to===market && sig===selector("borrowBalanceCurrent(address)")) return words(55n*10n**18n);
  if(to===market && sig===selector("exchangeRateCurrent()")) return words(21n*10n**27n);
  throw new Error("Unexpected eth_call "+to+" "+sig);
 };
 const result=await readAccruedAccountPositions({rpc,comptroller,account,blockTag});
 assert.equal(result.accountingMode,"accrued via pinned-block eth_call; no state changes persisted");
 assert.equal(result.positions[0].borrowBalanceRaw,(55n*10n**18n).toString());
 assert.equal(result.positions[0].suppliedUnderlying,"210");
 assert.equal(result.positions[0].borrowedUnderlying,"55");
 assert.equal(result.positions[0].accountingMode,"accrued via pinned-block eth_call");
});


test("same-block opportunity economics values liquidator net collateral after every explicit cost", () => {
 const result=calculateOpportunityEconomics({
  blockTag:"0xabc",pairBlockTag:"0xabc",priceBlockTag:"0xabc",exchangeRateBlockTag:"0xabc",
  repayAmountRaw:"1000000000000000000",
  liquidatorSeizeTokensRaw:"1000000000000000000",
  borrowedPriceMantissa:"200000000000000000",
  collateralPriceMantissa:"300000000000000000",
  collateralExchangeRateMantissa:"2000000000000000000",
  flashFeeUsdWad:"10000000000000000",
  gasCostUsdWad:"20000000000000000",
  swapFeeUsdWad:"5000000000000000",
  slippageUsdWad:"5000000000000000",
  minimumProfitUsdWad:"100000000000000000"
 });
 assert.equal(result.collateralUnderlyingRaw,"2000000000000000000");
 assert.equal(result.grossRevenueUsdWad,"600000000000000000");
 assert.equal(result.repayValueUsdWad,"200000000000000000");
 assert.equal(result.netProfitUsdWad,"360000000000000000");
 assert.equal(result.eligibleForFurtherChecks,true);
});

test("opportunity economics rejects mismatched blocks and missing oracle prices", () => {
 const base={
  blockTag:"0xabc",pairBlockTag:"0xabc",priceBlockTag:"0xabc",exchangeRateBlockTag:"0xabc",
  repayAmountRaw:"1",liquidatorSeizeTokensRaw:"1",borrowedPriceMantissa:"1",
  collateralPriceMantissa:"1",collateralExchangeRateMantissa:"1",
  flashFeeUsdWad:"0",gasCostUsdWad:"0",swapFeeUsdWad:"0",slippageUsdWad:"0"
 };
 assert.throws(()=>calculateOpportunityEconomics({...base,priceBlockTag:"0xabd"}),/one pinned block/);
 assert.throws(()=>calculateOpportunityEconomics({...base,borrowedPriceMantissa:"0"}),/must be positive/);
 const {swapFeeUsdWad, ...missingCost}=base;
 assert.throws(()=>calculateOpportunityEconomics(missingCost),/must all be supplied explicitly/);
});


test("reads Core oracle prices at the same explicit block and rejects zero prices", async () => {
 const comptroller="0x4444444444444444444444444444444444444444";
 const oracle="0x5555555555555555555555555555555555555555";
 const marketA="0x1111111111111111111111111111111111111111";
 const marketB="0x2222222222222222222222222222222222222222";
 const blockTag="0x1234";
 const word=n=>BigInt(n).toString(16).padStart(64,"0");
 const addr=a=>a.slice(2).toLowerCase().padStart(64,"0");
 const rpc=async(method,params)=>{
  assert.equal(method,"eth_call");
  assert.equal(params[1],blockTag);
  const {to,data}=params[0];
  if(to===comptroller && data===selector("oracle()")) return "0x"+addr(oracle);
  if(to===oracle && data.slice(0,10)===selector("getUnderlyingPrice(address)")) {
   const market="0x"+data.slice(-40);
   return "0x"+word(market===marketA ? 2n*10n**18n : 3n*10n**18n);
  }
  throw new Error("Unexpected oracle read");
 };
 const result=await readCoreMarketPrices({rpc,comptroller,markets:[marketA,marketB,marketA],blockTag});
 assert.equal(result.oracle,oracle);
 assert.equal(result.prices[marketA],"2000000000000000000");
 assert.equal(result.prices[marketB],"3000000000000000000");
 await assert.rejects(readCoreMarketPrices({
  rpc:async(_m,p)=>p[0].to===comptroller ? "0x"+addr(oracle) : "0x"+word(0),
  comptroller,markets:[marketA],blockTag
 }),/zero price/);
});


test("classifies actual accrued debt and collateral separately from event participation", () => {
 const result=summarizeAccruedPositions([
  {borrowBalanceRaw:"0",underlyingBalanceRaw:"100"},
  {borrowBalanceRaw:"25",underlyingBalanceRaw:"0"},
  {borrowBalanceRaw:"50",underlyingBalanceRaw:"75"}
 ]);
 assert.equal(result.debtMarketCount,2);
 assert.equal(result.collateralMarketCount,2);
 assert.equal(result.hasDebt,true);
 assert.equal(result.hasCollateral,true);
 assert.equal(result.hasDebtAndCollateral,true);
 assert.equal(summarizeAccruedPositions([{borrowBalanceRaw:"0",underlyingBalanceRaw:"100"}]).hasDebt,false);
 assert.throws(()=>summarizeAccruedPositions([{borrowBalanceRaw:null,underlyingBalanceRaw:"1"}]),/missing or invalid/);
});

test("batches all Venus market and accrued reads through the supplied Multicall3 callback", async () => {
 const account="0x1111111111111111111111111111111111111111";
 const market="0x2222222222222222222222222222222222222222";
 const underlying="0x3333333333333333333333333333333333333333";
 const comptroller="0x4444444444444444444444444444444444444444";
 const blockTag="0xabc";
 const word=n=>BigInt(n).toString(16).padStart(64,"0");
 const addressWord=a=>a.slice(2).toLowerCase().padStart(64,"0");
 const words=(...v)=>"0x"+v.map(word).join("");
 const batches=[];
 const rpc=async(method,params)=>{
  assert.equal(method,"eth_call");
  assert.equal(params[1],blockTag);
  assert.equal(params[0].to,comptroller);
  assert.equal(params[0].data.slice(0,10),"0xabfceffc");
  return "0x"+word(32)+word(1)+addressWord(market);
 };
 const multicall=async(calls,pinned)=>{
  assert.equal(pinned,blockTag);
  batches.push(calls);
  return calls.map(call=>{
   const sig=call.data.slice(0,10);
   if(sig==="0xc37f68e2") return words(0n,100n*10n**8n,50n*10n**18n,2n*10n**28n);
   if(sig==="0x313ce567") return words(call.to.toLowerCase()===market ? 8n : 18n);
   if(sig==="0x6f307dc3") return "0x"+addressWord(underlying);
   if(sig===selector("borrowBalanceCurrent(address)")) return words(55n*10n**18n);
   if(sig===selector("exchangeRateCurrent()")) return words(21n*10n**27n);
   throw new Error("Unexpected batched selector "+sig);
  });
 };
 const result=await readAccruedAccountPositions({rpc,multicall,comptroller,account,blockTag});
 assert.equal(result.positions[0].borrowBalanceRaw,(55n*10n**18n).toString());
 assert.equal(result.positions[0].suppliedUnderlying,"210");
 assert.deepEqual(batches.map(batch=>batch.length),[3,1,2]);
});
