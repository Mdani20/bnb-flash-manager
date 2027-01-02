import test from "node:test";
import assert from "node:assert/strict";
import { normalizeVenusForkCandidate } from "./venus-fork-candidate-manifest.mjs";

const A = "0x0000000000000000000000000000000000000001";
const B = "0x0000000000000000000000000000000000000002";
const C = "0x0000000000000000000000000000000000000003";
const D = "0x0000000000000000000000000000000000000004";
const E = "0x0000000000000000000000000000000000000005";

function manifest(overrides = {}, candidateOverrides = {}) {
  return {
    chainId: 56,
    status: "live_fork_inputs_prepared_not_actionable",
    actionReady: false,
    evaluatedAtBlock: 123456,
    candidates: [{
      borrower: A, debtMarket: B, debtUnderlying: C,
      collateralMarket: D, collateralUnderlying: E,
      repayAmountRaw: "1000", amountOutMinRaw: "1100",
      swapPath: [E, C], evaluatedAtBlock: 123456,
      ...candidateOverrides
    }],
    ...overrides
  };
}

test("normalizes a generic candidate and preserves exact pinned inputs", () => {
  const result = normalizeVenusForkCandidate(manifest());
  assert.equal(result.chainId, 56);
  assert.equal(result.evaluatedAtBlock, 123456);
  assert.equal(result.borrower, A);
  assert.equal(result.repayAmountRaw, "1000");
  assert.deepEqual(result.swapPath, [E, C]);
  assert.equal(result.actionReady, false);
  assert.equal(result.localOnly, true);
});

test("supports a multi-hop route with arbitrary ERC-20 addresses", () => {
  const result = normalizeVenusForkCandidate(manifest({}, { swapPath: [E, A, B, C] }));
  assert.deepEqual(result.swapPath, [E, A, B, C]);
});

test("selects one candidate by borrower when manifest has several", () => {
  const second = { ...manifest().candidates[0], borrower: "0x0000000000000000000000000000000000000006" };
  const input = manifest({ candidates: [manifest().candidates[0], second] });
  assert.equal(normalizeVenusForkCandidate(input, { borrower: second.borrower }).borrower, second.borrower);
});

test("requires explicit selection when multiple candidates exist", () => {
  const input = manifest({ candidates: [...manifest().candidates, { ...manifest().candidates[0], borrower: D }] });
  assert.throws(() => normalizeVenusForkCandidate(input), /explicit borrower or index/);
});

test("rejects a manifest that could be interpreted as actionable", () => {
  assert.throws(() => normalizeVenusForkCandidate(manifest({ actionReady: true })), /actionReady=false/);
});

test("rejects a non-BNB chain manifest", () => {
  assert.throws(() => normalizeVenusForkCandidate(manifest({ chainId: 1 })), /chainId 56/);
});

test("rejects invalid addresses", () => {
  assert.throws(() => normalizeVenusForkCandidate(manifest({}, { debtMarket: "not-an-address" })), /debtMarket/);
});

test("rejects zero or malformed repayment and minimum output", () => {
  assert.throws(() => normalizeVenusForkCandidate(manifest({}, { repayAmountRaw: "0" })), /repayAmountRaw/);
  assert.throws(() => normalizeVenusForkCandidate(manifest({}, { amountOutMinRaw: "bad" })), /amountOutMinRaw/);
});

test("rejects routes with incorrect endpoints or duplicate tokens", () => {
  assert.throws(() => normalizeVenusForkCandidate(manifest({}, { swapPath: [C, E] })), /endpoints/);
  assert.throws(() => normalizeVenusForkCandidate(manifest({}, { swapPath: [E, A, E, C] })), /repeated tokens/);
});

test("rejects invalid block pins and out-of-range selectors", () => {
  assert.throws(() => normalizeVenusForkCandidate(manifest({}, { evaluatedAtBlock: 0 })), /evaluatedAtBlock/);
  assert.throws(() => normalizeVenusForkCandidate(manifest(), { index: 4 }), /out of range/);
});
