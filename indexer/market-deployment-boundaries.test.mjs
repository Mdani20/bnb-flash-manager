import test from "node:test";
import assert from "node:assert/strict";
import {
  MARKET_DEPLOYMENT_BLOCKS,
  MARKET_DEPLOYMENT_VERIFIED_AT_BLOCK,
  getActiveMarkets,
  isMarketContractAddress
} from "./market-deployment-boundaries.js";

const vUSDC = { address: "0xeca88125a5adbe82614ffc12d0db554e2e2867c8", symbol: "vUSDC" };
const vUSDT = { address: "0xfd5840cd36d94d7229439859c0112a4185bc0255", symbol: "vUSDT" };
const vBUSD = { address: "0x95c78222b3d6e262426483d42cfa53685a67ab9d", symbol: "vBUSD" };

test("verified deployment manifest contains 55 unique valid BNB Core markets", () => {
  const entries = Object.entries(MARKET_DEPLOYMENT_BLOCKS);
  assert.equal(entries.length, 55);
  assert.equal(MARKET_DEPLOYMENT_VERIFIED_AT_BLOCK, 140460039);
  assert.equal(new Set(entries.map(([address]) => address)).size, 55);
  for (const [address, block] of entries) {
    assert.match(address, /^0x[0-9a-f]{40}$/);
    assert.ok(Number.isSafeInteger(block) && block >= 0 && block <= MARKET_DEPLOYMENT_VERIFIED_AT_BLOCK);
  }
});

test("only includes markets whose verified deployment block is at or before the scan range", () => {
  assert.deepEqual(getActiveMarkets([vUSDC, vUSDT, vBUSD], 2472673), [vUSDC]);
  assert.deepEqual(getActiveMarkets([vUSDC, vUSDT, vBUSD], 2472804), [vUSDC, vUSDT]);
  assert.deepEqual(getActiveMarkets([vUSDC, vUSDT, vBUSD], 2472859), [vUSDC, vUSDT, vBUSD]);
});

test("fails closed when the Comptroller returns a market without a verified boundary", () => {
  assert.throws(
    () => getActiveMarkets([{ address: "0x3333333333333333333333333333333333333333" }], 3000000),
    /missing 1 current Comptroller markets/
  );
  assert.throws(() => getActiveMarkets([vUSDC], -1), /valid historical block/);
});

test("recognizes vToken contracts so they are never treated as borrower EOAs", () => {
  assert.equal(isMarketContractAddress(vUSDC.address), true);
  assert.equal(isMarketContractAddress(vUSDT.address.toUpperCase().replace("0X", "0x")), true);
  assert.equal(isMarketContractAddress("0x733657b431a35f0283c33de0dd7fd293a8f1a15a"), false);
});
