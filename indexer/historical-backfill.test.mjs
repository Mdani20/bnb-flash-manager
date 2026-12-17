import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateManifest, verifyMarketDeployment, scanMarketRange, runHistoricalBackfill } from "./historical-backfill.mjs";
import { EVENT_TOPICS } from "./vtoken-events.js";
import { jsonRpc } from "./historical-backfill.mjs";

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


test("debt-only event mode requests and decodes only Borrow and RepayBorrow", async () => {
  const borrow = {
    address, topics: [EVENT_TOPICS.Borrow],
    data: "0x" + [from, "1", "2", "3"].map(word).join(""),
    transactionHash: tx, blockNumber: "0x2", logIndex: "0x1"
  };
  const repay = {
    address, topics: [EVENT_TOPICS.RepayBorrow],
    data: "0x" + [from, to, "1", "2", "3"].map(word).join(""),
    transactionHash: "0x" + "b".repeat(64), blockNumber: "0x3", logIndex: "0x2"
  };
  const result = await scanMarketRange(async (_method, [filter]) => {
    assert.deepEqual(filter.topics[0], [EVENT_TOPICS.Borrow, EVENT_TOPICS.RepayBorrow]);
    return [borrow, repay];
  }, market, 2, 3, { eventNames: ["Borrow", "RepayBorrow"] });
  assert.equal(result.complete, true);
  assert.deepEqual(result.candidates, [from, to].sort());
});

test("bounded historical backfill starts no earlier than the requested block and fingerprints event scope", async () => {
  const directory = await mkdtemp(join(tmpdir(), "venus-backfill-bounded-"));
  const checkpointPath = join(directory, "checkpoint.json");
  const calls = [];
  try {
    const rpc = async (method, params) => {
      calls.push([method, params]);
      if (method === "eth_getCode") return params[1] === "0x1" ? "0x" : "0x6000";
      if (method === "eth_getLogs") {
        assert.ok(Number(BigInt(params[0].fromBlock)) >= 3);
        assert.deepEqual(params[0].topics[0], [EVENT_TOPICS.Borrow, EVENT_TOPICS.RepayBorrow]);
        return [];
      }
      throw new Error("unexpected method " + method);
    };
    const report = await runHistoricalBackfill({
      rpc,
      manifest: { chainId: 56, markets: [market] },
      checkpointPath,
      chunkBlocks: 2,
      safeBlock: 5,
      fromBlock: 3,
      eventNames: ["Borrow", "RepayBorrow"]
    });
    assert.equal(report.coverageComplete, true);
    assert.equal(report.markets[0].startBlock, 3);
    assert.equal(report.markets[0].indexedThrough, 5);
    await assert.rejects(() => runHistoricalBackfill({
      rpc,
      manifest: { chainId: 56, markets: [market] },
      checkpointPath,
      chunkBlocks: 2,
      safeBlock: 6,
      fromBlock: 3,
      eventNames: ["Borrow"]
    }), /manifest fingerprint does not match/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});


test("JSON-RPC backfill rotates from a throttled provider to the next configured endpoint", async () => {
  const seen = [];
  const result = await jsonRpc("https://rpc-one.example,https://rpc-two.example", "eth_chainId", [], async url => {
    seen.push(url);
    if (url.includes("rpc-one")) return { ok: false, status: 429, json: async () => ({}) };
    return { ok: true, json: async () => ({ result: "0x38" }) };
  });
  assert.equal(result, "0x38");
  assert.deepEqual(seen, ["https://rpc-one.example", "https://rpc-two.example"]);
});


test("JSON-RPC tries another archive provider before splitting a provider-specific log range limit", async () => {
  const seen = [];
  const result = await jsonRpc("https://small-range.example,https://wide-range.example", "eth_getLogs", [], async url => {
    seen.push(url);
    if (url.includes("small-range")) {
      return {
        ok: true,
        json: async () => ({ error: { code: -32005, message: "block range too large" } })
      };
    }
    return { ok: true, json: async () => ({ result: [] }) };
  });
  assert.deepEqual(result, []);
  assert.deepEqual(seen, ["https://small-range.example", "https://wide-range.example"]);
});

test("JSON-RPC range-limit errors return immediately for adaptive eth_getLogs splitting", async () => {
  let calls = 0;
  await assert.rejects(() => jsonRpc("https://rpc.example", "eth_getLogs", [], async () => {
    calls++;
    return {
      ok: true,
      json: async () => ({ error: { code: -32005, message: "limit exceeded: too many results" } })
    };
  }), /limit exceeded/);
  assert.equal(calls, 1);
});


test("JSON-RPC rotates when a provider lacks historical archive state", async () => {
  const seen = [];
  const result = await jsonRpc("https://pruned.example,https://archive.example", "eth_getCode", [], async url => {
    seen.push(url);
    if (url.includes("pruned")) {
      return { ok: true, json: async () => ({ error: { code: -32000, message: "missing trie node" } }) };
    }
    return { ok: true, json: async () => ({ result: "0x6000" }) };
  });
  assert.equal(result, "0x6000");
  assert.deepEqual(seen, ["https://pruned.example", "https://archive.example"]);
});

test("JSON-RPC bounds retries when every configured provider is rate limited", async () => {
  const seen = [];
  await assert.rejects(() => jsonRpc("https://rpc-one.example,https://rpc-two.example", "eth_getLogs", [], async url => {
    seen.push(url);
    return { ok: false, status: 429, json: async () => ({}) };
  }), /HTTP 429/);
  assert.equal(seen.length, 4);
  assert.deepEqual(seen, [
    "https://rpc-one.example", "https://rpc-two.example",
    "https://rpc-one.example", "https://rpc-two.example"
  ]);
});

test("historical backfill scans markets with bounded parallelism and complete checkpoints", async () => {
  const directory = await mkdtemp(join(tmpdir(), "venus-backfill-parallel-"));
  const checkpointPath = join(directory, "checkpoint.json");
  const markets = [2, 3, 4].map((n, i) => ({ address: "0x" + String(n).repeat(40), symbol: "vTEST" + i, deploymentBlock: 2 }));
  let activeLogs = 0;
  let maxActiveLogs = 0;
  try {
    const rpc = async (method, params) => {
      if (method === "eth_getCode") return params[1] === "0x1" ? "0x" : "0x6000";
      if (method === "eth_getLogs") {
        activeLogs++;
        maxActiveLogs = Math.max(maxActiveLogs, activeLogs);
        await new Promise(resolve => setTimeout(resolve, 5));
        activeLogs--;
        return [];
      }
      throw new Error("unexpected method " + method);
    };
    const report = await runHistoricalBackfill({ rpc, manifest: { chainId: 56, markets }, checkpointPath, chunkBlocks: 1, safeBlock: 2, marketConcurrency: 2 });
    assert.equal(report.coverageComplete, true);
    assert.equal(report.markets.length, 3);
    assert.equal(maxActiveLogs, 2);
    const checkpoint = JSON.parse(await readFile(checkpointPath, "utf8"));
    for (const market of markets) assert.equal(checkpoint.markets[market.address].cursor, 2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
