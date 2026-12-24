import test from "node:test";
import assert from "node:assert/strict";
import { fingerprintRuntimeCode, decodeRuntimeAddress, decodeFacetAddressResult } from "./venus-runtime-fingerprint.js";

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

test("decodes Venus Diamond facetAddress struct address and selector position", () => {
  const addressWord = "0x" + "0".repeat(24) + "ac54a4d148690b7fda22b1d29c4439acbf668fb2";
  const positionWord = "0".repeat(63) + "7";
  assert.deepEqual(decodeFacetAddressResult(addressWord + positionWord), {
    facetAddress: "0xac54a4d148690b7fda22b1d29c4439acbf668fb2",
    selectorPosition: "7"
  });
  assert.throws(() => decodeFacetAddressResult("0x" + "0".repeat(64)));
});
