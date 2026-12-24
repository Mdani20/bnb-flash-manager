const MASK = (1n << 64n) - 1n;
const ROT = [0,1,62,28,27,36,44,6,55,20,3,10,43,25,39,41,45,15,21,8,18,2,61,56,14];
const RC = [0x0000000000000001n,0x0000000000008082n,0x800000000000808an,0x8000000080008000n,0x000000000000808bn,0x0000000080000001n,0x8000000080008081n,0x8000000000008009n,0x000000000000008an,0x0000000000000088n,0x0000000080008009n,0x000000008000000an,0x000000008000808bn,0x800000000000008bn,0x8000000000008089n,0x8000000000008003n,0x8000000000008002n,0x8000000000000080n,0x000000000000800an,0x800000008000000an,0x8000000080008081n,0x8000000000008080n,0x0000000080000001n,0x8000000080008008n];
function rotl(x,n){ if(!n)return x; const b=BigInt(n); return ((x<<b)|(x>>(64n-b)))&MASK; }
export function keccak256(input){
  const bytes=new TextEncoder().encode(input), rate=136, padded=[...bytes,1];
  while(padded.length%rate!==rate-1)padded.push(0);
  padded.push(128);
  const a=Array(25).fill(0n);
  for(let off=0;off<padded.length;off+=rate){
    for(let i=0;i<rate;i++) a[Math.floor(i/8)]^=BigInt(padded[off+i])<<BigInt((i%8)*8);
    for(const rc of RC){
      const c=Array(5); for(let x=0;x<5;x++) c[x]=a[x]^a[x+5]^a[x+10]^a[x+15]^a[x+20];
      const d=Array(5); for(let x=0;x<5;x++) d[x]=c[(x+4)%5]^rotl(c[(x+1)%5],1);
      for(let y=0;y<5;y++)for(let x=0;x<5;x++)a[x+5*y]^=d[x];
      const b=Array(25).fill(0n);
      for(let y=0;y<5;y++)for(let x=0;x<5;x++)b[y+5*((2*x+3*y)%5)]=rotl(a[x+5*y],ROT[x+5*y]);
      for(let y=0;y<5;y++)for(let x=0;x<5;x++)a[x+5*y]=b[x+5*y]^((~b[(x+1)%5+5*y])&b[(x+2)%5+5*y]);
      a[0]^=rc;
    }
  }
  return "0x"+Array.from({length:32},(_,i)=>Number((a[Math.floor(i/8)]>>BigInt((i%8)*8))&255n).toString(16).padStart(2,"0")).join("");
}
const word = n => "0x"+BigInt(n).toString(16).padStart(64,"0");
const addrWord = a => "0x"+String(a).toLowerCase().replace(/^0x/,"").padStart(64,"0");
const asAddress = w => "0x"+w.slice(-40).toLowerCase();
const uint = w => BigInt("0x" + String(w).replace(/^0x/,""));
async function rpc(url, method, params=[]){
  const res=await fetch(url,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({jsonrpc:"2.0",id:1,method,params})});
  if(!res.ok) throw new Error("RPC HTTP "+res.status);
  const data=await res.json();
  if(data.error) throw new Error("RPC "+method+": "+String(data.error.message||"error"));
  return data.result;
}
function words(data,count){const s=String(data||"").replace(/^0x/,"");if(s.length!==count*64)throw new Error("Unexpected event data length");return Array.from({length:count},(_,i)=>s.slice(i*64,(i+1)*64));}

async function callUint(rpcUrl,to,signature,blockTag){
  const result=await rpc(rpcUrl,"eth_call",[{to,data:keccak256(signature).slice(0,10)},blockTag]);
  if(!result||result==="0x")throw new Error("Missing on-chain read: "+signature);
  return BigInt(result);
}
async function readUsdFeed(rpcUrl,feed,blockTag,blockTimestamp,maxAge){
  if(!/^0x[0-9a-f]{40}$/i.test(String(feed||"")))throw new Error("Trusted USD price feed is not configured");
  const [decimals,round]=await Promise.all([
    callUint(rpcUrl,feed,"decimals()",blockTag),
    rpc(rpcUrl,"eth_call",[{to:feed,data:keccak256("latestRoundData()").slice(0,10)},blockTag])
  ]);
  const values=words(round,5).map(uint);
  const answer=BigInt.asIntN(256,values[1]);
  const updatedAt=values[3];
  if(answer<=0n||updatedAt===0n||updatedAt>BigInt(blockTimestamp)||BigInt(blockTimestamp)-updatedAt>BigInt(maxAge)){
    throw new Error("Trusted USD feed answer is invalid or stale at the trade block");
  }
  return {answer,decimals,updatedAt};
}
export async function calculateGasCostInProfitToken({rpcUrl,profitToken,gasCostWei,blockNumber,blockTimestamp,bnbUsdFeed,profitTokenUsdFeeds,maxOracleAgeSeconds=3600}){
  const WBNB="0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c";
  if(profitToken===WBNB)return gasCostWei;
  const tokenFeed=profitTokenUsdFeeds?.[profitToken];
  if(!tokenFeed)throw new Error("No trusted USD price feed is configured for the realized profit token");
  const blockTag="0x"+BigInt(blockNumber).toString(16);
  const [bnb,token,tokenDecimals]=await Promise.all([
    readUsdFeed(rpcUrl,bnbUsdFeed,blockTag,blockTimestamp,maxOracleAgeSeconds),
    readUsdFeed(rpcUrl,tokenFeed,blockTag,blockTimestamp,maxOracleAgeSeconds),
    callUint(rpcUrl,profitToken,"decimals()",blockTag)
  ]);
  if(bnb.decimals>36n||token.decimals>36n||tokenDecimals>36n)throw new Error("Unsupported oracle/token decimals");
  const numerator=gasCostWei*bnb.answer*(10n**(token.decimals+tokenDecimals));
  const denominator=(10n**18n)*token.answer*(10n**bnb.decimals);
  return (numerator+denominator-1n)/denominator;
}

/**
 * Independently verifies one BNB Core executor transaction.
 * Net profit is computed after actual BNB gas cost. WBNB uses the exact 1:1
 * conversion; other supported profit tokens require trusted same-block USD feeds.
 */
export async function verifyRealizedContributorTrade({rpcUrl,txHash,executor,caller,expectedRuntimeCodeHash,bnbUsdFeed,profitTokenUsdFeeds={},claim,minConfirmations=12,maxOracleAgeSeconds=3600}){
  if(!/^0x[0-9a-f]{64}$/i.test(String(txHash||"")))throw new Error("Valid transaction hash required");
  if(!/^0x[0-9a-f]{40}$/i.test(String(executor||""))||!/^0x[0-9a-f]{40}$/i.test(String(caller||"")))throw new Error("Verified executor and caller configuration required");
  if(!/^0x[0-9a-f]{64}$/i.test(String(expectedRuntimeCodeHash||"")))throw new Error("Pinned executor runtime code hash is required");
  if(!rpcUrl)throw new Error("BSC archive/public RPC is not configured");
  if(!/^0x[0-9a-f]{40}$/i.test(String(claim?.profitRecipient||"")))throw new Error("Configured profit recipient is missing or invalid");
  if(!Number.isSafeInteger(Number(minConfirmations))||Number(minConfirmations)<1||Number(minConfirmations)>1000)throw new Error("Settlement confirmation threshold is invalid");
  const [receipt,tx,chainHex,headHex]=await Promise.all([
    rpc(rpcUrl,"eth_getTransactionReceipt",[txHash]),
    rpc(rpcUrl,"eth_getTransactionByHash",[txHash]),
    rpc(rpcUrl,"eth_chainId",[]),
    rpc(rpcUrl,"eth_blockNumber",[])
  ]);
  if(!receipt||!tx)throw new Error("Transaction receipt is not yet available");
  if(BigInt(chainHex)!==56n)throw new Error("Transaction is not on BNB Chain 56");
  const receiptBlockTag="0x"+BigInt(receipt.blockNumber).toString(16);
  const runtimeCode=await rpc(rpcUrl,"eth_getCode",[executor,receiptBlockTag]);
  if(!runtimeCode||runtimeCode==="0x")throw new Error("Configured executor has no deployed runtime code");
  const runtimeHash=await rpc(rpcUrl,"web3_sha3",[runtimeCode]);
  if(String(runtimeHash).toLowerCase()!==expectedRuntimeCodeHash.toLowerCase())throw new Error("Executor runtime bytecode does not match the pinned reviewed hash");
  if(receipt.status!=="0x1")throw new Error("Transaction did not succeed");
  if(String(tx.to||"").toLowerCase()!==executor.toLowerCase())throw new Error("Transaction target is not the configured executor");
  if(String(tx.from||"").toLowerCase()!==caller.toLowerCase())throw new Error("Transaction sender does not match the authorized executor caller");
  const block=BigInt(receipt.blockNumber), head=BigInt(headHex);
  if(head-block+1n<BigInt(minConfirmations))throw new Error("Trade has insufficient block confirmations");
  const exec=executor.toLowerCase();
  const flashTopic=keccak256("FlashLiquidationCompleted(address,address,address,uint256,uint256,uint256,uint256,uint256,uint256)");
  const paidTopic=keccak256("ProfitTransferred(address,address,uint256)");
  const transferTopic="0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef";
  const flash=(receipt.logs||[]).find(l=>String(l.address).toLowerCase()===exec&&l.topics?.[0]===flashTopic);
  if(!flash||flash.topics.length!==4)throw new Error("Executor liquidation completion event is missing");
  const borrower=asAddress(flash.topics[1]), debtMarket=asAddress(flash.topics[2]), collateralMarket=asAddress(flash.topics[3]);
  if(borrower!==claim.borrower.toLowerCase()||debtMarket!==claim.debtMarket.toLowerCase()||collateralMarket!==claim.collateralMarket.toLowerCase())throw new Error("Receipt liquidation markets/borrower do not match the attributed discovery");
  const [repay,premium,seized,collateralOut,swapProceeds,profitBeforeGas]=words(flash.data,6).map(uint);
  if(repay<=0n||profitBeforeGas<=0n||swapProceeds<=0n||collateralOut<=0n)throw new Error("Executor event does not prove a completed positive-profit liquidation");
  const payments=(receipt.logs||[]).filter(l=>String(l.address).toLowerCase()===exec&&l.topics?.[0]===paidTopic&&l.topics.length===3);
  const payment=payments.find(l=>asAddress(l.topics[2])===String(claim.profitRecipient||"").toLowerCase());
  if(!payment)throw new Error("ProfitTransferred event to the configured recipient is missing");
  const profitToken=asAddress(payment.topics[1]), paid=uint(words(payment.data,1)[0]);
  const underlyingSelector=keccak256("underlying()").slice(0,10);
  const underlyingResult=await rpc(rpcUrl,"eth_call",[{to:debtMarket,data:underlyingSelector},"0x"+block.toString(16)]);
  if(!underlyingResult||underlyingResult==="0x"||asAddress(underlyingResult)!==profitToken)throw new Error("Profit token does not match the debt market underlying at the trade block");
  if(paid!==profitBeforeGas)throw new Error("Profit event and recipient transfer amount do not reconcile");
  const tokenTransfers=(receipt.logs||[]).filter(l=>String(l.address).toLowerCase()===profitToken&&l.topics?.[0]===transferTopic&&l.topics.length===3);
  const actualTransfer=tokenTransfers.find(l=>asAddress(l.topics[1])===exec&&asAddress(l.topics[2])===String(claim.profitRecipient||"").toLowerCase()&&uint(words(l.data,1)[0])===paid);
  if(!actualTransfer)throw new Error("ERC-20 Transfer log does not independently confirm the profit payment");
  const gasUsed=BigInt(receipt.gasUsed), gasPrice=BigInt(receipt.effectiveGasPrice||tx.gasPrice||"0");
  if(gasUsed<=0n||gasPrice<=0n)throw new Error("Actual gas expenditure is unavailable");
  const gasCostWei=gasUsed*gasPrice;
  const blockData=await rpc(rpcUrl,"eth_getBlockByNumber",[receipt.blockNumber,false]);
  if(!blockData?.timestamp)throw new Error("Trade block timestamp is unavailable");
  const gasCostRaw=await calculateGasCostInProfitToken({
    rpcUrl,profitToken,gasCostWei,blockNumber:block,blockTimestamp:BigInt(blockData.timestamp),
    bnbUsdFeed,profitTokenUsdFeeds,maxOracleAgeSeconds
  });
  const netProfitRaw=paid-gasCostRaw;
  if(netProfitRaw<=0n)throw new Error("Realized net profit is not positive after actual BNB gas cost");
  return Object.freeze({chainId:56,txHash:txHash.toLowerCase(),blockNumber:Number(block),confirmations:Number(head-block+1n),executor:exec,caller:caller.toLowerCase(),borrower,debtMarket,collateralMarket,profitToken,profitRecipient:String(claim.profitRecipient).toLowerCase(),grossProfitRaw:paid.toString(),gasUsed:gasUsed.toString(),effectiveGasPriceWei:gasPrice.toString(),gasCostRaw:gasCostRaw.toString(),netProfitRaw:netProfitRaw.toString(),tradeStatus:"confirmed"});
}
