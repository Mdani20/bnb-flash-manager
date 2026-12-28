import test from "node:test";
import assert from "node:assert/strict";
import { inspectVenusCoreMarkets, verifyCoreLiquidationPermission, readStoredBorrowBalance, verifyCoreFlashLoanExecutor, verifyExecutorCaller, VENUS_CORE_MARKET_SELECTORS as S } from "./venus-market-inspector.js";
import { venusKeccak256Hex, VENUS_LIQUIDATOR_ADDRESSES } from "./venus-liquidator-verifier.js";

const UNITROLLER="0xfd36e2c2a6789db23113685031d7f16329158384";
const venusLiquidatorSelectorForTest=signature=>venusKeccak256Hex("0x"+Buffer.from(signature).toString("hex")).slice(0,10);
const FACET="0x1111111111111111111111111111111111111111";
const ORACLE="0x2222222222222222222222222222222222222222";
const MARKET="0x3333333333333333333333333333333333333333";
const BORROWER="0x4444444444444444444444444444444444444444";
const BLOCK="0xabc";
const word=n=>BigInt(n).toString(16).padStart(64,"0");
const addressWord=a=>a.slice(2).toLowerCase().padStart(64,"0");
const words=(...values)=>"0x"+values.map(word).join("");
const abiString=value=>{const bytes=Buffer.from(value,"utf8");const padded=bytes.toString("hex").padEnd(Math.ceil(bytes.length/32)*64,"0");return "0x"+word(32n)+word(BigInt(bytes.length))+padded;};
const bool=n=>n?1n:0n;

function makeRpc({marketRoute=true,actionPauseRoute=true,shortfall=0n,listed=true,paused=false,zeroPrice=false,forcedMarket=false,forcedUser=false,protocolPaused=false,policyError=8n}={}) {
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
   if(to===UNITROLLER && sel===S.liquidateBorrowAllowed) return words(policyError);
   if(to===MARKET && sel===venusLiquidatorSelectorForTest("symbol()")) return abiString("vUSDT");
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

test("reads stored borrow balance at the exact pinned block",async()=>{
 const {rpc}=makeRpc();
 const stored=123456n;
 const storedRpc=async(method,params)=>{
  if(method==="eth_call" && params[0].to===MARKET && params[0].data.slice(0,10)===venusLiquidatorSelectorForTest("borrowBalanceStored(address)")) return words(stored);
  return rpc(method,params);
 };
 const result=await readStoredBorrowBalance({rpc:storedRpc,market:MARKET,borrower:BORROWER,blockTag:BLOCK});
 assert.equal(result.storedBorrowRaw,stored.toString());
 assert.equal(result.blockTag,BLOCK);
});

test("labels known Core liquidation policy error 17 as TOO_MUCH_REPAY",async()=>{
 const {rpc}=makeRpc({policyError:17n});
 const result=await verifyCoreLiquidationPermission({
  rpc,borrower:BORROWER,borrowedMarket:MARKET,collateralMarket:MARKET,
  liquidator:VENUS_LIQUIDATOR_ADDRESSES.liquidator,repayAmountRaw:"1",blockTag:BLOCK
 });
 assert.equal(result.allowed,false);
 assert.equal(result.errorCode,"17");
 assert.equal(result.errorName,"TOO_MUCH_REPAY");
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


const IS_OPERATOR_SELECTOR=venusKeccak256Hex("0x"+Buffer.from("isOperator(address)").toString("hex")).slice(0,10);
const EXECUTOR="0x5555555555555555555555555555555555555555";
const CALLER="0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OTHER="0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
function callerRpc({chain="0x38",code="0x6000",owner=OTHER,operator=false,malformed=false}={}) {
 const calls=[];
 const rpc=async(method,params)=>{
  calls.push({method,params});
  if(method==="eth_chainId") return chain;
  if(method==="eth_getCode") return code;
  if(method==="eth_call") {
   const data=params[0].data;
   if(data.slice(0,10)==="0x8da5cb5b") return "0x"+addressWord(owner);
   if(data.slice(0,10)===IS_OPERATOR_SELECTOR) return words(malformed?2n:(operator?1n:0n));
   throw new Error("Unexpected eth_call selector "+data.slice(0,10));
  }
  throw new Error("Unexpected RPC method "+method);
 };
 return {rpc,calls};
}
test("verifies Executor owner on BNB at the pinned block",async()=>{
 const {rpc,calls}=callerRpc({owner:CALLER});
 const result=await verifyExecutorCaller({rpc,executor:EXECUTOR,caller:CALLER,blockTag:BLOCK});
 assert.equal(result.authorized,true);
 assert.equal(result.callerIsOwner,true);
 assert.equal(result.operatorAllowed,false);
 assert.ok(calls.every(c=>!c.method.includes("send")));
});
test("verifies enabled Executor operator when caller is not owner",async()=>{
 const {rpc}=callerRpc({owner:OTHER,operator:true});
 const result=await verifyExecutorCaller({rpc,executor:EXECUTOR,caller:CALLER,blockTag:BLOCK});
 assert.equal(result.authorized,true);
 assert.equal(result.callerIsOwner,false);
 assert.equal(result.operatorAllowed,true);
});
test("rejects caller who is neither owner nor operator",async()=>{
 const {rpc}=callerRpc({owner:OTHER,operator:false});
 const result=await verifyExecutorCaller({rpc,executor:EXECUTOR,caller:CALLER,blockTag:BLOCK});
 assert.equal(result.authorized,false);
});
test("rejects wrong chain and missing Executor bytecode",async()=>{
 await assert.rejects(verifyExecutorCaller({rpc:callerRpc({chain:"0x1"}).rpc,executor:EXECUTOR,caller:CALLER,blockTag:BLOCK}),/BNB Chain 56/);
 await assert.rejects(verifyExecutorCaller({rpc:callerRpc({code:"0x"}).rpc,executor:EXECUTOR,caller:CALLER,blockTag:BLOCK}),/code|bytecode|contract/i);
});


// Additional isolated tests for the custom executor's own authorization and caller gate.
const EXTRA_EXECUTOR = "0x1111111111111111111111111111111111111111";
const EXTRA_CALLER = "0x2222222222222222222222222222222222222222";
const EXTRA_OWNER = "0x3333333333333333333333333333333333333333";
const EXTRA_FACET = "0x4444444444444444444444444444444444444444";
const EXTRA_BLOCK = "0x86a1";
const selectorFor = signature => venusKeccak256Hex("0x" + Buffer.from(signature).toString("hex")).slice(0, 10);
const extraMappingSlot = (address, slot) => venusKeccak256Hex("0x" + addressWord(address) + word(slot));
const extraAddressResult = address => "0x" + addressWord(address);
const extraBoolResult = value => words(value ? 1n : 0n);

function extraExecutorRpc({ authorized = true, paused = false, owner = EXTRA_OWNER, operator = false, executorCode = "0x60006000" } = {}) {
 const calls = [];
 const authSlot = extraMappingSlot(EXTRA_EXECUTOR, 56n);
 const pauseSlot = "0x" + "0".repeat(62) + "39";
 const facetSelector = S.facetAddress;
 const ownerSelector = selectorFor("owner()");
 const operatorSelector = selectorFor("isOperator(address)");
 const rpc = async (method, params) => {
  calls.push({ method, params });
  if (method === "eth_chainId") return "0x38";
  if (method === "eth_getCode") {
   const address = params[0].toLowerCase();
   if (address === EXTRA_EXECUTOR.toLowerCase()) return executorCode;
   if (address === UNITROLLER.toLowerCase() || address === EXTRA_FACET.toLowerCase()) return "0x60006000";
   return "0x";
  }
  if (method === "eth_getStorageAt") {
   const key = params[1].toLowerCase();
   if (key === authSlot.toLowerCase()) return extraBoolResult(authorized);
   if (key === pauseSlot) return extraBoolResult(paused);
   throw new Error("Unexpected storage slot " + key);
  }
  if (method === "eth_call") {
   const data = params[0].data.toLowerCase();
   if (data.startsWith(facetSelector.toLowerCase())) return extraAddressResult(EXTRA_FACET);
   if (data.startsWith(ownerSelector)) return extraAddressResult(owner);
   if (data.startsWith(operatorSelector)) return extraBoolResult(operator);
  }
  throw new Error("Unexpected RPC " + method);
 };
 return { rpc, calls };
}

test("custom executor authorization is read at the same pinned block", async () => {
 const { rpc, calls } = extraExecutorRpc({ authorized: true, paused: false });
 const result = await verifyCoreFlashLoanExecutor({ rpc, executor: EXTRA_EXECUTOR, blockTag: EXTRA_BLOCK });
 assert.equal(result.authorized, true);
 assert.equal(result.actionable, true);
 assert.equal(result.blockTag, EXTRA_BLOCK);
 assert.ok(calls.filter(c => c.method === "eth_getCode" || c.method === "eth_getStorageAt").every(c => c.params.at(-1) === EXTRA_BLOCK));
});

test("custom executor not in authorizedFlashLoan fails closed", async () => {
 const { rpc } = extraExecutorRpc({ authorized: false });
 const result = await verifyCoreFlashLoanExecutor({ rpc, executor: EXTRA_EXECUTOR, blockTag: EXTRA_BLOCK });
 assert.equal(result.authorized, false);
 assert.equal(result.actionable, false);
});

test("paused Venus flash loans are not actionable even for an authorized executor", async () => {
 const { rpc } = extraExecutorRpc({ authorized: true, paused: true });
 const result = await verifyCoreFlashLoanExecutor({ rpc, executor: EXTRA_EXECUTOR, blockTag: EXTRA_BLOCK });
 assert.equal(result.authorized, true);
 assert.equal(result.flashLoanPaused, true);
 assert.equal(result.actionable, false);
});

test("custom executor without deployed bytecode is rejected", async () => {
 const { rpc } = extraExecutorRpc({ executorCode: "0x" });
 await assert.rejects(verifyCoreFlashLoanExecutor({ rpc, executor: EXTRA_EXECUTOR, blockTag: EXTRA_BLOCK }), /No contract code/);
});

test("caller must be owner or enabled executor operator", async () => {
 const { rpc } = extraExecutorRpc({ owner: EXTRA_OWNER, operator: false });
 const result = await verifyExecutorCaller({ rpc, executor: EXTRA_EXECUTOR, caller: EXTRA_CALLER, blockTag: EXTRA_BLOCK });
 assert.equal(result.callerIsOwner, false);
 assert.equal(result.operatorAllowed, false);
 assert.equal(result.authorized, false);
});

test("enabled executor operator passes caller authorization", async () => {
 const { rpc } = extraExecutorRpc({ owner: EXTRA_OWNER, operator: true });
 const result = await verifyExecutorCaller({ rpc, executor: EXTRA_EXECUTOR, caller: EXTRA_CALLER, blockTag: EXTRA_BLOCK });
 assert.equal(result.authorized, true);
});

test("wrong chain is rejected before executor authorization reads", async () => {
 const { rpc, calls } = extraExecutorRpc();
 const wrongChainRpc = async (method, params) => method === "eth_chainId" ? "0x1" : rpc(method, params);
 await assert.rejects(verifyCoreFlashLoanExecutor({ rpc: wrongChainRpc, executor: EXTRA_EXECUTOR, blockTag: EXTRA_BLOCK }), /not BNB Chain 56/);
 assert.equal(calls.length, 0);
});

test("skips flash-loan getters for standalone vBNB excluded by VIP-567",async()=>{
 const {rpc,calls}=makeRpc();
 const vbnbRpc=async(method,params)=>{
  if(method==="eth_call" && params[0].to===MARKET && params[0].data.slice(0,10)===venusLiquidatorSelectorForTest("symbol()")) {
   return abiString("vBNB");
  }
  if(method==="eth_call" && params[0].to===MARKET && [
   S.isFlashLoanEnabled,S.flashLoanFeeMantissa,S.flashLoanProtocolShareMantissa,S.getCash
  ].includes(params[0].data.slice(0,10))) {
   throw new Error("vBNB flash-loan getter must not be called");
  }
  return rpc(method,params);
 };
 const result=await inspectVenusCoreMarkets({rpc:vbnbRpc,marketAddresses:[MARKET],blockTag:BLOCK});
 assert.deepEqual(result.flashLoanMarkets[MARKET],{status:"not_supported_by_vip567",symbol:"vBNB"});
 assert.equal(calls.some(c=>c.method==="eth_call" && c.params[0]?.to===MARKET && c.params[0]?.data.slice(0,10)===S.flashLoanFeeMantissa),false);
});

test("blocks flash-loan configuration when market symbol cannot be decoded",async()=>{
 const {rpc}=makeRpc();
 const badSymbolRpc=async(method,params)=>{
  if(method==="eth_call" && params[0].to===MARKET && params[0].data.slice(0,10)===venusLiquidatorSelectorForTest("symbol()")) return "0x";
  return rpc(method,params);
 };
 const result=await inspectVenusCoreMarkets({rpc:badSymbolRpc,marketAddresses:[MARKET],blockTag:BLOCK});
 assert.equal(result.flashLoanMarkets[MARKET].status,"blocked_symbol_unresolved");
});
