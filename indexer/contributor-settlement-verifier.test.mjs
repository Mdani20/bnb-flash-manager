import test from "node:test";
import assert from "node:assert/strict";
import { keccak256, verifyRealizedContributorTrade } from "./contributor-settlement-verifier.mjs";

const addr = n => "0x" + n.repeat(40);
const topicAddress = a => "0x" + a.slice(2).toLowerCase().padStart(64,"0");
const word = n => BigInt(n).toString(16).padStart(64,"0");
const exec = addr("a"), caller = addr("b"), borrower = addr("1");
const debtMarket = addr("2"), collateralMarket = addr("3"), recipient = addr("4");
const token = "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c";
const txHash = "0x" + "9".repeat(64);
const runtimeHash = "0x" + "8".repeat(64);

test("Keccak uses Ethereum Keccak-256, not NIST SHA3", () => {
  assert.equal(keccak256("Transfer(address,address,uint256)"),
    "0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef");
});

test("receipt verification reconciles executor events, ERC20 transfer, confirmations and actual gas", async () => {
  const flashTopic = keccak256("FlashLiquidationCompleted(address,address,address,uint256,uint256,uint256,uint256,uint256,uint256)");
  const paidTopic = keccak256("ProfitTransferred(address,address,uint256)");
  const transferTopic = keccak256("Transfer(address,address,uint256)");
  const paid = 1000000000000000000n;
  const receipt = {
    status:"0x1", blockNumber:"0x64", gasUsed:"0x5208", effectiveGasPrice:"0xb2d05e00",
    logs:[
      {address:exec,topics:[flashTopic,topicAddress(borrower),topicAddress(debtMarket),topicAddress(collateralMarket)],
       data:"0x"+[100n,2n,3n,4n,5n,paid].map(word).join("")},
      {address:exec,topics:[paidTopic,topicAddress(token),topicAddress(recipient)],data:"0x"+word(paid)},
      {address:token,topics:[transferTopic,topicAddress(exec),topicAddress(recipient)],data:"0x"+word(paid)}
    ]
  };
  const tx={to:exec,from:caller,gasPrice:"0xb2d05e00"};
  const originalFetch=globalThis.fetch;
  globalThis.fetch=async (_url,options)=>{
    const req=JSON.parse(options.body); let result;
    if(req.method==="eth_getTransactionReceipt")result=receipt;
    else if(req.method==="eth_getTransactionByHash")result=tx;
    else if(req.method==="eth_chainId")result="0x38";
    else if(req.method==="eth_blockNumber")result="0x78";
    else if(req.method==="eth_getCode")result="0x6000";
    else if(req.method==="web3_sha3")result=runtimeHash;
    else if(req.method==="eth_call")result=topicAddress(token);
    else if(req.method==="eth_getBlockByNumber")result={timestamp:"0x6553f100"};
    else throw new Error("unexpected rpc method "+req.method);
    return new Response(JSON.stringify({jsonrpc:"2.0",id:1,result}),{status:200,headers:{"content-type":"application/json"}});
  };
  try {
    const verified=await verifyRealizedContributorTrade({
      rpcUrl:"https://rpc.example",txHash,executor:exec,caller,expectedRuntimeCodeHash:runtimeHash,
      claim:{borrower,debtMarket,collateralMarket,profitRecipient:recipient},minConfirmations:12
    });
    assert.equal(verified.confirmations,21);
    assert.equal(verified.grossProfitRaw,paid.toString());
    assert.equal(verified.gasCostRaw,"63000000000000");
    assert.equal(verified.netProfitRaw,"999937000000000000");
  } finally { globalThis.fetch=originalFetch; }
});

test("receipt verification rejects transactions without the executor completion event", async () => {
  const originalFetch=globalThis.fetch;
  const dummy=addr("5");
  globalThis.fetch=async (_url,options)=>{
    const req=JSON.parse(options.body); let result;
    if(req.method==="eth_getTransactionReceipt")result={status:"0x1",blockNumber:"0x64",gasUsed:"0x5208",effectiveGasPrice:"0x1",logs:[]};
    else if(req.method==="eth_getTransactionByHash")result={to:exec,from:caller};
    else if(req.method==="eth_chainId")result="0x38";
    else if(req.method==="eth_blockNumber")result="0x78";
    else if(req.method==="eth_getCode")result="0x6000";
    else if(req.method==="web3_sha3")result=runtimeHash;
    return new Response(JSON.stringify({jsonrpc:"2.0",id:1,result}),{status:200});
  };
  try {
    await assert.rejects(verifyRealizedContributorTrade({
      rpcUrl:"https://rpc.example",txHash,executor:exec,caller,expectedRuntimeCodeHash:runtimeHash,
      claim:{borrower,debtMarket,collateralMarket,profitRecipient:recipient},minConfirmations:12
    }),/completion event is missing/);
  } finally { globalThis.fetch=originalFetch; }
});
