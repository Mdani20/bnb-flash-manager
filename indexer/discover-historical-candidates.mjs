import { readFile } from "node:fs/promises";

const ADDRESS = /^0x[a-fA-F0-9]{40}$/;
const ZERO_ADDRESS = /^0x0{40}$/i;

export function discoverHistoricalCandidates(checkpoint, limit = 25) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 25) {
    throw new Error("Candidate limit must be an integer between 1 and 25");
  }
  if (!checkpoint || checkpoint.chainId !== 56 ||
      !Number.isSafeInteger(checkpoint.pinnedBlock) || checkpoint.pinnedBlock < 1 ||
      !checkpoint.markets || typeof checkpoint.markets !== "object" ||
      Array.isArray(checkpoint.markets)) {
    throw new Error("A BNB Chain historical checkpoint is required");
  }

  const candidates = new Map();
  let completeChunkCount = 0;
  let completeMarketCount = 0;
  for (const [marketAddress, market] of Object.entries(checkpoint.markets)) {
    if (!ADDRESS.test(marketAddress) || !Array.isArray(market?.chunks)) continue;
    let marketHasCompleteChunk = false;
    for (const chunk of market.chunks) {
      if (chunk?.complete !== true || !Array.isArray(chunk.candidates)) continue;
      if (String(chunk.market || "").toLowerCase() !== marketAddress.toLowerCase()) continue;
      completeChunkCount++;
      marketHasCompleteChunk = true;
      for (const rawAddress of chunk.candidates) {
        const address = String(rawAddress || "").toLowerCase();
        if (!ADDRESS.test(address) || ZERO_ADDRESS.test(address)) continue;
        let item = candidates.get(address);
        if (!item) {
          item = { address, marketSet: new Set(), chunkCount: 0 };
          candidates.set(address, item);
        }
        item.marketSet.add(marketAddress.toLowerCase());
        item.chunkCount++;
      }
    }
    if (marketHasCompleteChunk) completeMarketCount++;
  }

  const ranked = [...candidates.values()]
    .map(item => ({
      address: item.address,
      distinctMarketCount: item.marketSet.size,
      completedChunkOccurrences: item.chunkCount
    }))
    .sort((a, b) =>
      b.distinctMarketCount - a.distinctMarketCount ||
      b.completedChunkOccurrences - a.completedChunkOccurrences ||
      a.address.localeCompare(b.address)
    );

  // Keep the strongest cross-market accounts, then sample the remaining ranked
  // population at deterministic intervals. A pure top-N frequency cut can
  // repeatedly inspect the same heavily-used accounts and miss broader borrowers.
  const topCount = Math.min(ranked.length, Math.ceil(limit * 0.4));
  const selected = ranked.slice(0, topCount);
  const remainder = ranked.slice(topCount);
  const spreadCount = Math.min(limit - selected.length, remainder.length);
  for (let index = 1; index <= spreadCount; index++) {
    const rank = Math.min(remainder.length - 1,
      Math.floor(index * remainder.length / (spreadCount + 1)));
    selected.push(remainder[rank]);
  }
  if (selected.length < Math.min(limit, ranked.length)) {
    const used = new Set(selected.map(item => item.address));
    for (const item of remainder) {
      if (!used.has(item.address)) selected.push(item);
      if (selected.length >= Math.min(limit, ranked.length)) break;
    }
  }

  return {
    status: "historical_candidates_discovered",
    chainId: 56,
    pinnedBlock: checkpoint.pinnedBlock,
    completeMarketCount,
    completeChunkCount,
    uniqueCandidateCount: ranked.length,
    selectionLimit: limit,
    selectionStrategy: "top_40_percent_plus_deterministic_rank_spread",
    selectedCandidates: selected.map(item => item.address),
    selectedCandidateEvidence: selected,
    limitations: [
      "Only candidates from completed checkpoint chunks are included.",
      "Ranking uses distinct markets and completed chunk occurrences, not current debt, collateral, health factor, or liquidation permission.",
      "The checkpoint may cover only a small fraction of each market history; discovery does not imply full historical coverage."
    ]
  };
}

async function main() {
  const checkpointPath = process.argv[2] || ".cache/venus-historical-backfill/checkpoint.json";
  const limit = Number(process.argv[3] || 25);
  const checkpoint = JSON.parse(await readFile(checkpointPath, "utf8"));
  process.stdout.write(JSON.stringify(discoverHistoricalCandidates(checkpoint, limit), null, 2) + "\n");
}

if (process.argv[1] && import.meta.url === new URL("file://" + process.argv[1]).href) {
  main().catch(error => {
    process.stderr.write(String(error?.stack || error) + "\n");
    process.exitCode = 1;
  });
}
