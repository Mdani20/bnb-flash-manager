import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateManifest, verifyMarketDeployment, scanMarketRange, runHistoricalBackfill } from "./historical-backfill.mjs";
import { EVENT_TOPICS } from "./vtoken-events.js";

const address = "0x1111111111111111111111111111111111111111";
const from = "0x2222222222222222222222222222222222222222";
const to = "0x3333333333333333333333333333333333333333";
const tx = "0x" + "a".repeat(64);
const word = value => value.toLowerCase().replace(/^0x/, "").padStart(64, "0");
const transferLog = (blockNumber = "0x2") => ({
  address, topics: [EVENT_TOPICS.Transfer, "0x" + word(from), "0x" + word(to)],
  data: "0x" + word("9"), transactionHash: tx, blockNumber, logIndex: "0x0"
});
const market = { address, symbol: "vTEST", deploymentBlock: 2 };

test("manifest requires BNB chain, unique valid addresses and deployment blocks", () => {
  assert.throws(() => validateManifest({ chainId: 1, markets: [market] }), /chainId=56/);
  assert.throws(() => validateManifest({ chainId: 56, markets: [market, market] }), /Duplicate/);
  assert.deepEqual(validateManifest({ chainId: 56, markets: [market] }), [market]);
});

test("deployment boundary is verified by historical code at block-1 and deployment block", async () => {
  const calls = [];
  const rpc = async (method, params) => {
    calls.push([method, params]);
    return params[1] === "0x1" ? "0x" : "0x6000";
  };
  const result = await verifyMarketDeployment(rpc, market);
  assert.equal(result.codePresentAtBlock, true);
  assert.equal(calls.length, 2);
  await assert.rejects(() => verifyMarketDeployment(async (_m, params) => params[1] === "0x1" ? "0x6000" : "0x6000", market), /could not be verified/);
});

test("market range validates logs and deduplicates participants", async () => {
  const result = await scanMarketRange(async (method, params) => {
    assert.equal(method, "eth_getLogs");
    assert.equal(params[0].address, address);
    return [transferLog(), transferLog()];
  }, market, 2, 3);
  assert.equal(result.complete, true);
  assert.equal(result.logs, 1);
  assert.equal(result.uniqueCandidates, 2);
  assert.deepEqual(result.candidates, [from, to]);
});

test("adaptive range splitting is used for result-size errors, not rate limits", async () => {
  const calls = [];
  const rpc = async (method, params) => {
    const filter = params[0];
    calls.push(filter);
    const start = Number(BigInt(filter.fromBlock));
    const end = Number(BigInt(filter.toBlock));
    if (end - start > 1) throw new Error("query exceeds max results 20000, retry with the range " + start + "-" + end);
    return [];
  };
  const result = await scanMarketRange(rpc, market, 2, 5);
  assert.equal(result.complete, true);
  assert.equal(result.rangeSplits, 1);
  assert.equal(result.rpcLogRequests, 3);

  await assert.rejects(() => scanMarketRange(async () => { throw new Error("HTTP 429 rate limit exceeded"); }, market, 2, 3), /429/);
});

test("backfill checkpoints only completed chunks and reports exact per-market coverage", async () => {
  const directory = await mkdtemp(join(tmpdir(), "venus-backfill-"));
  const checkpointPath = join(directory, "checkpoint.json");
  try {
    const rpc = async (method, params) => {
      if (method === "eth_getCode") return params[1] === "0x1" ? "0x" : "0x6000";
      if (method === "eth_getLogs") return [];
      throw new Error("unexpected method " + method);
    };
    const report = await runHistoricalBackfill({
      rpc, manifest: { chainId: 56, markets: [market] },
      checkpointPath, chunkBlocks: 2, safeBlock: 5
    });
    assert.equal(report.coverageComplete, true);
    assert.equal(report.markets[0].indexedFrom, 2);
    assert.equal(report.markets[0].indexedThrough, 5);
    assert.equal(report.markets[0].chunks.length, 2);
    const checkpoint = JSON.parse(await readFile(checkpointPath, "utf8"));
    assert.equal(checkpoint.markets[address].cursor, 5);
    assert.equal(checkpoint.markets[address].chunks.length, 2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("resumed backfill preserves candidates from already-checkpointed chunks", async () => {
  const directory = await mkdtemp(join(tmpdir(), "venus-backfill-resume-"));
  const checkpointPath = join(directory, "checkpoint.json");
  let failSecondChunk = true;
  try {
    const firstRpc = async (method, params) => {
      if (method === "eth_getCode") return params[1] === "0x1" ? "0x" : "0x6000";
      if (method === "eth_getLogs") {
        const start = Number(BigInt(params[0].fromBlock));
        if (start === 4 && failSecondChunk) throw new Error("temporary RPC failure");
        return start === 2 ? [transferLog("0x2")] : [];
      }
      throw new Error("unexpected method " + method);
    };
    await assert.rejects(() => runHistoricalBackfill({
      rpc: firstRpc, manifest: { chainId: 56, markets: [market] },
      checkpointPath, chunkBlocks: 2, safeBlock: 5
    }), /temporary RPC failure/);

    failSecondChunk = false;
    const resumed = await runHistoricalBackfill({
      rpc: firstRpc, manifest: { chainId: 56, markets: [market] },
      checkpointPath, chunkBlocks: 2, safeBlock: 5
    });
    assert.equal(resumed.coverageComplete, true);
    assert.equal(resumed.markets[0].chunks.length, 2);
    assert.equal(resumed.markets[0].candidateCountInScannedChunks, 2);
    assert.deepEqual(resumed.markets[0].chunks[0].candidates, [from, to]);
    assert.equal(resumed.markets[0].indexedThrough, 5);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("bounded backfill resumes at the next block and advances coverage without rescanning", async () => {
  const directory = await mkdtemp(join(tmpdir(), "venus-backfill-bounded-"));
  const checkpointPath = join(directory, "checkpoint.json");
  const scannedRanges = [];
  try {
    const rpc = async (method, params) => {
      if (method === "eth_getCode") return params[1] === "0x1" ? "0x" : "0x6000";
      if (method === "eth_getLogs") {
        scannedRanges.push([Number(BigInt(params[0].fromBlock)), Number(BigInt(params[0].toBlock))]);
        return [];
      }
      throw new Error("unexpected method " + method);
    };
    const first = await runHistoricalBackfill({
      rpc, manifest: { chainId: 56, markets: [market] },
      checkpointPath, chunkBlocks: 2, maxBlocksPerMarket: 3, safeBlock: 8
    });
    assert.equal(first.coverageComplete, false);
    assert.equal(first.markets[0].indexedThrough, 4);
    assert.equal(first.markets[0].nextBlock, 5);
    assert.equal(first.markets[0].complete, false);

    const second = await runHistoricalBackfill({
      rpc, manifest: { chainId: 56, markets: [market] },
      checkpointPath, chunkBlocks: 2, maxBlocksPerMarket: 3, safeBlock: 8
    });
    assert.equal(second.coverageComplete, false);
    assert.equal(second.markets[0].indexedThrough, 7);
    assert.equal(second.markets[0].nextBlock, 8);

    const third = await runHistoricalBackfill({
      rpc, manifest: { chainId: 56, markets: [market] },
      checkpointPath, chunkBlocks: 2, maxBlocksPerMarket: 3, safeBlock: 8
    });
    assert.equal(third.coverageComplete, true);
    assert.equal(third.markets[0].indexedThrough, 8);
    assert.equal(third.markets[0].nextBlock, null);
    assert.deepEqual(scannedRanges, [[2, 3], [4, 4], [5, 6], [7, 7], [8, 8]]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("checkpoint refuses a changed deployment manifest", async () => {
  const directory = await mkdtemp(join(tmpdir(), "venus-backfill-manifest-"));
  const checkpointPath = join(directory, "checkpoint.json");
  try {
    const rpc = async (method, params) => {
      if (method === "eth_getCode") return params[1] === "0x1" ? "0x" : "0x6000";
      if (method === "eth_getLogs") return [];
      throw new Error("unexpected method " + method);
    };
    await runHistoricalBackfill({
      rpc, manifest: { chainId: 56, markets: [market] },
      checkpointPath, chunkBlocks: 2, safeBlock: 3
    });
    await assert.rejects(() => runHistoricalBackfill({
      rpc, manifest: { chainId: 56, markets: [{ ...market, deploymentBlock: 3 }] },
      checkpointPath, chunkBlocks: 2, safeBlock: 5
    }), /manifest fingerprint does not match/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("malformed log aborts the range rather than certifying coverage", async () => {
  await assert.rejects(() => scanMarketRange(async () => [{ ...transferLog(), data: "0x12" }], market, 2, 2), /Malformed/);
});
