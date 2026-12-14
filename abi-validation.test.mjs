import { venusKeccak256Hex } from "./indexer/keccak256.js";
import test from "node:test";
import assert from "node:assert/strict";
import { decodeUint256 } from "./abi-validation.js";

test("decodes exactly one 32-byte uint256 ABI word", () => {
  assert.equal(decodeUint256("0x" + "0".repeat(63) + "a"), 10n);
});

test("decodes the observed 96-byte Venus getCash response from its first word only", () => {
  const cashWord = "0".repeat(44) + "204e150f7c222275b161";
  const observed = "0x" + cashWord + "0".repeat(128);
  assert.equal(decodeUint256(observed), BigInt("0x" + cashWord));
});

test("accepts a one-word uint256 and harmless zero-padded trailing ABI words", () => {
  const first = "0".repeat(62) + "0a";
  assert.equal(decodeUint256("0x" + first + "0".repeat(128)), 10n);
});

test("rejects empty, short, malformed and non-zero trailing ABI words", () => {
  for (const value of [
    "0x",
    "0x12",
    "0x" + "a".repeat(128),
    "0x" + "g".repeat(64),
    "0x" + "0".repeat(64) + "1".repeat(64)
  ]) {
    assert.throws(() => decodeUint256(value));
  }
});


test("derives canonical Venus VToken read selectors from ABI signatures", () => {
  const toHex = value => "0x" + Array.from(new TextEncoder().encode(value), byte =>
    byte.toString(16).padStart(2, "0")
  ).join("");
  assert.equal(venusKeccak256Hex(toHex("getCash()")).slice(0, 10), "0x3b1d21a2");
  assert.equal(venusKeccak256Hex(toHex("totalBorrows()")).slice(0, 10), "0x47bd3718");
  assert.equal(venusKeccak256Hex(toHex("totalReserves()")).slice(0, 10), "0x8f840ddd");
  assert.equal(venusKeccak256Hex(toHex("totalSupply()")).slice(0, 10), "0x18160ddd");
});
