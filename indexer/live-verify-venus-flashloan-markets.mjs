import { getCoreMarketAddressesFromComptroller, decodeAbiString } from "./venus-market-discovery.js";
import { venusLiquidatorSelector as selector } from "./venus-liquidator-verifier.js";
import { decodeRuntimeAddress, fingerprintRuntimeCode } from "./venus-runtime-fingerprint.js";

const UNITROLLER="0xfd36e2c2a6789db23113685031d7f16329158384";
const DEFAULT_RPC_URLS=["https://bsc-dataseed.binance.org","https://bsc-dataseed1.binance.org","https://bsc-dataseed2.binance.org","https://bsc-dataseed3.binance.org"];
const configured=(process.env.BSC_RPC_URLS||process.env.BSC_RPC_URL||"").split(",").map(x=>x.trim()).filter(Boolean);
const RPC_URLS=[...new Set([...configured,...DEFAULT_RPC_URLS])];
let endpointIndex=0,requestId=0;
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
const transient=e=>/HTTP (429|500|502|503|504)|rate.?limit|limit exceeded|timeout|temporar|overload|ECONNRESET|fetch failed/i.test(String(e));
async function rpc(method,params) {
  let last;
  for(let i=0;i<Math.max(4,RPC_URLS.length*2);i++) {
    const endpoint=RPC_URLS[endpointIndex++%RPC_URLS.length];
    try {
      const response=await fetch(endpoint,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id:++requestId,method,params}),signal:AbortSignal.timeout(15000)});
      if(!response.ok) throw new Error("RPC HTTP "+response.status+" from "+new URL(endpoint).host);
      const payload=await response.json();
      if(payload.error) throw new Error(method+" RPC error: "+JSON.stringify(payload.error));
      if(!("result" in payload)) throw new Error(method+" returned no result");
      return payload.result;
    } catch(error) {
      last=error;
      if(!transient(error)||i===Math.max(4,RPC_URLS.length*2)-1) break;
      await sleep(Math.min(1000*2**Math.floor(i/2),8000));
    }
  }
  throw new Error(method+" failed across configured BNB RPC endpoints: "+String(last));
}
function decodeWord(data,label) {
  if(typeof data!=="string"||!/^0x[0-9a-fA-F]{64,}$/.test(data)||((data.length-2)%64)!==0) throw new Error("Malformed "+label+" ABI data");
  return BigInt("0x"+data.slice(2,66));
}
function decodeBool(data,label) {
  const n=decodeWord(data,label);
  if(n!==0n&&n!==1n) throw new Error("Malformed "+label+" boolean");
  return n===1n;
}
async function read(address,signature,blockTag,decode,label) {
  try {
    const data=await rpc("eth_call",[{to:address,data:selector(signature)},blockTag]);
    return {status:"ok",value:decode(data,label)};
  } catch(error) { return {status:"read_error",error:String(error).slice(0,200)}; }
}
async function inspectMarket(address,blockTag) {
  let symbol="unknown";
  try { symbol=decodeAbiString(await rpc("eth_call",[{to:address,data:selector("symbol()")},blockTag])); }
  catch { symbol="symbol_unresolved"; }
  const proxyRuntime=fingerprintRuntimeCode(await rpc("eth_getCode",[address,blockTag]));
  if(symbol.toLowerCase()==="vbnb") return {address,symbol,marketType:"standalone_VBNB",proxyRuntime,flashLoanConfigStatus:"not_supported_by_vip567"};
  let implementation,implementationRuntime;
  try {
    const data=await rpc("eth_call",[{to:address,data:selector("implementation()")},blockTag]);
    implementation=decodeRuntimeAddress(data,"vToken implementation");
    implementationRuntime=fingerprintRuntimeCode(await rpc("eth_getCode",[implementation,blockTag]));
    if(implementationRuntime.byteLength===0) throw new Error("Implementation has no runtime code");
  } catch(error) {
    return {address,symbol,marketType:"implementation_unresolved",proxyRuntime,implementationStatus:String(error).slice(0,200),flashLoanConfigStatus:"blocked_implementation_unresolved"};
  }
  const [enabled,fee,share,cash]=await Promise.all([
    read(address,"isFlashLoanEnabled()",blockTag,decodeBool,"isFlashLoanEnabled"),
    read(address,"flashLoanFeeMantissa()",blockTag,data=>decodeWord(data,"flashLoanFeeMantissa").toString(),"flashLoanFeeMantissa"),
    read(address,"flashLoanProtocolShareMantissa()",blockTag,data=>decodeWord(data,"flashLoanProtocolShareMantissa").toString(),"flashLoanProtocolShareMantissa"),
    read(address,"getCash()",blockTag,data=>decodeWord(data,"getCash").toString(),"getCash")
  ]);
  const allReadable=[enabled,fee,share,cash].every(x=>x.status==="ok");
  const configStatus=!allReadable?"blocked_config_unreadable":!enabled.value?"verified_flashloan_disabled":"verified_flashloan_enabled";
  return {address,symbol,marketType:"VBep20Delegator",proxyRuntime,implementation:{address:implementation,runtime:implementationRuntime},
    flashLoan:{enabled,feeMantissa:fee,protocolShareMantissa:share,cashRaw:cash},flashLoanConfigStatus:configStatus};
}
const chain=await rpc("eth_chainId",[]);
if(chain!=="0x38") throw new Error("Expected BNB Chain 56, received "+chain);
const latest=BigInt(await rpc("eth_blockNumber",[])),offset=15n;
if(latest<=offset) throw new Error("Insufficient chain height for finality offset");
const blockTag="0x"+(latest-offset).toString(16);
const addresses=await getCoreMarketAddressesFromComptroller({rpc,comptroller:UNITROLLER,blockTag});
const results=new Array(addresses.length); let next=0;
await Promise.all(Array.from({length:Math.min(4,addresses.length)},async()=>{
  while(next<addresses.length) { const i=next++; results[i]=await inspectMarket(addresses[i],blockTag); }
}));
const counts=results.reduce((a,x)=>((a[x.flashLoanConfigStatus]??=[]).push(x.address),a),{});
console.log(JSON.stringify({status:"per_market_flashloan_configuration_audit",chainId:"56",unitroller:UNITROLLER,blockTag,latestBlock:latest.toString(),confirmationOffset:offset.toString(),discoveredMarkets:results.length,counts,markets:results,limitations:[
"A successful getter read proves only the value at this pinned block; it does not prove the project Executor is authorized.",
"A reverted or malformed getter is classified as unreadable, not assumed disabled or enabled.",
"VBNB is classified separately because Venus VIP-567 excluded it from the flash-loan upgrade.",
"Runtime hashes are fingerprints only and are not source/build equivalence proofs.",
"No transaction is built, signed, or submitted."
]},null,2));
