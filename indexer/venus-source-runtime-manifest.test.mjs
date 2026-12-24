import test from "node:test";
import assert from "node:assert/strict";
import { fingerprintRuntimeCode } from "./venus-runtime-fingerprint.js";
import { inspectVenusArtifactRuntime } from "./venus-source-runtime-manifest.js";

const metadata = JSON.stringify({
  compiler: { version: "0.8.25+commit.b61c2a91" },
  settings: {
    compilationTarget: { "contracts/Example.sol": "Example" },
    optimizer: { enabled: true, runs: 200 },
    evmVersion: "cancun",
    metadata: { bytecodeHash: "ipfs", useLiteralContent: true }
  }
});
const artifact = {
  address: "0x1111111111111111111111111111111111111111",
  deployedBytecode: "0x6000600055",
  metadata
};
const fingerprint = fingerprintRuntimeCode(artifact.deployedBytecode);

test("official artifact is matched only when address, byte length and Keccak all match", () => {
  const result = inspectVenusArtifactRuntime({
    artifact,
    expected: {
      address: artifact.address,
      codeBytes: fingerprint.codeBytes,
      keccak256: fingerprint.keccak256
    }
  });
  assert.equal(result.status, "artifact_runtime_match");
  assert.equal(result.hashMatches, true);
  assert.equal(result.compilerVersion, "0.8.25+commit.b61c2a91");
});

test("artifact with a different live Keccak hash remains blocked", () => {
  const result = inspectVenusArtifactRuntime({
    artifact,
    expected: {
      address: artifact.address,
      codeBytes: fingerprint.codeBytes,
      keccak256: "0x" + "0".repeat(64)
    }
  });
  assert.equal(result.status, "artifact_runtime_mismatch");
  assert.equal(result.hashMatches, false);
});

test("immutable-bearing artifact hash mismatch stays unresolved until immutable slots are linked", () => {
  const result = inspectVenusArtifactRuntime({
    artifact: { ...artifact, args: ["0x2222222222222222222222222222222222222222"] },
    expected: {
      address: artifact.address,
      codeBytes: fingerprint.codeBytes,
      keccak256: "0x" + "0".repeat(64)
    },
    immutableRuntime: true
  });
  assert.equal(result.status, "artifact_runtime_immutable_linking_required");
  assert.equal(result.hashMatches, false);
  assert.equal(result.immutableLinkingRequired, true);
});

test("artifact without a captured live hash is not called verified", () => {
  const result = inspectVenusArtifactRuntime({
    artifact,
    expected: { address: artifact.address, codeBytes: fingerprint.codeBytes }
  });
  assert.equal(result.status, "awaiting_live_fingerprint");
  assert.equal(result.hashAvailable, false);
});

test("malformed compiler metadata is rejected", () => {
  assert.throws(() => inspectVenusArtifactRuntime({
    artifact: { ...artifact, metadata: "not-json" },
    expected: {}
  }));
});
