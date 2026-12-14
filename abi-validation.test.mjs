import { venusKeccak256Hex } from "./indexer/keccak256.js";
import test from "node:test";
import assert from "node:assert/strict";
import { decodeUint256 } from "./abi-validation.js";

test("decodes exactly one 32-byte uint256 ABI word", () => {
  assert.equal(decodeUint256("0x" + "0".repeat(63) + "a"), 10n);
});

test("rejects empty, short, malformed and multi-word return payloads", () => {
  for (const value of ["0x", "0x12", "0x" + "a".repeat(128), "0x" + "g".repeat(64)]) {
    assert.throws(() => decodeUint256(value), /Invalid uint256 ABI word length/);
  }
});


test("derives canonical Venus VToken read selectors from ABI signatures", () => {
  const toHex = value => "0x" + Array.from(new TextEncoder().encode(value), byte =>
    byte.toString(16).padStart(2, "0")
  ).join("");
  assert.equal(venusKeccak256Hex(toHex("getCash()")).slice(0, 10), "0x3b1d21a2");
  assert.equal(venusKeccak256Hex(toHex("totalBorrows()")).slice(0, 10), "0x47bd3718");
  assert.equal(venusKeccak256Hex(toHex("totalReserves()")).slice(0, 10), "0x173b9904");
  assert.equal(venusKeccak256Hex(toHex("totalSupply()")).slice(0, 10), "0x18160ddd");
});
