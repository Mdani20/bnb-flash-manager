import test from "node:test";
import assert from "node:assert/strict";
import { venusLiquidatorSelector as selector } from "./venus-liquidator-verifier.js";
import {
  PANCAKE_V2_BNB_FACTORY,
  requiredPancakeV2Repayment,
  verifyPancakeFlashSwapExecutor
} from "./pancake-flashswap-adapter.js";

const unitroller="0xfd36e2c2a6789db23113685031d7f16329158384";
const liquidator="0x0870793286aaDA55D39CE7f82fb2766e8004cF43";
const executor="0x1111111111111111111111111111111111111111";
const caller="0x2222222222222222222222222222222222222222";
const router="0x3333333333333333333333333333333333333333";
const debtToken="0x4444444444444444444444444444444444444444";
const collateralToken="0x5555555555555555555555555555555555555555";
const pairToken="0x6666666666666666666666666666666666666666";
const pair="0x7777777777777777777777777777777777777777";
const blockTag="0x1234";
const addrWord=a=>a.slice(2).toLowerCase().padStart(64,"0");
const uintWord=n=>BigInt(n).toString(16).padStart(64,"0");
const boolWord=b=>b?"1".padStart(64,"0"):"0".repeat(64);
const ret=(...words)=>"0x"+words.join("");

function makeRpc({tokenDenied=false,reserve="1000000"}={}) {
 return async(method,params)=>{
  if(method==="eth_chainId") return "0x38";
  if(method==="eth_getCode") return "0x60006000";
  if(method!=="eth_call") throw new Error("Unexpected RPC method "+method);
  const {to,data}=params[0];
  assert.equal(params[1],blockTag);
  const sig=data.slice(0,10);
  if(to.toLowerCase()===executor.toLowerCase()){
   if(sig===selector("comptroller()")) return ret(addrWord(unitroller));
   if(sig===selector("liquidator()")) return ret(addrWord(liquidator));
   if(sig===selector("owner()")) return ret(addrWord(caller));
   if(sig===selector("factories(address)")) return ret(boolWord(true));
   if(sig===selector("routers(address)")) return ret(boolWord(true));
   if(sig===selector("operators(address)")) return ret(boolWord(true));
   if(sig===selector("tokens(address)")) return ret(boolWord(!tokenDenied));
  }
  if(to.toLowerCase()===PANCAKE_V2_BNB_FACTORY.toLowerCase()&&sig===selector("getPair(address,address)")) return ret(addrWord(pair));
  if(to.toLowerCase()===pair.toLowerCase()){
   if(sig===selector("factory()")) return ret(addrWord(PANCAKE_V2_BNB_FACTORY));
   if(sig===selector("token0()")) return ret(addrWord(debtToken));
   if(sig===selector("token1()")) return ret(addrWord(pairToken));
   if(sig===selector("getReserves()")) return ret(uintWord(reserve),uintWord("2000000"),uintWord("123"));
  }
  throw new Error("Unexpected eth_call "+to+" "+sig);
 };
}

const args=()=>({
 rpc:makeRpc(),executor,executorCaller:caller,factory:PANCAKE_V2_BNB_FACTORY,
 router,pairToken,debtToken,collateralToken,path:[collateralToken,debtToken],
 repayAmountRaw:"1000",blockTag,unitroller,liquidator
});

test("verifies canonical Pancake pair, executor owner/operator and pinned reserves",async()=>{
 const result=await verifyPancakeFlashSwapExecutor(args());
 assert.equal(result.status,"verified");
 assert.equal(result.fundingMode,"pancake_v2_flashswap");
 assert.equal(result.pair,pair);
 assert.equal(result.debtReserveRaw,"1000000");
 assert.equal(result.pairRepaymentRaw,requiredPancakeV2Repayment("1000").toString());
 assert.equal(result.authorized,true);
});

test("rejects non-canonical factory before trusting 0.25 percent fee assumptions",async()=>{
 await assert.rejects(()=>verifyPancakeFlashSwapExecutor({...args(),factory:"0x8888888888888888888888888888888888888888"}),/canonical PancakeSwap V2/);
});

test("rejects missing executor token allowlist",async()=>{
 await assert.rejects(()=>verifyPancakeFlashSwapExecutor({...args(),rpc:makeRpc({tokenDenied:true})}),/token allowlist missing/);
});

test("rejects pair reserve that cannot fund requested flash output",async()=>{
 await assert.rejects(()=>verifyPancakeFlashSwapExecutor({...args(),rpc:makeRpc({reserve:"1000"})}),/reserve is insufficient/);
});
