import test from "node:test";
import assert from "node:assert/strict";
import {
  verifyCoreFlashLoanExecutor,
  verifyExecutorCaller
} from "./venus-market-inspector.js";
import { venusLiquidatorSelector as selector, venusKeccak256Hex } from "./venus-liquidator-verifier.js";

const UNITROLLER = "0xfd36e2c2a6789db23113685031d7f16329158384";
const EXECUTOR = "0x1111111111111111111111111111111111111111";
const CALLER = "0x2222222222222222222222222222222222222222";
const OWNER = "0x3333333333333333333333333333333333333333";
const BLOCK = "0x86a1";
const word = n => BigInt(n).toString(16).padStart(64, "0");
const addressWord = a => a.slice(2).toLowerCase().padStart(64, "0");
const mappingSlot = (address, slot) => venusKeccak256Hex("0x" + addressWord(address) + word(slot));
const boolWord = value => "0x" + word(value ? 1 : 0);
const addressResult = value => "0x" + addressWord(value);

function mockRpc({ authorized = true, paused = false, owner = OWNER, operator = false, executorCode = "0x60006000" } = {}) {
  const calls = [];
  const authKey = mappingSlot(EXECUTOR, 56n);
  const pauseKey = "0x" + "0".repeat(62) + "39";
  const operatorSelector = selector("isOperator(address)");
  const ownerSelector = selector("owner()");
  const facetSelector = selector("facetAddress(bytes4)");
  const executeSelector = selector("executeFlashLoan(address,address,address[],uint256[],bytes)");
  const rpc = async (method, params) => {
    calls.push({ method, params });
    if (method === "eth_chainId") return "0x38";
    if (method === "eth_getCode") {
      const address = params[0].toLowerCase();
      if (address === EXECUTOR.toLowerCase()) return executorCode;
      if (address === UNITROLLER.toLowerCase()) return "0x60006000";
      if (address === "0x4444444444444444444444444444444444444444") return "0x60006000";
      return "0x";
    }
    if (method === "eth_getStorageAt") {
      const key = params[1].toLowerCase();
      if (key === authKey.toLowerCase()) return boolWord(authorized);
      if (key === pauseKey) return boolWord(paused);
      throw new Error("Unexpected storage slot " + key);
    }
    if (method === "eth_call") {
      const data = params[0].data.toLowerCase();
      if (data.startsWith(facetSelector.toLowerCase())) return addressResult("0x4444444444444444444444444444444444444444");
      if (data.startsWith(ownerSelector.toLowerCase())) return addressResult(owner);
      if (data.startsWith(operatorSelector.toLowerCase())) return boolWord(operator);
      throw new Error("Unexpected eth_call selector " + data.slice(0, 10));
    }
    throw new Error("Unexpected RPC method " + method);
  };
  return { rpc, calls };
}

test("executor authorization is checked at the pinned BNB block", async () => {
  const { rpc, calls } = mockRpc({ authorized: true, paused: false });
  const result = await verifyCoreFlashLoanExecutor({ rpc, executor: EXECUTOR, blockTag: BLOCK });
  assert.equal(result.authorized, true);
  assert.equal(result.actionable, true);
  assert.equal(result.blockTag, BLOCK);
  assert.ok(calls.filter(c => c.method === "eth_getCode" || c.method === "eth_getStorageAt").every(c => c.params.at(-1) === BLOCK));
});

test("an executor absent from authorizedFlashLoan fails closed", async () => {
  const { rpc } = mockRpc({ authorized: false });
  const result = await verifyCoreFlashLoanExecutor({ rpc, executor: EXECUTOR, blockTag: BLOCK });
  assert.equal(result.authorized, false);
  assert.equal(result.actionable, false);
});

test("a paused flash-loan facility is never actionable", async () => {
  const { rpc } = mockRpc({ authorized: true, paused: true });
  const result = await verifyCoreFlashLoanExecutor({ rpc, executor: EXECUTOR, blockTag: BLOCK });
  assert.equal(result.authorized, true);
  assert.equal(result.flashLoanPaused, true);
  assert.equal(result.actionable, false);
});

test("executor address without deployed bytecode is rejected", async () => {
  const { rpc } = mockRpc({ executorCode: "0x" });
  await assert.rejects(
    verifyCoreFlashLoanExecutor({ rpc, executor: EXECUTOR, blockTag: BLOCK }),
    /No contract code/
  );
});

test("transaction caller must be owner or enabled operator", async () => {
  const { rpc } = mockRpc({ owner: OWNER, operator: false });
  const result = await verifyExecutorCaller({ rpc, executor: EXECUTOR, caller: CALLER, blockTag: BLOCK });
  assert.equal(result.callerIsOwner, false);
  assert.equal(result.operatorAllowed, false);
  assert.equal(result.authorized, false);
});

test("enabled operator is accepted by the executor caller gate", async () => {
  const { rpc } = mockRpc({ owner: OWNER, operator: true });
  const result = await verifyExecutorCaller({ rpc, executor: EXECUTOR, caller: CALLER, blockTag: BLOCK });
  assert.equal(result.authorized, true);
});

test("wrong chain is rejected before authorization reads", async () => {
  const { rpc, calls } = mockRpc();
  const wrongChainRpc = async (method, params) => method === "eth_chainId" ? "0x1" : rpc(method, params);
  await assert.rejects(
    verifyCoreFlashLoanExecutor({ rpc: wrongChainRpc, executor: EXECUTOR, blockTag: BLOCK }),
    /not BNB Chain 56/
  );
  assert.equal(calls.length, 0);
});
