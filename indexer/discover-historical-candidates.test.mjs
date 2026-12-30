import test from "node:test";
import assert from "node:assert/strict";
import { discoverHistoricalCandidates } from "./discover-historical-candidates.mjs";

const A = "0x1111111111111111111111111111111111111111";
const B = "0x2222222222222222222222222222222222222222";
const C = "0x3333333333333333333333333333333333333333";
const M1 = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const M2 = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

function chunk(market, candidates, complete = true) {
  return { market, complete, candidates };
}

test("ranks historical accounts by distinct markets then completed chunk occurrences", () => {
  const report = discoverHistoricalCandidates({
    chainId: 56,
    pinnedBlock: 123456,
    markets: {
      [M1]: { chunks: [chunk(M1, [A, B]), chunk(M1, [A, C])] },
      [M2]: { chunks: [chunk(M2, [A, B])] }
    }
  }, 3);
  assert.deepEqual(report.selectedCandidates, [A, B, C]);
  assert.equal(report.uniqueCandidateCount, 3);
  assert.equal(report.completeMarketCount, 2);
  assert.equal(report.completeChunkCount, 3);
  assert.deepEqual(report.selectedCandidateEvidence[0], {
    address: A, distinctMarketCount: 2, completedChunkOccurrences: 3
  });
});

test("ignores incomplete chunks, malformed addresses, zero address and mismatched market chunks", () => {
  const report = discoverHistoricalCandidates({
    chainId: 56,
    pinnedBlock: 123456,
    markets: {
      [M1]: {
        chunks: [
          chunk(M1, [A]),
          chunk(M1, [B], false),
          chunk(M2, [C]),
          chunk(M1, ["not-an-address", "0x0000000000000000000000000000000000000000"])
        ]
      }
    }
  });
  assert.deepEqual(report.selectedCandidates, [A]);
  assert.equal(report.completeChunkCount, 2);
  assert.equal(report.uniqueCandidateCount, 1);
});

test("rejects invalid chain checkpoints and unsafe limits", () => {
  assert.throws(() => discoverHistoricalCandidates({ chainId: 1, pinnedBlock: 10, markets: {} }), /BNB Chain/);
  assert.throws(() => discoverHistoricalCandidates({ chainId: 56, pinnedBlock: 10, markets: {} }, 51), /between 1 and 50/);
});

test("keeps top cross-market accounts and deterministically spreads the remaining sample", () => {
  const addresses = Array.from({ length: 30 }, (_, index) =>
    "0x" + (index + 1).toString(16).padStart(40, "0"));
  const report = discoverHistoricalCandidates({
    chainId: 56,
    pinnedBlock: 123456,
    markets: {
      [M1]: { chunks: [chunk(M1, addresses)] }
    }
  }, 5);
  assert.equal(report.selectionStrategy, "top_40_percent_plus_deterministic_rank_spread");
  assert.deepEqual(report.selectedCandidates, [
    addresses[0], addresses[1], addresses[9], addresses[16], addresses[23]
  ]);
  assert.equal(new Set(report.selectedCandidates).size, 5);
  assert.equal(report.allCandidateAddresses.length, 30);
  assert.equal(new Set(report.allCandidateAddresses).size, 30);
  assert.deepEqual(report.allCandidateAddresses, [...report.allCandidateAddresses].sort((a, b) => {
    const indexA = addresses.indexOf(a);
    const indexB = addresses.indexOf(b);
    return indexA - indexB;
  }));
});

test("supports a 45-account bounded sample without exceeding the parser ceiling", () => {
  const addresses = Array.from({ length: 60 }, (_, index) =>
    "0x" + (index + 1).toString(16).padStart(40, "0"));
  const report = discoverHistoricalCandidates({
    chainId: 56,
    pinnedBlock: 123456,
    markets: { [M1]: { chunks: [chunk(M1, addresses)] } }
  }, 45);
  assert.equal(report.selectionLimit, 45);
  assert.equal(report.selectedCandidates.length, 45);
  assert.equal(new Set(report.selectedCandidates).size, 45);
});
