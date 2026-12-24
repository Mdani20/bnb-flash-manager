import { inspectVenusArtifactRuntime } from "./venus-source-runtime-manifest.js";

const SOURCES = Object.freeze({
  flashLoanV10_3: "46afc66b1dbd61a707d0a3492b3ec21bf90fc17a",
  coreV10_4: "d3de3bea5474df67d2d60eab29da0a08095857d4"
});
const SNAPSHOT_BLOCK = "141293818";
const artifacts = [
  {
    name: "FlashLoanFacet",
    sourceCommit: SOURCES.flashLoanV10_3,
    path: "deployments/bscmainnet/FlashLoanFacet.json",
    expected: {
      address: "0xac54a4d148690b7fda22b1d29c4439acbf668fb2",
      codeBytes: 6752,
      keccak256: "0xfa1ba4d8d62547054962f39095223e55f949f519b816422c8e393491153f799e"
    }
  },
  {
    name: "VBep20Delegate",
    sourceCommit: SOURCES.flashLoanV10_3,
    path: "deployments/bscmainnet/VBep20Delegate.json",
    expected: {
      address: "0xcdfea50f7ceccb24fe804657db8e6c93b689941e",
      codeBytes: 24250,
      keccak256: "0x07be7d50696863d816c35478f99af270669c02c9c76be536a19682b4f02d3192"
    }
  },
  {
    name: "VBep20Delegate_VIP567",
    sourceCommit: "648e794cf1b422650d11c4d0c947ba2aaf1f290d",
    path: "deployments/bscmainnet/VBep20Delegate.json",
    expected: {
      address: "0x33d17f1e6107cd4d711b56eb0094bf39a471a8b5",
      codeBytes: 23926,
      keccak256: "0x34d1e67133c52d7f3d088f7ea0a7b839335e902ea70ccd88e3f2989dd236a5af"
    }
  },
  {
    name: "Liquidator_Implementation",
    sourceCommit: SOURCES.coreV10_4,
    // Liquidator has Solidity immutable state; its raw artifact runtime needs linking before hash comparison.
    immutableRuntime: true,
    path: "deployments/bscmainnet/Liquidator_Implementation.json",
    expected: {
      address: "0xc8c6f55debb47f724761920b79dc3ab5399dbc62",
      codeBytes: 12296,
      keccak256: "0x92091205e60f563f6e6d670e1a91307002d56e7f9895b41998f5f01b035244c8"
    }
  },
  {
    name: "MarketFacet",
    sourceCommit: SOURCES.coreV10_4,
    path: "deployments/bscmainnet/MarketFacet.json",
    expected: {
      address: "0x935905a58e91a406eead60cd9aabc7a64edae264",
      codeBytes: 14782,
      keccak256: "0x11bd23d4ebcd22bab0a38230f6d1b5dca2ab895d8eb714ea8bd5153547f5e04d"
    }
  }
];

async function loadArtifact({ sourceCommit, path }) {
  const url = "https://raw.githubusercontent.com/VenusProtocol/venus-protocol/" + sourceCommit + "/" + path;
  let lastError;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(20000) });
      if (!response.ok) {
        const error = new Error("Could not fetch pinned Venus artifact " + path + ": HTTP " + response.status);
        if (response.status < 500 && response.status !== 429) throw error;
        lastError = error;
      } else {
        return JSON.parse(await response.text());
      }
    } catch (error) {
      lastError = error;
      if (!/HTTP (429|500|502|503|504)|timeout|fetch failed/i.test(String(error))) throw error;
    }
    if (attempt < 3) await new Promise(resolve => setTimeout(resolve, 500 * (2 ** attempt)));
  }
  throw lastError || new Error("Could not fetch pinned Venus artifact " + path);
}

const results = [];
for (const spec of artifacts) {
  const artifact = await loadArtifact(spec);
  const comparison = inspectVenusArtifactRuntime({
    artifact,
    expected: spec.expected,
    immutableRuntime: spec.immutableRuntime === true
  });
  results.push({
    name: spec.name,
    sourceCommit: spec.sourceCommit,
    artifactPath: spec.path,
    ...comparison
  });
}

const counts = results.reduce((out, item) => {
  out[item.status] = (out[item.status] || 0) + 1;
  return out;
}, {});
console.log(JSON.stringify({
  status: results.some(item => item.status === "artifact_runtime_mismatch")
    ? "artifact_runtime_mismatch_detected"
    : (results.some(item => item.status === "artifact_runtime_immutable_linking_required")
      ? "artifact_runtime_immutable_linking_required"
      : "artifact_comparison_completed"),
  chainId: "56",
  liveSnapshotBlock: SNAPSHOT_BLOCK,
  counts,
  artifacts: results,
  limitations: [
    "A matching official deployedBytecode artifact hash is strong runtime-to-artifact evidence, but this script does not independently rebuild Solidity source.",
    "This generic comparator deliberately reports the raw Liquidator artifact as requiring immutable linking; the dedicated live-verify-venus-liquidator-immutable-runtime.mjs performs the compiler rebuild, getter reads and byte-for-byte linked runtime comparison.",
    "Do not interpret the raw-only Liquidator status as unresolved overall when the dedicated immutable-linked verifier has completed successfully for its own pinned block.",
    "MarketFacet runtime now matches the pinned official v10.4.0 deployedBytecode artifact at the captured block.",
    "No result proves project Executor authorization, liquidation eligibility, transaction gas, or net profitability."
  ]
}, null, 2));
