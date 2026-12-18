// Read-only verification and calldata encoding for the Pancake V2 flash-swap executor.
// All reads are pinned to one explicit BNB Chain block. This module never signs or sends.
import { venusLiquidatorSelector as selector } from "./venus-liquidator-verifier.js";

const ADDRESS=/^0x[0-9a-fA-F]{40}$/;
const ZERO="0x"+"0".repeat(40);
const UNITROLLER="0xfd36e2c2a6789db23113685031d7f16329158384";
const LIQUIDATOR="0x0870793286aaDA55D39CE7f82fb2766e8004cF43";
export const PANCAKE_V2_BNB_FACTORY="0xca143ce32fe78f1f7019d7d551a6402fc5350c73";

const word=v=>BigInt(v).toString(16).padStart(64,"0");
function addressWord(v,label="address"){
 if(!ADDRESS.test(v||"")||v.toLowerCase()===ZERO) throw new Error(label+" is invalid");
 return v.slice(2).toLowerCase().padStart(64,"0");
}
function decodeWords(data,min=1){
 if(typeof data!=="string"||!/^0x[0-9a-fA-F]+$/.test(data)||(data.length-2)%64!==0) throw new Error("Malformed ABI response");
 const w=data.slice(2).match(/.{64}/g)||[];
 if(w.length<min) throw new Error("Truncated ABI response");
 return w.map(x=>BigInt("0x"+x));
}
function decodeAddress(data){
 const n=decodeWords(data)[0];
 if(n>=1n<<160n) throw new Error("Malformed address word");
 return "0x"+n.toString(16).padStart(40,"0");
}
function decodeBool(data,label){
 const n=decodeWords(data)[0];
 if(n!==0n&&n!==1n) throw new Error("Malformed "+label+" boolean");
 return n===1n;
}
async function rpcCall(rpc,method,params){
 const result=await rpc(method,params);
 if(result===null||result===undefined) throw new Error(method+" returned null");
 return result;
}
async function codeAt(rpc,address,blockTag,label){
 const code=await rpcCall(rpc,"eth_getCode",[address,blockTag]);
 if(typeof code!=="string"||!/^0x[0-9a-fA-F]*$/.test(code)||code==="0x") throw new Error(label+" has no code at pinned block");
}
async function call(rpc,to,data,blockTag){return rpcCall(rpc,"eth_call",[{to,data},blockTag]);}
async function readAddress(rpc,to,sig,blockTag){return decodeAddress(await call(rpc,to,selector(sig),blockTag));}
async function readBool(rpc,to,sig,address,blockTag){
 return decodeBool(await call(rpc,to,selector(sig)+addressWord(address),blockTag),sig);
}

export function requiredPancakeV2Repayment(amountOutRaw){
 const amount=BigInt(amountOutRaw);
 if(amount<=0n) throw new Error("Flash-swap amount must be positive");
 return (amount*10_000n+9_975n-1n)/9_975n;
}

export function encodePancakeFlashLiquidateCalldata({
 factory,borrower,debtMarket,collateralMarket,pairToken,router,path,
 repayAmountRaw,amountOutMinRaw,minProfitRaw,deadline
}){
 if(!Array.isArray(path)||path.length<2||path.length>5) throw new Error("Pancake swap path must contain 2-5 tokens");
 const normalized=path.map((a,i)=>addressWord(a,"path["+i+"]"));
 if(new Set(normalized).size!==normalized.length) throw new Error("Pancake swap path contains duplicate tokens");
 // flashLiquidate(address,(address,address,address,address,address,address[],uint256,uint256,uint256,uint256))
 const tupleHead=[
  addressWord(borrower,"borrower"),
  addressWord(debtMarket,"debt market"),
  addressWord(collateralMarket,"collateral market"),
  addressWord(pairToken,"pair token"),
  addressWord(router,"router"),
  word(10n*32n),
  word(repayAmountRaw),
  word(amountOutMinRaw),
  word(minProfitRaw),
  word(deadline)
 ].join("");
 const tail=word(normalized.length)+normalized.join("");
 const signature="flashLiquidate(address,(address,address,address,address,address,address[],uint256,uint256,uint256,uint256))";
 return selector(signature)+addressWord(factory,"factory")+word(64)+tupleHead+tail;
}

/**
 * Verify deployed executor configuration and the exact factory-derived pair.
 * Reserves are read at the same block and checked against the requested debt-token amount.
 */
export async function verifyPancakeFlashSwapExecutor({
 rpc,executor,executorCaller,factory,router,pairToken,debtToken,collateralToken,
 path,repayAmountRaw,blockTag,unitroller=UNITROLLER,liquidator=LIQUIDATOR
}){
 if(typeof rpc!=="function"||!/^0x[0-9a-fA-F]+$/i.test(blockTag||"")) throw new Error("RPC and fixed blockTag are required");
 for(const [name,a] of Object.entries({executor,executorCaller,factory,router,pairToken,debtToken,collateralToken,unitroller,liquidator})) addressWord(a,name);
 if(factory.toLowerCase()!==PANCAKE_V2_BNB_FACTORY) throw new Error("Factory is not the canonical PancakeSwap V2 BNB Chain factory");
 if(!Array.isArray(path)||path.length<2||path.length>5) throw new Error("Invalid route token path");
 const chain=await rpcCall(rpc,"eth_chainId",[]);
 if(typeof chain!=="string"||BigInt(chain)!==56n) throw new Error("RPC is not BNB Chain 56");
 for(const [a,label] of [[unitroller,"Venus Comptroller"],[liquidator,"Venus Liquidator"],[executor,"Pancake executor"],[factory,"Pancake factory"],[router,"DEX router"],[pairToken,"Pair token"],[debtToken,"Debt token"],[collateralToken,"Collateral token"],...path.map(a=>[a,"Route token"])]) await codeAt(rpc,a,blockTag,label);
 const executorComptroller=await readAddress(rpc,executor,"comptroller()",blockTag);
 const executorLiquidator=await readAddress(rpc,executor,"liquidator()",blockTag);
 if(executorComptroller.toLowerCase()!==unitroller.toLowerCase()) throw new Error("Executor Comptroller mismatch");
 if(executorLiquidator.toLowerCase()!==liquidator.toLowerCase()) throw new Error("Executor Liquidator mismatch");
 if(!await readBool(rpc,executor,"factories(address)",factory,blockTag)) throw new Error("Pancake factory is not allowlisted in executor");
 if(!await readBool(rpc,executor,"routers(address)",router,blockTag)) throw new Error("DEX router is not allowlisted in executor");
 for(const token of new Set([pairToken,debtToken,collateralToken,...path].map(x=>x.toLowerCase()))){
  if(!await readBool(rpc,executor,"tokens(address)",token,blockTag)) throw new Error("Executor token allowlist missing "+token);
 }
 const operatorAllowed=await readBool(rpc,executor,"operators(address)",executorCaller,blockTag);
 const owner=await readAddress(rpc,executor,"owner()",blockTag);
 if(!operatorAllowed&&owner.toLowerCase()!==executorCaller.toLowerCase()) throw new Error("Configured caller is not an executor owner/operator");
 const getPair=selector("getPair(address,address)")+addressWord(debtToken)+addressWord(pairToken);
 const pair=decodeAddress(await call(rpc,factory,getPair,blockTag));
 if(pair===ZERO) throw new Error("Pancake debt/pair-token pair does not exist");
 await codeAt(rpc,pair,blockTag,"Pancake V2 pair");
 if((await readAddress(rpc,pair,"factory()",blockTag)).toLowerCase()!==factory.toLowerCase()) throw new Error("Pair factory getter mismatch");
 const token0=await readAddress(rpc,pair,"token0()",blockTag);
 const token1=await readAddress(rpc,pair,"token1()",blockTag);
 const debtIs0=token0.toLowerCase()===debtToken.toLowerCase()&&token1.toLowerCase()===pairToken.toLowerCase();
 const debtIs1=token1.toLowerCase()===debtToken.toLowerCase()&&token0.toLowerCase()===pairToken.toLowerCase();
 if(!debtIs0&&!debtIs1) throw new Error("Pair token orientation does not match debt and configured pair token");
 const reserves=decodeWords(await call(rpc,pair,selector("getReserves()"),blockTag),3);
 const debtReserve=(debtIs0?reserves[0]:reserves[1]);
 const pairReserve=(debtIs0?reserves[1]:reserves[0]);
 const repay=BigInt(repayAmountRaw);
 if(repay<=0n||debtReserve<=repay) throw new Error("Pancake pair debt-token reserve is insufficient for flash output");
 const pairRepayment=requiredPancakeV2Repayment(repay);
 if(pairRepayment<=repay) throw new Error("Invalid Pancake repayment calculation");
 return {
  status:"verified",chainId:56,blockTag,executor:executor.toLowerCase(),executorCaller:executorCaller.toLowerCase(),
  factory:factory.toLowerCase(),router:router.toLowerCase(),pair:pair.toLowerCase(),
  pairToken:pairToken.toLowerCase(),debtToken:debtToken.toLowerCase(),token0:token0.toLowerCase(),token1:token1.toLowerCase(),
  debtReserveRaw:debtReserve.toString(),pairTokenReserveRaw:pairReserve.toString(),
  flashAmountRaw:repay.toString(),pairRepaymentRaw:pairRepayment.toString(),
  flashFeeRaw:(pairRepayment-repay).toString(),authorized:operatorAllowed||owner.toLowerCase()===executorCaller.toLowerCase(),
  fundingMode:"pancake_v2_flashswap"
 };
}
