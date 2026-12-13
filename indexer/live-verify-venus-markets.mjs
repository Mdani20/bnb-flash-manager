import { inspectVenusCoreMarkets } from "./venus-market-inspector.js";

const RPC_URL=process.env.BSC_RPC_URL || "https://bsc-dataseed.binance.org";
const API_URL="https://api.venus.io";
const UNITROLLER="0xfD36E2c2a6789Db23113685031d7F16329158384";
let requestId=0;

async function rpc(method,params) {
 const response=await fetch(RPC_URL,{
  method:"POST",
  headers:{"content-type":"application/json"},
  body:JSON.stringify({jsonrpc:"2.0",id:++requestId,method,params})
 });
 if(!response.ok) throw new Error("RPC HTTP "+response.status);
 const payload=await response.json();
 if(payload.error) throw new Error(method+" RPC error: "+JSON.stringify(payload.error));
 if(!("result" in payload)) throw new Error(method+" returned no result");
 return payload.result;
}

async function discoverCoreMarkets() {
 const all=[];
 const limit=100;
 let page=0;
 let total=Infinity;
 while(all.length<total && page<20) {
  const response=await fetch(API_URL+"/markets?chainId=56&limit="+limit+"&page="+page,{
   headers:{"accept-version":"stable"}
  });
  if(!response.ok) throw new Error("Venus API HTTP "+response.status);
  const payload=await response.json();
  const rows=Array.isArray(payload)?payload:payload.result;
  if(!Array.isArray(rows)) throw new Error("Unexpected Venus API market response");
  total=Number(payload.total ?? rows.length);
  all.push(...rows);
  if(rows.length<limit) break;
  page++;
 }
 if(!Number.isFinite(total)||total<0||all.length<total) throw new Error("Venus API pagination incomplete");
 const selected=all.filter(m=>
  /^0x[a-fA-F0-9]{40}$/.test(m.address||"") &&
  String(m.chainId??"56")==="56" &&
  String(m.poolComptrollerAddress||"").toLowerCase()===UNITROLLER.toLowerCase()
 );
 const unique=[...new Map(selected.map(m=>[m.address.toLowerCase(),m])).values()];
 if(!unique.length) throw new Error("No BNB Core market addresses discovered; refusing to report empty success");
 if(unique.length>200) throw new Error("Market count exceeds inspector safety limit");
 return unique;
}

const chain=await rpc("eth_chainId",[]);
if(chain!=="0x38") throw new Error("Expected BNB Chain 56, received "+chain);
const latest=BigInt(await rpc("eth_blockNumber",[]));
const offset=15n;
if(latest<=offset) throw new Error("Insufficient chain height for finality offset");
const blockTag="0x"+(latest-offset).toString(16);
const discovered=await discoverCoreMarkets();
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
 rpcEndpoint:new URL(RPC_URL).host,
 marketDiscovery:{
  source:"Venus API stable markets endpoint (discovery only)",
  discoveredCount:discovered.length,
  onchainListedCount:active.length,
  onchainUnlistedCount:unlisted.length,
  metadataByAddress:Object.fromEntries(discovered.map(m=>[m.address.toLowerCase(),{
   symbol:m.symbol||m.underlyingSymbol||m.name||"unknown"
  }]))
 }
},null,2));
