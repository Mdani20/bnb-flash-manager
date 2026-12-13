import test from "node:test";
import assert from "node:assert/strict";
import { inspectVenusCoreMarkets, VENUS_CORE_MARKET_SELECTORS as S } from "./venus-market-inspector.js";
import { venusLiquidatorSelector as selector } from "./venus-liquidator-verifier.js";

const UNITROLLER="0xfd36e2c2a6789db23113685031d7f16329158384";
const FACET="0x1111111111111111111111111111111111111111";
const ORACLE="0x2222222222222222222222222222222222222222";
const MARKET="0x3333333333333333333333333333333333333333";
const BORROWER="0x4444444444444444444444444444444444444444";
const BLOCK="0xabc";
const word=n=>BigInt(n).toString(16).padStart(64,"0");
const addressWord=a=>a.slice(2).toLowerCase().padStart(64,"0");
const words=(...values)=>"0x"+values.map(word).join("");
const bool=n=>n?1n:0n;

function makeRpc({marketRoute=true,oracleRoute=true,shortfall=0n,listed=true}={}) {
 const calls=[];
 const routeMap=new Map([
  [S.markets,marketRoute],
  [S.getAccountLiquidity,true],
  [S.getAssetsIn,true],
  [S.closeFactorMantissa,true],
  [S.oracle,oracleRoute],
  [S.getEffectiveLiquidationIncentive,true]
 ]);
 const rpc=async(method,params)=>{
  calls.push({method,params});
  if(method==="eth_chainId") return "0x38";
  if(method==="eth_getCode") return "0x6000";
  if(method==="eth_call") {
   const {to,data}=params[0];
   const sel=data.slice(0,10);
   if(to===UNITROLLER && sel===S.facetAddress) {
    const target="0x"+data.slice(10,74).slice(0,8);
    return words(routeMap.get(target)?BigInt(FACET):0n);
   }
   if(to===UNITROLLER && sel===S.closeFactorMantissa) return words(5n*10n**17n);
   if(to===UNITROLLER && sel===S.oracle) return "0x"+addressWord(ORACLE);
   if(to===UNITROLLER && sel===S.markets) {
    return words(bool(listed),8n*10n**17n,bool(true),85n*10n**16n,11n*10n**17n,0n,bool(true));
   }
   if(to===UNITROLLER && sel===S.getAccountLiquidity) return words(0n,0n,shortfall);
   if(to===UNITROLLER && sel===S.getAssetsIn) return words(32n,1n,BigInt(MARKET));
   if(to===UNITROLLER && sel===S.getEffectiveLiquidationIncentive) return words(11n*10n**17n);
   if(to===ORACLE && sel===S.getUnderlyingPrice) return words(123456789n);
  }
  throw new Error("Unexpected RPC "+method+" "+JSON.stringify(params));
 };
 return {rpc,calls};
}

test("checks live routes and decodes market risk and oracle data at one pinned block",async()=>{
 const {rpc,calls}=makeRpc();
 const result=await inspectVenusCoreMarkets({rpc,marketAddresses:[MARKET],blockTag:BLOCK,borrower:BORROWER});
 assert.equal(result.status,"verified_market_reads");
 assert.equal(result.closeFactorMantissa,(5n*10n**17n).toString());
 assert.equal(result.marketConfigs[MARKET].isListed,true);
 assert.equal(result.marketConfigs[MARKET].liquidationThresholdMantissa,(85n*10n**16n).toString());
 assert.equal(result.oraclePrices[MARKET],"123456789");
 assert.equal(result.accountLiquidity.shortfallDetected,false);
 assert.deepEqual(result.enteredMarkets,[MARKET]);
 assert.equal(result.effectiveLiquidationIncentives[MARKET],(11n*10n**17n).toString());
 assert.ok(calls.filter(c=>c.method==="eth_call").every(c=>c.params[1]===BLOCK));
 assert.ok(calls.every(c=>!["eth_sendTransaction","eth_sendRawTransaction"].includes(c.method)));
});

test("fails closed when markets(address) is not routed",async()=>{
 const {rpc}=makeRpc({marketRoute:false});
 await assert.rejects(inspectVenusCoreMarkets({rpc,marketAddresses:[MARKET],blockTag:BLOCK}),/Required live selector/);
});

test("reports optional oracle and close-factor routes as unavailable instead of guessing",async()=>{
 const {rpc}=makeRpc({oracleRoute:false});
 const result=await inspectVenusCoreMarkets({rpc,marketAddresses:[MARKET],blockTag:BLOCK});
 assert.equal(result.oracleAddress,null);
 assert.deepEqual(result.oraclePrices,{});
 assert.equal(result.closeFactorMantissa,(5n*10n**17n).toString());
 assert.equal(result.routes.oracle.available,false);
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

test("rejects zero oracle price",async()=>{
 const {rpc}=makeRpc();
 const zeroPrice=async(method,params)=>{
  if(method==="eth_call" && params[0].to===ORACLE) return words(0n);
  return rpc(method,params);
 };
 await assert.rejects(inspectVenusCoreMarkets({rpc:zeroPrice,marketAddresses:[MARKET],blockTag:BLOCK}),/zero price/);
});

test("validates borrower and market inputs",async()=>{
 const {rpc}=makeRpc();
 await assert.rejects(inspectVenusCoreMarkets({rpc,marketAddresses:[],blockTag:BLOCK}),/Provide 1-200/);
 await assert.rejects(inspectVenusCoreMarkets({rpc,marketAddresses:[MARKET],blockTag:BLOCK,borrower:"bad"}),/Invalid address/);
});
