import test from "node:test";
import assert from "node:assert/strict";
import { readAccruedBorrowBalance, calculateConservativeRepayAmount } from "./venus-accrued-borrow-reader.mjs";

const market = "0xfd5840cd36d94d7229439859c0112a4185bc0255";
const borrower = "0xd15a9a3a1b833552d57b5e11e963bdf1ecabe084";
const blockTag = "0x8542f5c";

test("uses borrowBalanceCurrent through eth_call pinned to the requested block", async () => {
  let request;
  const value = 205288696848616944n;
  const result = await readAccruedBorrowBalance({
    market, borrower, blockTag, selector: signature => { assert.equal(signature, "borrowBalanceCurrent(address)"); return "0x12345678"; },
    rpc: async (method, params) => { request = { method, params }; return "0x" + value.toString(16).padStart(64, "0"); }
  });
  assert.equal(result, value);
  assert.equal(request.method, "eth_call");
  assert.equal(request.params[0].to, market);
  assert.equal(request.params[0].data, "0x12345678" + borrower.slice(2).toLowerCase().padStart(64, "0"));
  assert.equal(request.params[1], blockTag);
});

test("rejects invalid identities and non-fixed block tags", async () => {
  const common = { rpc: async () => "0x" + "0".repeat(64), selector: () => "0x12345678", market, borrower, blockTag };
  await assert.rejects(() => readAccruedBorrowBalance({ ...common, borrower: "0x1234" }), /Invalid VToken/);
  await assert.rejects(() => readAccruedBorrowBalance({ ...common, blockTag: "latest" }), /fixed blockTag/);
});

test("rejects malformed ABI return data and propagates RPC failures", async () => {
  const common = { market, borrower, blockTag, selector: () => "0x12345678" };
  await assert.rejects(() => readAccruedBorrowBalance({ ...common, rpc: async () => "0x" }), /Malformed/);
  await assert.rejects(() => readAccruedBorrowBalance({ ...common, rpc: async () => { throw new Error("RPC unavailable"); } }), /RPC unavailable/);
});

test("caps close-factor repayment to the lower same-block stored/accrued debt", () => {
  assert.equal(calculateConservativeRepayAmount({ storedBorrowRaw: "100", accruedBorrowRaw: "105", closeFactorMantissa: "500000000000000000" }), 50n);
  assert.equal(calculateConservativeRepayAmount({ storedBorrowRaw: "110", accruedBorrowRaw: "105", closeFactorMantissa: "500000000000000000" }), 52n);
  assert.equal(calculateConservativeRepayAmount({ storedBorrowRaw: "0", accruedBorrowRaw: "0", closeFactorMantissa: "500000000000000000" }), 0n);
});

test("rejects invalid conservative repayment inputs", () => {
  assert.throws(() => calculateConservativeRepayAmount({ storedBorrowRaw: "-1", accruedBorrowRaw: "5", closeFactorMantissa: "1" }), /valid bounds/);
  assert.throws(() => calculateConservativeRepayAmount({ storedBorrowRaw: "5", accruedBorrowRaw: "5", closeFactorMantissa: "1000000000000000001" }), /valid bounds/);
  assert.throws(() => calculateConservativeRepayAmount({ storedBorrowRaw: "x", accruedBorrowRaw: "5", closeFactorMantissa: "1" }), /integers/);
});
