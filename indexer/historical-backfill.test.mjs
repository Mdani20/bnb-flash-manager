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
    if (end - start > 1) throw new Error("block range too large");
    return [];
  };
  const result = await scanMarketRange(rpc, market, 2, 5);
  assert.equal(result.complete, true);
  assert.equal(result.rangeSplits, 3);
  assert.equal(result.rpcLogRequests, 7);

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
    assert.equal(checkpoint.markets[address], 5);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("malformed log aborts the range rather than certifying coverage", async () => {
  await assert.rejects(() => scanMarketRange(async () => [{ ...transferLog(), data: "0x12" }], market, 2, 2), /Malformed/);
});
