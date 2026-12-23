import { writeFileSync } from "node:fs";
import { getCoreMarketAddressesFromComptroller } from "./venus-market-discovery.js";
import { VENUS_LIQUIDATOR_ADDRESSES, venusLiquidatorSelector } from "./venus-liquidator-verifier.js";
import { EVENT_TOPICS } from "./vtoken-events.js";

const ENDPOINT = "https://bsc.api.pocket.network";
const TARGET_BLOCK = 2_944_324; // 500-block probe immediately after the known Preview cursor 2,943,824
const SPANS = [500];
const COVERAGE_PASSES = 5;
const FULL_MARKET_PASSES = 5;
const BATCH_SIZES = [1, 2, 5, 10, 20, 40, 55];
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
function safeMessage(value) {
  return String(value || "unknown error")
    .replace(/https?:\/\/[^\s]+/gi, "[endpoint-redacted]")
    .replace(/0x[0-9a-f]{40}/gi, "[address-redacted]")
    .slice(0, 220);
}
async function rpc(method, params) {
  const response = await fetch(ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
    signal: AbortSignal.timeout(20000)
  });
  const body = await response.text();
  let payload;
  try { payload = JSON.parse(body); }
  catch { throw new Error(method + " non-JSON HTTP " + response.status); }
  if (!response.ok) throw new Error(method + " HTTP " + response.status);
  if (payload?.error) throw new Error(method + " RPC " + payload.error.code + ": " + payload.error.message);
  if (payload?.result === undefined) throw new Error(method + " missing result");
  return payload.result;
}
const hex = n => "0x" + n.toString(16);
async function getLogs(addresses, span) {
  const fromBlock = TARGET_BLOCK - span + 1;
  const started = Date.now();
  try {
    const logs = await rpc("eth_getLogs", [{
      address: addresses,
      fromBlock: hex(fromBlock),
      toBlock: hex(TARGET_BLOCK),
      topics: [Object.values(EVENT_TOPICS)]
    }]);
    if (!Array.isArray(logs)) throw new Error("non-array logs response");
    return { status: "success", addressCount: addresses.length, span, logCount: logs.length, elapsedMs: Date.now() - started };
  } catch (error) {
    return { status: "error", addressCount: addresses.length, span, message: safeMessage(error), elapsedMs: Date.now() - started };
  }
}
async function main() {
  const chainId = Number(BigInt(await rpc("eth_chainId", [])));
  if (chainId !== 56) throw new Error("RPC returned wrong chain ID");
  const headBlock = Number(BigInt(await rpc("eth_blockNumber", [])));
  const addresses = await getCoreMarketAddressesFromComptroller({
    rpc,
    comptroller: VENUS_LIQUIDATOR_ADDRESSES.comptroller,
    blockTag: hex(headBlock)
  });
  const results = [];
  const fullMarketCoverage = [];
  for (let pass = 1; pass <= FULL_MARKET_PASSES; pass++) {
    fullMarketCoverage.push({ pass, ...(await getLogs(addresses, 500)) });
    await sleep(1000);
  }
  for (const size of BATCH_SIZES) {
    const batch = addresses.slice(0, Math.min(size, addresses.length));
    for (const span of SPANS) {
      results.push({ mode: "multi_address_filter", requestedBatchSize: size, actualBatchSize: batch.length, ...(await getLogs(batch, span)) });
      await sleep(350);
    }
  }
  // Validate full 55-market coverage in groups of at most 10 (Pocket's tested
  // address-filter cap) across five passes to expose intermittent failures.
  const partitionedFullCoverage = [];
  for (const span of SPANS) {
    for (let pass = 1; pass <= COVERAGE_PASSES; pass++) {
      for (let offset = 0; offset < addresses.length; offset += 10) {
        const batch = addresses.slice(offset, offset + 10);
        partitionedFullCoverage.push({
          span,
          pass,
          firstMarketIndex: offset + 1,
          lastMarketIndex: offset + batch.length,
          ...(await getLogs(batch, span))
        });
        await sleep(500);
      }
    }
  }
  const individual = [];
  for (let i = 0; i < Math.min(10, addresses.length); i++) {
    individual.push({ marketIndex: i + 1, ...(await getLogs([addresses[i]], 500)) });
    await sleep(350);
  }
  const partitionPasses = SPANS.flatMap(span => Array.from({ length: COVERAGE_PASSES }, (_, index) => {
    const pass = index + 1;
    const rows = partitionedFullCoverage.filter(item => item.span === span && item.pass === pass);
    const expectedGroups = Math.ceil(addresses.length / 10);
    return {
      span,
      pass,
      groups: rows.length,
      expectedGroups,
      successfulGroups: rows.filter(item => item.status === "success").length,
      failedGroups: rows.filter(item => item.status !== "success").length,
      allGroupsSucceeded: rows.length === expectedGroups && rows.every(item => item.status === "success")
    };
  }));
  const successes = results.filter(x => x.status === "success");
  const summary = {
    mode: "read-only-pocket-multi-market-eth_getLogs-batching",
    chainId,
    headBlock,
    targetBlock: TARGET_BLOCK,
    discoveredMarketCount: addresses.length,
    testedBatchSizes: BATCH_SIZES.map(size => Math.min(size, addresses.length)),
    testedSpans: SPANS,
    coveragePassesPerSpan: COVERAGE_PASSES,
    groupSize: 10,
    multiAddressResults: results,
    partitionedFullCoverage,
    fullMarketCoverage,
    fullMarketCoverageSummary: {
      passes: fullMarketCoverage.length,
      successful: fullMarketCoverage.filter(item => item.status === "success").length,
      failed: fullMarketCoverage.filter(item => item.status !== "success").length,
      allSucceeded: fullMarketCoverage.length === FULL_MARKET_PASSES && fullMarketCoverage.every(item => item.status === "success")
    },
    partitionPasses,
    individualAddressControl: individual,
    bestSuccessfulMultiAddressBatch: successes.reduce((best, item) =>
      !best || item.addressCount > best.addressCount || (item.addressCount === best.addressCount && item.span > best.span) ? item : best, null),
    execution: "disabled",
    persistence: "none",
    d1Access: "none",
    note: "Five repeated single-request filters test all 55 markets together at 500 blocks, while five complete-coverage passes partition all 55 markets into groups of at most 10. Addresses are fetched from the live Venus Core Comptroller at one pinned head block; the historical eth_getLogs probes do not write data or advance any indexer cursor. A valid response establishes RPC filter capability only, not complete historical coverage."
  };
  writeFileSync("pocket-multi-market-batching.json", JSON.stringify(summary, null, 2));
  console.log(JSON.stringify(summary, null, 2));
  if (!successes.length) process.exitCode = 1;
}
main().catch(error => {
  console.error("Pocket multi-market diagnostic failed:", safeMessage(error));
  process.exitCode = 1;
});
