import test from "node:test";
import assert from "node:assert/strict";
import { verifyCoreLiquidationPermission } from "./venus-market-inspector.js";
import { venusLiquidatorSelector } from "./venus-liquidator-verifier.js";

const borrower="0x1111111111111111111111111111111111111111";
const debt="0x2222222222222222222222222222222222222222";
const collateral="0x3333333333333333333333333333333333333333";
const liquidator="0x4444444444444444444444444444444444444444";
const unitroller="0x5555555555555555555555555555555555555555";
const facet="0x6666666666666666666666666666666666666666";
const blockTag="0x123456";
const policySelector=venusLiquidatorSelector("liquidateBorrowAllowed(address,address,address,address,uint256)");

function word(value) { return BigInt(value).toString(16).padStart(64,"0"); }
function makeRpc(errorCode, { routed=true }={}) {
  const calls=[];
  const rpc=async (method,params)=>{
    calls.push({method,params});
    if(method==="eth_chainId") return "0x38";
    if(method==="eth_getCode") return "0x6000";
    if(method==="eth_call") {
      const data=params[0].data;
      if(data.startsWith("0xcdffacc6")) return "0x"+(routed ? word(facet) : word(0));
      if(data.startsWith(policySelector)) return "0x"+word(errorCode);
    }
    throw new Error("Unexpected RPC call "+method);
  };
  return {rpc,calls};
}

test("reports allowed only for zero exact Venus policy error code", async()=>{
  const {rpc,calls}=makeRpc(0);
  const result=await verifyCoreLiquidationPermission({
    rpc,borrower,borrowedMarket:debt,collateralMarket:collateral,
    liquidator,repayAmountRaw:"12345",blockTag,unitroller
  });
  assert.equal(result.status,"verified");
  assert.equal(result.allowed,true);
  assert.equal(result.errorCode,"0");
  assert.equal(result.blockTag,blockTag);
  const policyCall=calls.find(x=>x.method==="eth_call" && x.params[0].data.startsWith(policySelector));
  assert.ok(policyCall);
  assert.equal(policyCall.params[1],blockTag);
  assert.equal(policyCall.params[0].data.slice(policySelector.length),[
    borrower,debt,collateral,liquidator
  ].map(a=>a.slice(2).toLowerCase().padStart(64,"0")).join("")+word(12345));
});

test("reports protocol rejection when Venus returns a nonzero policy code",async()=>{
  const {rpc}=makeRpc(3);
  const result=await verifyCoreLiquidationPermission({
    rpc,borrower,borrowedMarket:debt,collateralMarket:collateral,
    liquidator,repayAmountRaw:"12345",blockTag,unitroller
  });
  assert.equal(result.allowed,false);
  assert.equal(result.errorCode,"3");
});

test("fails closed when the exact policy selector is not routed",async()=>{
  const {rpc}=makeRpc(0,{routed:false});
  const result=await verifyCoreLiquidationPermission({
    rpc,borrower,borrowedMarket:debt,collateralMarket:collateral,
    liquidator,repayAmountRaw:"12345",blockTag,unitroller
  });
  assert.equal(result.status,"selector_unavailable");
  assert.equal(result.allowed,null);
});

test("rejects zero repay amounts",async()=>{
  const {rpc}=makeRpc(0);
  await assert.rejects(()=>verifyCoreLiquidationPermission({
    rpc,borrower,borrowedMarket:debt,collateralMarket:collateral,
    liquidator,repayAmountRaw:"0",blockTag,unitroller
  }),/Repay amount must be positive/);
});
