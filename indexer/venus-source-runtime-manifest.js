import { fingerprintRuntimeCode } from "./venus-runtime-fingerprint.js";

export function inspectVenusArtifactRuntime({ artifact, expected, immutableRuntime = false }) {
  if (!artifact || typeof artifact !== "object") throw new Error("A deployment artifact object is required");
  if (!expected || typeof expected !== "object") throw new Error("Expected live runtime metadata is required");
  if (typeof artifact.address !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(artifact.address)) {
    throw new Error("Artifact address is missing or malformed");
  }
  if (typeof artifact.deployedBytecode !== "string") throw new Error("Artifact deployedBytecode is missing");
  if (typeof artifact.metadata !== "string") throw new Error("Artifact compiler metadata is missing");

  const metadata = JSON.parse(artifact.metadata);
  const fingerprint = fingerprintRuntimeCode(artifact.deployedBytecode);
  const addressMatches = !expected.address || artifact.address.toLowerCase() === expected.address.toLowerCase();
  const byteLengthMatches = expected.codeBytes === undefined || fingerprint.codeBytes === expected.codeBytes;
  const hashAvailable = typeof expected.keccak256 === "string" && expected.keccak256.length > 0;
  const hashMatches = !hashAvailable || fingerprint.keccak256 === expected.keccak256.toLowerCase();
  const hasLiveFingerprint = hashAvailable;
  const matches = addressMatches && byteLengthMatches && hashMatches;
  const immutableLinkingRequired = Boolean(
    immutableRuntime && hasLiveFingerprint && addressMatches && byteLengthMatches && !hashMatches
  );
  const status = !hasLiveFingerprint
    ? (addressMatches && byteLengthMatches ? "awaiting_live_fingerprint" : "artifact_runtime_mismatch")
    : (matches
      ? "artifact_runtime_match"
      : (immutableLinkingRequired ? "artifact_runtime_immutable_linking_required" : "artifact_runtime_mismatch"));

  return {
    status,
    immutableRuntime: Boolean(immutableRuntime),
    immutableLinkingRequired,
    artifactAddress: artifact.address.toLowerCase(),
    artifactCodeBytes: fingerprint.codeBytes,
    artifactKeccak256: fingerprint.keccak256,
    expectedAddress: expected.address?.toLowerCase() ?? null,
    expectedCodeBytes: expected.codeBytes ?? null,
    expectedKeccak256: expected.keccak256?.toLowerCase() ?? null,
    addressMatches,
    byteLengthMatches,
    hashAvailable,
    hashMatches,
    compilerVersion: metadata.compiler?.version ?? null,
    compilationTarget: metadata.settings?.compilationTarget ?? null,
    optimizer: metadata.settings?.optimizer ?? null,
    evmVersion: metadata.settings?.evmVersion ?? null,
    metadataBytecodeHash: metadata.settings?.metadata?.bytecodeHash ?? null,
    metadataUseLiteralContent: metadata.settings?.metadata?.useLiteralContent ?? null
  };
}
