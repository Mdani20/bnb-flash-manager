import test from "node:test";
import assert from "node:assert/strict";
import { fingerprintRuntimeCode, decodeRuntimeAddress } from "./venus-runtime-fingerprint.js";

test("fingerprints runtime bytecode with Ethereum Keccak-256", () => {
  assert.deepEqual(fingerprintRuntimeCode("0x00"), {
    codeBytes: 1,
    keccak256: "0xbc36789e7a1e281436464229828f817d6612f7b477d66591ff96a9e064bcc98a"
  });
});

test("rejects empty, malformed and odd-length runtime bytecode", () => {
  for (const code of ["0x", "0x0", "not-hex", null]) {
    assert.throws(() => fingerprintRuntimeCode(code));
  }
});

test("decodes a nonzero ABI address and rejects malformed words", () => {
  assert.equal(
    decodeRuntimeAddress("0x" + "0".repeat(24) + "1234567890123456789012345678901234567890"),
    "0x1234567890123456789012345678901234567890"
  );
  assert.throws(() => decodeRuntimeAddress("0x1234"));
  assert.throws(() => decodeRuntimeAddress("0x" + "0".repeat(64)));
});
