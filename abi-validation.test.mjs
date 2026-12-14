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
