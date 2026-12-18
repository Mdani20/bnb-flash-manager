import { inspectVenusCoreMarkets } from "./venus-market-inspector.js";
import { getCoreMarketAddressesFromComptroller, decodeAbiString } from "./venus-market-discovery.js";
import { venusLiquidatorSelector as selector } from "./venus-liquidator-verifier.js";

const DEFAULT_RPC_URLS=[
 "https://bsc-dataseed.binance.org",
 "https://bsc-dataseed1.binance.org",
 "https://bsc-dataseed2.binance.org",
 "https://bsc-dataseed3.binance.org"
];
const configuredRpcUrls=(process.env.BSC_RPC_URLS||process.env.BSC_RPC_URL||"")
 .split(",").map(value=>value.trim()).filter(Boolean);
const RPC_URLS=[...new Set([...configuredRpcUrls,...DEFAULT_RPC_URLS])];
let rpcEndpointIndex=0;
const UNITROLLER="0xfD36E2c2a6789Db23113685031d7F16329158384";
let requestId=0;

const sleep=ms=>new Promise(resolve=>setTimeout(resolve,ms));
const isTransientRpcFailure=error=>
 /HTTP (429|500|502|503|504)|rate.?limit|limit exceeded|timeout|temporar|overload|ECONNRESET|fetch failed/i.test(String(error));

async function rpc(method,params) {
 let lastError;
 for(let attempt=0;attempt<Math.max(4,RPC_URLS.length*2);attempt++) {
  const endpoint=RPC_URLS[rpcEndpointIndex%RPC_URLS.length];
  rpcEndpointIndex=(rpcEndpointIndex+1)%RPC_URLS.length;
  try {
   const response=await fetch(endpoint,{
    method:"POST",
    headers:{"content-type":"application/json"},
    body:JSON.stringify({jsonrpc:"2.0",id:++requestId,method,params}),
    signal:AbortSignal.timeout(15000)
   });
   if(!response.ok) throw new Error("RPC HTTP "+response.status+" from "+new URL(endpoint).host);
   const payload=await response.json();
   if(payload.error) throw new Error(method+" RPC error: "+JSON.stringify(payload.error));
   if(!("result" in payload)) throw new Error(method+" returned no result");
   return payload.result;
  } catch(error) {
   lastError=error;
   if(!isTransientRpcFailure(error) || attempt===Math.max(4,RPC_URLS.length*2)-1) break;
   await sleep(Math.min(1000*2**Math.floor(attempt/2),8000));
  }
 }
 throw new Error(method+" failed across configured BNB RPC endpoints: "+String(lastError));
}

async function discoverCoreMarkets(blockTag) {
 const addresses=await getCoreMarketAddressesFromComptroller({rpc,comptroller:UNITROLLER,blockTag});
 const markets=new Array(addresses.length);
 let next=0;
 const workers=Array.from({length:Math.min(5,addresses.length)},async()=>{
  while(next<addresses.length) {
   const index=next++;
   const address=addresses[index];
   try {
    const encoded=await rpc("eth_call",[{to:address,data:selector("symbol()")},blockTag]);
    markets[index]={address,symbol:decodeAbiString(encoded)};
   } catch {
    markets[index]={address,symbol:"UNKNOWN_"+address.slice(-6)};
   }
  }
 });
 await Promise.all(workers);
 if(!markets.length || markets.length>200) throw new Error("BNB Core Comptroller market count is outside the safe range");
 return markets;
}

const chain=await rpc("eth_chainId",[]);
if(chain!=="0x38") throw new Error("Expected BNB Chain 56, received "+chain);
const latest=BigInt(await rpc("eth_blockNumber",[]));
const offset=15n;
if(latest<=offset) throw new Error("Insufficient chain height for finality offset");
const blockTag="0x"+(latest-offset).toString(16);
const discovered=await discoverCoreMarkets(blockTag);
const report=await inspectVenusCoreMarkets({
 rpc,
 unitroller:UNITROLLER,
 marketAddresses:discovered.map(m=>m.address),
 blockTag
});

const active=Object.entries(report.marketConfigs).filter(([,m])=>m.isListed);
const unlisted=Object.entries(report.marketConfigs).filter(([,m])=>!m.isListed);
console.log(JSON.stringify({
 ...report,
 latestBlock:latest.toString(),
 confirmationOffset:offset.toString(),
 rpcEndpointsTried:[...new Set(RPC_URLS.map(url=>new URL(url).host))],
 marketDiscovery:{
  source:"BNB Core Unitroller getAllMarkets() at pinned block; VToken symbols read at same block",
  discoveredCount:discovered.length,
  onchainListedCount:active.length,
  onchainUnlistedCount:unlisted.length,
  metadataByAddress:Object.fromEntries(discovered.map(m=>[m.address.toLowerCase(),{
   symbol:m.symbol||m.underlyingSymbol||m.name||"unknown"
  }]))
 }
},null,2));
