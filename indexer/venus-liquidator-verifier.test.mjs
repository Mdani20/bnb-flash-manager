import test from "node:test";
import assert from "node:assert/strict";
import {
  verifyVenusLiquidator,
  VENUS_LIQUIDATOR_ADDRESSES as A,
  VENUS_LIQUIDATOR_EIP1967_IMPLEMENTATION_SLOT as IMPLEMENTATION_SLOT,
  venusLiquidatorSelector as selector,
  venusKeccak256Hex
} from "./venus-liquidator-verifier.js";

const PROXY = A.liquidator.toLowerCase();
const IMPLEMENTATION = "0x1111111111111111111111111111111111111111";
const OWNER = "0x2222222222222222222222222222222222222222";
const ACM = "0x3333333333333333333333333333333333333333";
const BORROWER = "0x4444444444444444444444444444444444444444";
const BOT = "0x5555555555555555555555555555555555555555";
const BLOCK = "0x123456";
const word = value => "0x" + BigInt(value).toString(16).padStart(64, "0");
const addrWord = value => "0x" + value.slice(2).toLowerCase().padStart(64, "0");

function mockRpc({ chainId = "0x38", badImplementation = false, wrongComptroller = false,
  restricted = false, allowlisted = false } = {}) {
  const calls = [];
  const values = new Map([
    [selector("comptroller()"), addrWord(wrongComptroller ? OWNER : A.comptroller)],
    [selector("vBnb()"), addrWord(A.vBnb)],
    [selector("vaiController()"), addrWord(A.vaiController)],
    [selector("wBNB()"), addrWord(A.wBNB)],
    [selector("protocolShareReserve()"), addrWord(A.protocolShareReserveRegistry)],
    [selector("accessControlManager()"), addrWord(ACM)],
    [selector("owner()"), addrWord(OWNER)],
    [selector("treasuryPercentMantissa()"), word(5n * 10n ** 16n)],
    [selector("minLiquidatableVAI()"), word(100n * 10n ** 18n)],
    [selector("forceVAILiquidate()"), word(1)],
    [selector("liquidationRestricted(address)"), word(restricted ? 1 : 0)],
    [selector("allowedLiquidatorsByAccount(address,address)"), word(allowlisted ? 1 : 0)]
  ]);
  const rpc = async (method, params) => {
    calls.push({method,params});
    if (method === "eth_chainId") return chainId;
    if (method === "eth_getCode") return "0x60006000";
    if (method === "eth_getStorageAt") {
      return badImplementation ? "0x" + "0".repeat(64) :
        "0x" + "0".repeat(24) + IMPLEMENTATION.slice(2);
    }
    if (method === "eth_call") {
      const data = params[0].data;
      const sig = data.slice(0,10);
      if (sig === selector("liquidationRestricted(address)")) return values.get(sig);
      if (sig === selector("allowedLiquidatorsByAccount(address,address)")) return values.get(sig);
      if (values.has(sig)) return values.get(sig);
    }
    throw new Error("Unexpected RPC request " + method);
  };
  return {rpc,calls};
}

test("uses Ethereum Keccak-256 selectors, not standardized SHA3-256", () => {
  assert.equal(selector("transfer(address,uint256)"), "0xa9059cbb");
  assert.equal(venusKeccak256Hex("0x"), "0xc5d2460186f7233c927e7db2dcc703c0e500b653ca82273b7bfad8045d85a470");
  assert.equal(selector("liquidateBorrow(address,address,uint256,address)").length, 10);
});

test("verifies EIP-1967 proxy, implementation code and live config at one block", async () => {
  const {rpc,calls}=mockRpc();
  const report=await verifyVenusLiquidator({rpc,blockTag:BLOCK});
  assert.equal(report.status,"verified_liquidator_configuration");
  assert.equal(report.chainId,"56");
  assert.equal(report.proxy,PROXY);
  assert.equal(report.implementation,IMPLEMENTATION);
  assert.equal(report.configuration.comptroller,A.comptroller.toLowerCase());
  assert.equal(report.configuration.treasuryPercentMantissa,(5n*10n**16n).toString());
  assert.equal(report.borrowerRestriction,null);
  assert.ok(calls.filter(x=>x.method==="eth_call").every(x=>x.params[1]===BLOCK));
  assert.ok(calls.every(x=>!["eth_sendRawTransaction","eth_sendTransaction"].includes(x.method)));
  assert.equal(calls.some(x=>x.method==="eth_getStorageAt" && x.params[1]===IMPLEMENTATION_SLOT),true);
});

test("fails closed on wrong chain", async()=>{
  const {rpc}=mockRpc({chainId:"0x1"});
  await assert.rejects(verifyVenusLiquidator({rpc,blockTag:BLOCK}),/Wrong chain/);
});

test("fails closed when EIP-1967 implementation slot is empty", async()=>{
  const {rpc}=mockRpc({badImplementation:true});
  await assert.rejects(verifyVenusLiquidator({rpc,blockTag:BLOCK}),/implementation is zero/);
});

test("fails closed when immutable comptroller does not match BNB Core", async()=>{
  const {rpc}=mockRpc({wrongComptroller:true});
  await assert.rejects(verifyVenusLiquidator({rpc,blockTag:BLOCK}),/Unexpected Liquidator comptroller/);
});

test("checks borrower restriction and allowlist when both accounts are supplied", async()=>{
  const blocked=mockRpc({restricted:true,allowlisted:false});
  const denied=await verifyVenusLiquidator({rpc:blocked.rpc,blockTag:BLOCK,borrower: BORROWER,liquidatorAccount:BOT});
  assert.equal(denied.borrowerRestriction.allowedByThisCheck,false);
  const permitted=mockRpc({restricted:true,allowlisted:true});
  const allowed=await verifyVenusLiquidator({rpc:permitted.rpc,blockTag:BLOCK,borrower: BORROWER,liquidatorAccount:BOT});
  assert.equal(allowed.borrowerRestriction.allowedByThisCheck,true);
});

test("checks borrower restriction without assuming a project Executor address", async()=>{
  const restricted=mockRpc({restricted:true});
  const denied=await verifyVenusLiquidator({rpc:restricted.rpc,blockTag:BLOCK,borrower:BORROWER});
  assert.equal(denied.borrowerRestriction.restricted,true);
  assert.equal(denied.borrowerRestriction.liquidator,null);
  assert.equal(denied.borrowerRestriction.allowlisted,null);
  assert.equal(denied.borrowerRestriction.allowedByThisCheck,null);

  const unrestricted=mockRpc({restricted:false});
  const permitted=await verifyVenusLiquidator({rpc:unrestricted.rpc,blockTag:BLOCK,borrower:BORROWER});
  assert.equal(permitted.borrowerRestriction.restricted,false);
  assert.equal(permitted.borrowerRestriction.allowedByThisCheck,true);
});

test("requires a borrower when a liquidator account is supplied", async()=>{
  const {rpc}=mockRpc();
  await assert.rejects(
    verifyVenusLiquidator({rpc,blockTag:BLOCK,liquidatorAccount:BOT}),
    /A borrower is required/
  );
});
