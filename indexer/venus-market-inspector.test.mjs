import test from "node:test";
import assert from "node:assert/strict";
import { inspectVenusCoreMarkets, inspectVenusFlashLoanSources, verifyCoreFlashLoanExecutor, VENUS_CORE_MARKET_SELECTORS as S } from "./venus-market-inspector.js";
import { venusKeccak256Hex, VENUS_LIQUIDATOR_ADDRESSES } from "./venus-liquidator-verifier.js";

const UNITROLLER="0xfd36e2c2a6789db23113685031d7f16329158384";
const FACET="0x1111111111111111111111111111111111111111";
const ORACLE="0x2222222222222222222222222222222222222222";
const MARKET="0x3333333333333333333333333333333333333333";
const ALT_MARKET="0x5555555555555555555555555555555555555555";
const TOKEN="0x7777777777777777777777777777777777777777";
const BORROWER="0x4444444444444444444444444444444444444444";
const BLOCK="0xabc";
const word=n=>BigInt(n).toString(16).padStart(64,"0");
const addressWord=a=>a.slice(2).toLowerCase().padStart(64,"0");
const words=(...values)=>"0x"+values.map(word).join("");
const bool=n=>n?1n:0n;

function makeRpc({marketRoute=true,actionPauseRoute=true,shortfall=0n,listed=true,paused=false,zeroPrice=false,forcedMarket=false,forcedUser=false,protocolPaused=false}={}) {
 const calls=[];
 const routeMap=new Map([
  [S.markets,marketRoute],
  [S.liquidateCalculateSeizeTokensBorrower,true],
  [S.liquidateBorrowAllowed,true],
  [S.executeFlashLoan,true],
  [S.getAccountLiquidity,true],
  [S.getAssetsIn,true],
  [S.getEffectiveLiquidationIncentive,true],
  [S.actionPaused,actionPauseRoute]
 ]);
 const rpc=async(method,params)=>{
  calls.push({method,params});
  if(method==="eth_chainId") return "0x38";
  if(method==="eth_getCode") return "0x6000";
  if(method==="eth_getStorageAt") {
   const slot=params[1];
   if(slot==="0x"+"0".repeat(63)+"2") return "0x"+addressWord(FACET);
   if(slot==="0x"+"0".repeat(63)+"4") return "0x"+addressWord(ORACLE);
   if(slot==="0x"+"0".repeat(62)+"25") return "0x"+addressWord(VENUS_LIQUIDATOR_ADDRESSES.liquidator);
   if(slot==="0x"+"0".repeat(63)+"5") return words(5n*10n**17n);
   if(slot==="0x"+"0".repeat(62)+"18") return words(protocolPaused?1n<<16n:0n);
   if(slot==="0x"+"0".repeat(62)+"39") return words(0n);
   const authorizedSlot=venusKeccak256Hex("0x"+addressWord(VENUS_LIQUIDATOR_ADDRESSES.liquidator)+word(56n));
   if(slot===authorizedSlot) return words(1n);
   const marketFlagSlot=venusKeccak256Hex("0x"+addressWord(MARKET)+word(45n));
   const userBase=venusKeccak256Hex("0x"+addressWord(BORROWER)+word(50n));
   const userMarketSlot=venusKeccak256Hex("0x"+addressWord(MARKET)+userBase.slice(2));
   if(slot===marketFlagSlot) return words(bool(forcedMarket));
   if(slot===userMarketSlot) return words(bool(forcedUser));
   throw new Error("Unexpected storage slot "+slot);
  }
  if(method==="eth_call") {
   const {to,data}=params[0];
   const sel=data.slice(0,10);
   if(to===UNITROLLER && sel===S.facetAddress) {
    const target="0x"+data.slice(10,18);
    return words(routeMap.get(target)?BigInt(FACET):0n);
   }
   if(to===UNITROLLER && sel===S.liquidateBorrowAllowed) return words(8n);
   if(to===MARKET && sel===S.isFlashLoanEnabled) return words(1n);
   if(to===MARKET && sel===S.flashLoanFeeMantissa) return words(9n*10n**14n);
   if(to===MARKET && sel===S.flashLoanProtocolShareMantissa) return words(5n*10n**17n);
   if(to===MARKET && sel===S.getCash) return words(1000n*10n**18n);
   if(to===UNITROLLER && sel===S.markets) {
    return words(bool(listed),8n*10n**17n,bool(true),85n*10n**16n,11n*10n**17n,0n,bool(true));
   }
   if(to===UNITROLLER && sel===S.getAccountLiquidity) return words(0n,0n,shortfall);
   if(to===UNITROLLER && sel===S.getAssetsIn) return words(32n,1n,BigInt(MARKET));
   if(to===UNITROLLER && sel===S.getEffectiveLiquidationIncentive) return words(11n*10n**17n);
   if(to===UNITROLLER && sel===S.actionPaused) return words(bool(paused));
   if(to===ORACLE && sel===S.getUnderlyingPrice) return words(zeroPrice?0n:123456789n);
  }
  throw new Error("Unexpected RPC "+method+" "+JSON.stringify(params));
 };
 return {rpc,calls};
}

test("reads live routes, storage config, market risk and oracle at one pinned block",async()=>{
 const {rpc,calls}=makeRpc({paused:false,forcedMarket:true,forcedUser:true,protocolPaused:false});
 const result=await inspectVenusCoreMarkets({rpc,marketAddresses:[MARKET],blockTag:BLOCK,borrower:BORROWER});
 assert.equal(result.status,"verified_market_reads");
 assert.equal(result.closeFactorMantissa,(5n*10n**17n).toString());
 assert.equal(result.marketConfigs[MARKET].isListed,true);
 assert.equal(result.routes.liquidateCalculateSeizeTokensBorrower.available,true);
 assert.equal(result.routes.liquidateBorrowAllowed.available,true);
 assert.equal(result.liquidatorContract,VENUS_LIQUIDATOR_ADDRESSES.liquidator.toLowerCase());
 assert.equal(result.liquidationPolicyProbe.status,"callable");
 assert.equal(result.liquidationPolicyProbe.returnedErrorCode,"8");
 assert.deepEqual(result.flashLoan,{paused:false,authorizedLiquidatorProxy:true,executeFlashLoanRouteAvailable:true,status:"liquidator_proxy_authorized",note:"The executeFlashLoan caller must be authorizedFlashLoan; a custom executor needs its own live authorization. The Liquidator proxy authorization check is not a substitute."});
 assert.deepEqual(result.flashLoanMarkets[MARKET],{enabled:true,feeMantissa:(9n*10n**14n).toString(),protocolShareMantissa:(5n*10n**17n).toString(),cashRaw:(1000n*10n**18n).toString()});
 assert.equal(result.seizePause[MARKET],false);
 assert.equal(result.redeemPause[MARKET],false);
 assert.equal(result.marketConfigs[MARKET].liquidationThresholdMantissa,(85n*10n**16n).toString());
 assert.equal(result.oraclePrices[MARKET].raw,"123456789");
 assert.equal(result.oraclePrices[MARKET].status,"ok");
 assert.equal(result.accountLiquidity.shortfallDetected,false);
 assert.deepEqual(result.enteredMarkets,[MARKET]);
 assert.equal(result.effectiveLiquidationIncentives[MARKET],(11n*10n**17n).toString());
 assert.equal(result.liquidationPause[MARKET],false);
 assert.equal(result.protocolPaused,false);
 assert.deepEqual(result.forcedLiquidation[MARKET],{marketWide:true,forUser:true});
 assert.ok(calls.filter(c=>c.method==="eth_call"||c.method==="eth_getStorageAt").every(c=>c.params.at(-1)===BLOCK));
 assert.ok(calls.every(c=>!["eth_sendTransaction","eth_sendRawTransaction"].includes(c.method)));
});

test("fails closed when markets(address) is not routed",async()=>{
 const {rpc}=makeRpc({marketRoute:false});
 await assert.rejects(inspectVenusCoreMarkets({rpc,marketAddresses:[MARKET],blockTag:BLOCK}),/Required live selector/);
});

test("does not guess liquidation pause when its selector is not routed",async()=>{
 const {rpc}=makeRpc({actionPauseRoute:false});
 const result=await inspectVenusCoreMarkets({rpc,marketAddresses:[MARKET],blockTag:BLOCK});
 assert.equal(result.liquidationPause[MARKET].status,"selector_unavailable");
});

test("reports zero oracle prices explicitly instead of treating them as valid",async()=>{
 const {rpc}=makeRpc({zeroPrice:true});
 const result=await inspectVenusCoreMarkets({rpc,marketAddresses:[MARKET],blockTag:BLOCK});
 assert.equal(result.oraclePrices[MARKET].status,"zero_price");
});

test("rejects malformed boolean values in market tuple",async()=>{
 const {rpc}=makeRpc();
 const malformed=async(method,params)=>{
  if(method==="eth_call" && params[0].to===UNITROLLER && params[0].data.slice(0,10)===S.markets) {
   return words(2n,1n,1n,1n,1n,0n,1n);
  }
  return rpc(method,params);
 };
 await assert.rejects(inspectVenusCoreMarkets({rpc:malformed,marketAddresses:[MARKET],blockTag:BLOCK}),/Malformed boolean/);
});

test("rejects a zero close factor in the documented storage slot",async()=>{
 const {rpc}=makeRpc();
 const bad=async(method,params)=>{
  if(method==="eth_getStorageAt" && params[1]==="0x"+"0".repeat(63)+"5") return words(0n);
  return rpc(method,params);
 };
 await assert.rejects(inspectVenusCoreMarkets({rpc:bad,marketAddresses:[MARKET],blockTag:BLOCK}),/closeFactorMantissa/);
});

test("reads forced liquidation flags from nested mapping storage slots",async()=>{
 const {rpc}=makeRpc({forcedMarket:true,forcedUser:false});
 const result=await inspectVenusCoreMarkets({rpc,marketAddresses:[MARKET],blockTag:BLOCK,borrower:BORROWER});
 assert.deepEqual(result.forcedLiquidation[MARKET],{marketWide:true,forUser:false});
});

test("rejects invalid market and borrower inputs",async()=>{
 const {rpc}=makeRpc();
 await assert.rejects(inspectVenusCoreMarkets({rpc,marketAddresses:[],blockTag:BLOCK}),/Provide 1-200/);
 await assert.rejects(inspectVenusCoreMarkets({rpc,marketAddresses:[MARKET],blockTag:BLOCK,borrower:"bad"}),/Invalid address/);
});



test("discovers all Core markets and ranks same-underlying flash sources from pinned on-chain state",async()=>{
 const base=makeRpc();
 const rpc=async(method,params)=>{
  if(method==="eth_call") {
   const {to,data}=params[0], sel=data.slice(0,10);
   if(to===UNITROLLER && sel===S.facetAddress && data.slice(10,18)===S.getAllMarkets.slice(2)) return words(BigInt(FACET));
   if(to===UNITROLLER && sel===S.getAllMarkets) return words(32n,2n,BigInt(MARKET),BigInt(ALT_MARKET));
   if(to===MARKET || to===ALT_MARKET) {
    if(sel===S.underlying) return words(BigInt(TOKEN));
    if(sel===S.isFlashLoanEnabled) return words(1n);
    if(sel===S.flashLoanFeeMantissa) return words(to===MARKET?1000000000000000n:500000000000000n);
    if(sel===S.flashLoanProtocolShareMantissa) return words(500000000000000000n);
    if(sel===S.getCash) return words(to===MARKET?2000n*10n**18n:4000n*10n**18n);
   }
   if(to===UNITROLLER && sel===S.markets && data.slice(10,74).toLowerCase()===addressWord(ALT_MARKET)) {
    return words(1n,8n*10n**17n,1n,85n*10n**16n,11n*10n**17n,0n,1n);
   }
  }
  return base.rpc(method,params);
 };
 const result=await inspectVenusFlashLoanSources({rpc,blockTag:BLOCK});
 assert.equal(result.status,"verified_core_market_discovery");
 assert.equal(result.marketCount,2);
 assert.equal(result.flashLoanPaused,false);
 assert.equal(result.sources.length,2);
 assert.equal(result.sources[0].underlying,TOKEN);
 assert.equal(result.sources[1].underlying,TOKEN);
 assert.equal(result.sources.every(x=>x.status==="verified_flash_source_state"),true);
 assert.equal(result.sources[1].feeMantissa,"500000000000000");
 assert.equal(result.sources[1].cashRaw,(4000n*10n**18n).toString());
});

test("verifies custom executor allowlist independently from the Liquidator proxy", async () => {
 const executor="0x6666666666666666666666666666666666666666";
 const mappingSlot=venusKeccak256Hex("0x"+addressWord(executor)+word(56n));
 const rpc=async(method,params)=>{
  if(method==="eth_chainId") return "0x38";
  if(method==="eth_getCode") return "0x6000";
  if(method==="eth_call") {
   const {to,data}=params[0];
   if(to===UNITROLLER && data.slice(0,10)===S.facetAddress) return words(BigInt(FACET));
  }
  if(method==="eth_getStorageAt") {
   if(params[1]===mappingSlot) return words(1n);
   if(params[1]==="0x"+"0".repeat(62)+"39") return words(0n);
  }
  throw new Error("Unexpected RPC "+method+" "+JSON.stringify(params));
 };
 const result=await verifyCoreFlashLoanExecutor({rpc,executor,blockTag:BLOCK});
 assert.equal(result.status,"verified");
 assert.equal(result.authorized,true);
 assert.equal(result.flashLoanPaused,false);
 assert.equal(result.actionable,true);
});


test("treats vBNB as native BNB and distinguishes unsupported flash-loan methods from RPC failures",async()=>{
 const vBNB=VENUS_LIQUIDATOR_ADDRESSES.vBnb.toLowerCase();
 const base=makeRpc();
 const rpc=async(method,params)=>{
  if(method==="eth_call") {
   const {to,data}=params[0], sel=data.slice(0,10);
   if(to===UNITROLLER && sel===S.facetAddress && data.slice(10,18)===S.getAllMarkets.slice(2)) return words(BigInt(FACET));
   if(to===UNITROLLER && sel===S.getAllMarkets) return words(32n,2n,BigInt(vBNB),BigInt(MARKET));
   if(to===vBNB && sel===S.underlying) throw new Error("execution reverted");
   if(to===MARKET && sel===S.underlying) return words(BigInt(TOKEN));
   if(to===vBNB && [S.isFlashLoanEnabled,S.flashLoanFeeMantissa,S.flashLoanProtocolShareMantissa].includes(sel)) {
    throw new Error("execution reverted");
   }
   if(to===vBNB && sel===S.getCash) return words(25n*10n**18n);
  }
  return base.rpc(method,params);
 };
 const result=await inspectVenusFlashLoanSources({rpc,blockTag:BLOCK});
 const native=result.sources.find(source=>source.market===vBNB);
 assert.equal(result.discoveryComplete,true);
 assert.equal(native.underlying,"native:BNB");
 assert.equal(native.readComplete,true);
 assert.equal(native.capabilityStatus,"unsupported_or_reverted");
 assert.equal(native.status,"flash_loan_methods_unsupported_or_reverted");
 assert.ok(result.unsupportedFlashLoanMarkets.includes(vBNB));
});
