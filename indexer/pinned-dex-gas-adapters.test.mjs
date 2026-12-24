import test from "node:test";
import assert from "node:assert/strict";
import { quoteV2ExactInputAtBlock, estimateTransactionGasAtBlock, simulateTransactionAtBlock } from "./pinned-dex-gas-adapters.js";

const blockTag = "0x123456";
const router = "0x1111111111111111111111111111111111111111";
const tokenA = "0x2222222222222222222222222222222222222222";
const tokenB = "0x3333333333333333333333333333333333333333";
const from = "0x4444444444444444444444444444444444444444";
const to = "0x5555555555555555555555555555555555555555";
const word = n => BigInt(n).toString(16).padStart(64, "0");
const array = (...values) => "0x" + word(32) + word(values.length) + values.map(word).join("");

test("quotes exact-input V2 route at one fixed BNB block and applies slippage to min output", async () => {
  const calls = [];
  const rpc = async (method, params) => {
    calls.push({method, params});
    if (method === "eth_chainId") return "0x38";
    if (method === "eth_getCode") return "0x6000";
    if (method === "eth_call") return array(1000n, 1900n);
    throw new Error("unexpected RPC method " + method);
  };
  const result = await quoteV2ExactInputAtBlock({
    rpc, router, allowedRouters: [router], path: [tokenA, tokenB],
    amountInRaw: "1000", blockTag, slippageBps: 100
  });
  assert.equal(result.status, "verified");
  assert.equal(result.amountInRaw, "1000");
  assert.equal(result.quotedOutputRaw, "1900");
  assert.equal(result.amountOutMinRaw, "1881");
  assert.equal(result.feesIncluded, true);
  assert.ok(calls.filter(c => c.method === "eth_getCode" || c.method === "eth_call").every(c => c.params.at(-1) === blockTag));
});

test("rejects routers outside explicit allowlist before quote RPC", async () => {
  let calls = 0;
  const rpc = async () => { calls++; return "0x38"; };
  await assert.rejects(quoteV2ExactInputAtBlock({
    rpc, router, allowedRouters: [], path: [tokenA, tokenB],
    amountInRaw: "1", blockTag
  }), /allowlist/);
  assert.equal(calls, 0);
});

test("rejects wrong chain, repeated path token and excessive slippage", async () => {
  const rpc = async method => method === "eth_chainId" ? "0x1" : "0x6000";
  await assert.rejects(quoteV2ExactInputAtBlock({
    rpc, router, allowedRouters: [router], path: [tokenA, tokenB],
    amountInRaw: "1", blockTag
  }), /BNB Chain 56/);
  await assert.rejects(quoteV2ExactInputAtBlock({
    rpc, router, allowedRouters: [router], path: [tokenA, tokenA],
    amountInRaw: "1", blockTag
  }), /repeated token/);
  await assert.rejects(quoteV2ExactInputAtBlock({
    rpc, router, allowedRouters: [router], path: [tokenA, tokenB],
    amountInRaw: "1", blockTag, slippageBps: 2001
  }), /Slippage/);
});

test("estimates exact transaction gas at pinned block with explicit fee cap and native price", async () => {
  const calls = [];
  const rpc = async (method, params) => {
    calls.push({method, params});
    if (method === "eth_chainId") return "0x38";
    if (method === "eth_estimateGas") return "0x186a0";
    throw new Error("unexpected RPC method " + method);
  };
  const result = await estimateTransactionGasAtBlock({
    rpc, transaction: {from, to, data: "0x1234", value: "0"},
    blockTag, maxFeePerGasWei: "3000000000", gasBufferBps: 12000,
    nativePriceSnapshot: {status: "verified", chainId: 56, blockTag, asset: tokenA, priceUsdWad: "600000000000000000000"}
  });
  assert.equal(result.gasEstimate, "100000");
  assert.equal(result.gasLimit, "120000");
  assert.equal(result.maxFeePerGasWei, "3000000000");
  assert.equal(calls.find(c => c.method === "eth_estimateGas").params[1], blockTag);
});

test("fails closed when RPC rejects block-pinned gas estimate or native price is stale", async () => {
  const rpc = async method => {
    if (method === "eth_chainId") return "0x38";
    throw new Error("historical estimate unsupported");
  };
  const input = {
    rpc, transaction: {from, to, data: "0x"},
    blockTag, maxFeePerGasWei: "1",
    nativePriceSnapshot: {status: "verified", chainId: 56, blockTag, asset: tokenA, priceUsdWad: "1"}
  };
  await assert.rejects(estimateTransactionGasAtBlock(input), /historical estimate unsupported/);
  await assert.rejects(estimateTransactionGasAtBlock({
    ...input, nativePriceSnapshot: {...input.nativePriceSnapshot, blockTag: "0x123"}
  }), /same block/);
});


test("accepts native BNB as the gas asset without mislabeling it as WBNB", async () => {
  const rpc = async method => {
    if (method === "eth_chainId") return "0x38";
    if (method === "eth_estimateGas") return "0x5208";
    throw new Error("unexpected RPC method " + method);
  };
  const result = await estimateTransactionGasAtBlock({
    rpc, transaction: {from, to, data: "0x"},
    blockTag, maxFeePerGasWei: "1000000000",
    nativePriceSnapshot: {
      status: "verified", chainId: 56, blockTag,
      asset: "native:BNB", priceUsdWad: "600000000000000000000"
    }
  });
  assert.equal(result.nativeAsset, "native:BNB");
});


test("simulates exact executor calldata at the pinned block without signing or submitting", async () => {
  const calls = [];
  const transaction = {from, to, data: "0x12345678", value: "0"};
  const rpc = async (method, params) => {
    calls.push({method, params});
    if (method === "eth_chainId") return "0x38";
    if (method === "eth_call") return "0x";
    throw new Error("unexpected RPC method " + method);
  };
  const result = await simulateTransactionAtBlock({
    rpc, transaction, blockTag, maxFeePerGasWei: "3000000000", maxGasLimit: "900000"
  });
  assert.equal(result.status, "simulated_success");
  assert.equal(result.signed, false);
  assert.equal(result.submitted, false);
  const call = calls.find(c => c.method === "eth_call");
  assert.equal(call.params[1], blockTag);
  assert.equal(call.params[0].from, from);
  assert.equal(call.params[0].to, to);
  assert.equal(call.params[0].data, transaction.data);
  assert.equal(BigInt(call.params[0].gas), 900000n);
  assert.equal(BigInt(call.params[0].gasPrice), 3000000000n);
});

test("fails closed when exact transaction simulation reverts or is not on BNB", async () => {
  const base = {transaction: {from, to, data: "0x"}, blockTag, maxFeePerGasWei: "1", maxGasLimit: "100000"};
  await assert.rejects(simulateTransactionAtBlock({
    ...base, rpc: async method => { if (method === "eth_chainId") return "0x38"; throw new Error("execution reverted: insufficient profit"); }
  }), /insufficient profit/);
  await assert.rejects(simulateTransactionAtBlock({
    ...base, rpc: async () => "0x1"
  }), /BNB Chain 56/);
});
