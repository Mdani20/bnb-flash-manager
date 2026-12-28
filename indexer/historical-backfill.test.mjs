import test from "node:test";
import assert from "node:assert/strict";
import { appendFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateManifest, verifyMarketDeployment, scanMarketRange, runHistoricalBackfill, jsonRpc } from "./historical-backfill.mjs";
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
const eventLog = (eventName, blockNumber = "0x2") => {
  const count = { Mint: 4, Redeem: 4, Borrow: 4, RepayBorrow: 5 }[eventName];
  const words = Array.from({ length: count }, () => word("1"));
  words[eventName === "RepayBorrow" ? 1 : 0] = word(to);
  return {
    address, topics: [EVENT_TOPICS[eventName]], data: "0x" + words.join(""),
    transactionHash: tx, blockNumber, logIndex: "0x0"
  };
};
const market = { address, symbol: "vTEST", deploymentBlock: 2 };

test("JSON-RPC retries transient HTTP 429 responses with bounded attempts", async () => {
  let calls = 0;
  const result = await jsonRpc("https://rpc.invalid", "eth_blockNumber", [], async () => {
    calls++;
    if (calls < 3) return { ok: false, status: 429, headers: { get: () => "0" } };
    return { ok: true, status: 200, json: async () => ({ result: "0x123" }) };
  });
  assert.equal(result, "0x123");
  assert.equal(calls, 3);
});

test("JSON-RPC does not retry HTTP 413 because adaptive range splitting owns it", async () => {
  let calls = 0;
  await assert.rejects(() => jsonRpc("https://rpc.invalid", "eth_getLogs", [], async () => {
    calls++;
    return { ok: false, status: 413, headers: { get: () => null } };
  }), /HTTP 413/);
  assert.equal(calls, 1);
});

test("manifest requires BNB chain, unique valid addresses and deployment blocks", () => {
  assert.throws(() => validateManifest({ chainId: 1, markets: [market] }), /verified.*chainId=56/);
  const manifest = { status: "verified", chainId: 56, pinnedBlock: 5, markets: [market] };
  assert.throws(() => validateManifest({ ...manifest, markets: [market, market] }), /Duplicate/);
  assert.throws(() => validateManifest({ ...manifest, markets: [{ ...market, deploymentBlock: 6 }] }), /deploymentBlock/);
  assert.deepEqual(validateManifest(manifest), [market]);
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

test("Mint, Redeem, Borrow and RepayBorrow decode their exact ABI data lengths", async () => {
  for (const eventName of ["Mint", "Redeem", "Borrow", "RepayBorrow"]) {
    const result = await scanMarketRange(async () => [eventLog(eventName)], market, 2, 2);
    assert.equal(result.complete, true, eventName);
    assert.equal(result.logs, 1, eventName);
    assert.deepEqual(result.candidates, [to], eventName);
  }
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

test("HTTP 413 payload-size responses trigger adaptive range splitting", async () => {
  const calls = [];
  const rpc = async (_method, params) => {
    const filter = params[0];
    const start = Number(BigInt(filter.fromBlock));
    const end = Number(BigInt(filter.toBlock));
    calls.push([start, end]);
    if (end - start > 1) throw new Error("RPC HTTP 413");
    return [];
  };
  const result = await scanMarketRange(rpc, market, 2, 5);
  assert.equal(result.complete, true);
  assert.equal(result.rangeSplits, 1);
  assert.equal(result.rpcLogRequests, 3);
  assert.deepEqual(calls, [[2, 5], [2, 3], [4, 5]]);
});

test("timeout responses trigger adaptive range splitting", async () => {
  const calls = [];
  const rpc = async (_method, params) => {
    const filter = params[0];
    const start = Number(BigInt(filter.fromBlock));
    const end = Number(BigInt(filter.toBlock));
    calls.push([start, end]);
    if (end - start > 1) throw new Error("timeout");
    return [];
  };
  const result = await scanMarketRange(rpc, market, 2, 5);
  assert.equal(result.complete, true);
  assert.equal(result.rangeSplits, 1);
  assert.equal(result.rpcLogRequests, 3);
  assert.deepEqual(calls, [[2, 5], [2, 3], [4, 5]]);
});

test("single-block timeout splits event topics and still fails closed if irreducible", async () => {
  const calls = [];
  const result = await scanMarketRange(async (_method, params) => {
    const topics = params[0].topics[0];
    calls.push([...topics]);
    if (topics.length > 1) throw new Error("timeout");
    return [];
  }, market, 2, 2);
  assert.equal(result.complete, true);
  assert.equal(result.topicSplits, 4);
  assert.equal(result.rpcLogRequests, 9);
  assert.equal(calls.length, 9);
  await assert.rejects(
    () => scanMarketRange(async () => { throw new Error("timeout"); }, market, 2, 2),
    /timeout/
  );
});

test("HTTP 413 remains a hard error after range and topic splitting are exhausted", async () => {
  await assert.rejects(
    () => scanMarketRange(async () => { throw new Error("RPC HTTP 413"); }, market, 2, 2),
    /HTTP 413/
  );
});

test("provider log-count cap errors split the single-block OR-topic filter", async () => {
  const calls = [];
  const result = await scanMarketRange(async (_method, params) => {
    const topics = params[0].topics[0];
    calls.push([...topics]);
    if (topics.length > 1) throw new Error("logs count exceeds the limit 50000");
    return [];
  }, market, 2, 2);
  assert.equal(result.complete, true);
  assert.equal(result.topicSplits, 4);
  assert.equal(result.rpcLogRequests, 9);
  assert.equal(calls.length, 9);
  assert.equal(calls.filter(topics => topics.length === 1).length, Object.keys(EVENT_TOPICS).length);
});

test("single-block HTTP 413 splits the OR-topic filter before failing closed", async () => {
  const calls = [];
  const result = await scanMarketRange(async (_method, params) => {
    const topics = params[0].topics[0];
    calls.push([...topics]);
    if (topics.length > 1) throw new Error("RPC HTTP 413");
    return [];
  }, market, 2, 2);
  assert.equal(result.complete, true);
  assert.equal(result.topicSplits, 4);
  assert.equal(result.rpcLogRequests, 9);
  assert.equal(calls.length, 9);
  assert.equal(calls[0].length, Object.keys(EVENT_TOPICS).length);
  assert.equal(calls.filter(topics => topics.length === 1).length, Object.keys(EVENT_TOPICS).length);
  assert.deepEqual(calls.filter(topics => topics.length === 1).flat().sort(), Object.values(EVENT_TOPICS).sort());
});

test("resumes legacy checkpoint files with the old literal backslash-n suffix", async () => {
  const directory = await mkdtemp(join(tmpdir(), "venus-backfill-legacy-checkpoint-"));
  const checkpointPath = join(directory, "checkpoint.json");
  const rpc = async (method, params) => {
    if (method === "eth_getCode") return params[1] === "0x1" ? "0x" : "0x6000";
    if (method === "eth_getLogs") return [];
    throw new Error("unexpected method " + method);
  };
  try {
    const options = {
      rpc, manifest: { status: "verified", chainId: 56, pinnedBlock: 3, markets: [market] },
      checkpointPath, chunkBlocks: 1, safeBlock: 3, maxRpcRequests: 20, maxChunksPerRun: 1
    };
    const first = await runHistoricalBackfill(options);
    assert.equal(first.completedChunksThisRun, 1);
    await appendFile(checkpointPath, "\\n");
    const resumed = await runHistoricalBackfill(options);
    assert.equal(resumed.completedChunksThisRun, 1);
    assert.equal(resumed.coverageComplete, true);
    assert.equal(resumed.markets[0].chunks.length, 2);
    const normalized = await readFile(checkpointPath, "utf8");
    assert.doesNotMatch(normalized, /\\n$/);
    JSON.parse(normalized);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("backfill refuses a safe block beyond the verified manifest pin", async () => {
  await assert.rejects(() => runHistoricalBackfill({
    rpc: async () => "0x",
    manifest: { status: "verified", chainId: 56, pinnedBlock: 4, markets: [market] },
    safeBlock: 5
  }), /at or below the manifest pinnedBlock/);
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
      rpc, manifest: { status: "verified", chainId: 56, pinnedBlock: 5, markets: [market] },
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
      rpc: firstRpc, manifest: { status: "verified", chainId: 56, pinnedBlock: 5, markets: [market] },
      checkpointPath, chunkBlocks: 2, safeBlock: 5
    }), /temporary RPC failure/);

    failSecondChunk = false;
    const resumed = await runHistoricalBackfill({
      rpc: firstRpc, manifest: { status: "verified", chainId: 56, pinnedBlock: 5, markets: [market] },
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
      rpc, manifest: { status: "verified", chainId: 56, pinnedBlock: 5, markets: [market] },
      checkpointPath, chunkBlocks: 2, safeBlock: 3
    });
    await assert.rejects(() => runHistoricalBackfill({
      rpc, manifest: { status: "verified", chainId: 56, pinnedBlock: 5, markets: [{ ...market, deploymentBlock: 3 }] },
      checkpointPath, chunkBlocks: 2, safeBlock: 5
    }), /manifest fingerprint does not match/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("RPC budget stops only between completed chunks and resumes safely", async () => {
  const directory = await mkdtemp(join(tmpdir(), "venus-backfill-budget-"));
  const checkpointPath = join(directory, "checkpoint.json");
  const rpc = async (method, params) => {
    if (method === "eth_getCode") return params[1] === "0x1" ? "0x" : "0x6000";
    if (method === "eth_getLogs") return [];
    throw new Error("unexpected method " + method);
  };
  try {
    const stopped = await runHistoricalBackfill({
      rpc, manifest: { status: "verified", chainId: 56, pinnedBlock: 5, markets: [market] },
      checkpointPath, chunkBlocks: 2, safeBlock: 5, maxRpcRequests: 3, maxChunksPerRun: 10
    });
    assert.equal(stopped.coverageComplete, false);
    assert.equal(stopped.stoppedReason, "rpc_request_budget");
    assert.equal(stopped.rpcRequests, 3);
    assert.equal(stopped.markets[0].indexedThrough, 3);
    const checkpoint = JSON.parse(await readFile(checkpointPath, "utf8"));
    assert.equal(checkpoint.markets[address].cursor, 3);

    const resumed = await runHistoricalBackfill({
      rpc, manifest: { status: "verified", chainId: 56, pinnedBlock: 5, markets: [market] },
      checkpointPath, chunkBlocks: 2, safeBlock: 5, maxRpcRequests: 20, maxChunksPerRun: 10
    });
    assert.equal(resumed.coverageComplete, true);
    assert.equal(resumed.markets[0].indexedThrough, 5);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("RPC budget includes CLI preflight requests in the total cap", async () => {
  const report = await runHistoricalBackfill({
    rpc: async (method, params) => {
      if (method === "eth_getCode") return params[1] === "0x1" ? "0x" : "0x6000";
      if (method === "eth_getLogs") return [];
      throw new Error("unexpected method " + method);
    },
    manifest: { status: "verified", chainId: 56, pinnedBlock: 5, markets: [market] },
    safeBlock: 5, maxRpcRequests: 3, maxChunksPerRun: 10, initialRpcRequests: 2
  });
  assert.equal(report.coverageComplete, false);
  assert.equal(report.stoppedReason, "rpc_request_budget");
  assert.equal(report.preflightRpcRequests, 2);
  assert.equal(report.backfillRpcRequests, 1);
  assert.equal(report.rpcRequests, 3);
});

test("chunk budget is distributed fairly across markets before any market advances twice", async () => {
  const secondAddress = "0x4444444444444444444444444444444444444444";
  const markets = [
    market,
    { address: secondAddress, symbol: "vSECOND", deploymentBlock: 2 }
  ];
  const rpc = async (method, params) => {
    if (method === "eth_getCode") return params[1] === "0x1" ? "0x" : "0x6000";
    if (method === "eth_getLogs") return [];
    throw new Error("unexpected method " + method);
  };
  const report = await runHistoricalBackfill({
    rpc, manifest: { status: "verified", chainId: 56, pinnedBlock: 5, markets },
    chunkBlocks: 1, safeBlock: 5, maxRpcRequests: 20, maxChunksPerRun: 2
  });
  assert.equal(report.coverageComplete, false);
  assert.equal(report.stoppedReason, "chunk_budget");
  assert.equal(report.completedChunksThisRun, 2);
  assert.deepEqual(report.markets.map(item => item.indexedThrough), [2, 2]);
  assert.deepEqual(report.markets.map(item => item.chunks.length), [1, 1]);
});

test("round-robin scheduler consumes the full chunk budget without starving later markets", async () => {
  const markets = [
    market,
    { address: "0x5555555555555555555555555555555555555555", symbol: "vTHIRD", deploymentBlock: 2 },
    { address: "0x6666666666666666666666666666666666666666", symbol: "vFOURTH", deploymentBlock: 2 }
  ];
  const rpc = async (method, params) => {
    if (method === "eth_getCode") return params[1] === "0x1" ? "0x" : "0x6000";
    if (method === "eth_getLogs") return [];
    throw new Error("unexpected method " + method);
  };
  const report = await runHistoricalBackfill({
    rpc, manifest: { status: "verified", chainId: 56, marketsDiscovered: 3, pinnedBlock: 5, markets },
    chunkBlocks: 1, safeBlock: 5, maxRpcRequests: 30, maxChunksPerRun: 5
  });
  assert.equal(report.coverageComplete, false);
  assert.equal(report.stoppedReason, "chunk_budget");
  assert.equal(report.scheduler, "round_robin");
  assert.equal(report.scheduledChunkCapacity, 5);
  assert.equal(report.unusedChunkBudget, 0);
  assert.equal(report.completedChunksThisRun, 5);
  assert.deepEqual(report.markets.map(item => item.chunks.length), [2, 2, 1]);
  assert.equal(report.nextMarketIndex, 2);
});

test("10-chunk runs rotate across a 55-market manifest instead of assigning zero chunks", async () => {
  const markets = Array.from({ length: 55 }, (_, index) => ({
    address: "0x" + (index + 1).toString(16).padStart(40, "0"),
    symbol: "v" + index, deploymentBlock: 2
  }));
  const directory = await mkdtemp(join(tmpdir(), "venus-backfill-55-markets-"));
  const checkpointPath = join(directory, "checkpoint.json");
  const rpc = async (method, params) => {
    if (method === "eth_getCode") return params[1] === "0x1" ? "0x" : "0x6000";
    if (method === "eth_getLogs") return [];
    throw new Error("unexpected method " + method);
  };
  try {
    const manifest = { status: "verified", chainId: 56, marketsDiscovered: 55, pinnedBlock: 3, markets };
    const first = await runHistoricalBackfill({
      rpc, manifest, checkpointPath, chunkBlocks: 1, safeBlock: 3,
      maxRpcRequests: 500, maxChunksPerRun: 10
    });
    assert.equal(first.completedChunksThisRun, 10);
    assert.equal(first.scheduler, "round_robin");
    assert.equal(first.markets.filter(item => item.chunks.length === 1).length, 10);
    assert.equal(first.markets.filter(item => item.chunks.length === 0).length, 45);
    assert.equal(first.nextMarketIndex, 10);

    const second = await runHistoricalBackfill({
      rpc, manifest, checkpointPath, chunkBlocks: 1, safeBlock: 3,
      maxRpcRequests: 500, maxChunksPerRun: 10
    });
    assert.equal(second.completedChunksThisRun, 10);
    assert.equal(second.markets.filter(item => item.chunks.length === 1).length, 20);
    assert.equal(second.markets.filter(item => item.chunks.length === 0).length, 35);
    assert.equal(second.nextMarketIndex, 20);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("bounded concurrency scans independent markets in parallel and checkpoints completed batches", async () => {
  const markets = Array.from({ length: 4 }, (_, index) => ({
    address: "0x" + (index + 1).toString(16).padStart(40, "0"),
    symbol: "v" + index, deploymentBlock: 2
  }));
  let active = 0;
  let maxActive = 0;
  const rpc = async (method, params) => {
    if (method === "eth_getCode") return params[1] === "0x1" ? "0x" : "0x6000";
    if (method === "eth_getLogs") {
      active++;
      maxActive = Math.max(maxActive, active);
      await new Promise(resolve => setTimeout(resolve, 5));
      active--;
      return [];
    }
    throw new Error("unexpected method " + method);
  };
  const directory = await mkdtemp(join(tmpdir(), "venus-backfill-parallel-"));
  const checkpointPath = join(directory, "checkpoint.json");
  try {
    const report = await runHistoricalBackfill({
      rpc, manifest: { status: "verified", chainId: 56, pinnedBlock: 3, markets },
      checkpointPath, chunkBlocks: 1, safeBlock: 3, maxRpcRequests: 30,
      maxChunksPerRun: 4, concurrency: 2
    });
    assert.equal(report.completedChunksThisRun, 4);
    assert.equal(report.concurrency, 2);
    assert.equal(maxActive, 2);
    assert.deepEqual(report.markets.map(item => item.chunks.length), [1, 1, 1, 1]);
    const checkpoint = JSON.parse(await readFile(checkpointPath, "utf8"));
    assert.equal(Object.keys(checkpoint.markets).length, 4);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("chunk budget produces an explicitly incomplete resumable report", async () => {
  const rpc = async (method, params) => {
    if (method === "eth_getCode") return params[1] === "0x1" ? "0x" : "0x6000";
    if (method === "eth_getLogs") return [];
    throw new Error("unexpected method " + method);
  };
  const report = await runHistoricalBackfill({
    rpc, manifest: { status: "verified", chainId: 56, pinnedBlock: 5, markets: [market] },
    chunkBlocks: 1, safeBlock: 5, maxRpcRequests: 20, maxChunksPerRun: 1
  });
  assert.equal(report.coverageComplete, false);
  assert.equal(report.stoppedReason, "chunk_budget");
  assert.equal(report.completedChunksThisRun, 1);
  assert.equal(report.markets[0].indexedThrough, 2);
});

test("checkpoint rejects chunks beyond the current safe block or pinned block", async () => {
  const directory = await mkdtemp(join(tmpdir(), "venus-backfill-bounds-"));
  const checkpointPath = join(directory, "checkpoint.json");
  try {
    const rpc = async (method, params) => {
      if (method === "eth_getCode") return params[1] === "0x1" ? "0x" : "0x6000";
      if (method === "eth_getLogs") return [];
      throw new Error("unexpected method " + method);
    };
    await runHistoricalBackfill({
      rpc, manifest: { status: "verified", chainId: 56, pinnedBlock: 5, markets: [market] },
      checkpointPath, chunkBlocks: 2, safeBlock: 5
    });
    const checkpoint = JSON.parse(await readFile(checkpointPath, "utf8"));
    checkpoint.markets[address].chunks[1].toBlock = 6;
    checkpoint.markets[address].cursor = 6;
    await (await import("node:fs/promises")).writeFile(checkpointPath, JSON.stringify(checkpoint));
    await assert.rejects(() => runHistoricalBackfill({
      rpc, manifest: { status: "verified", chainId: 56, pinnedBlock: 5, markets: [market] },
      checkpointPath, chunkBlocks: 2, safeBlock: 5
    }), /out of bounds/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("checkpoint rejects changed chunk contents through its integrity hash", async () => {
  const directory = await mkdtemp(join(tmpdir(), "venus-backfill-integrity-"));
  const checkpointPath = join(directory, "checkpoint.json");
  const rpc = async (method, params) => {
    if (method === "eth_getCode") return params[1] === "0x1" ? "0x" : "0x6000";
    if (method === "eth_getLogs") return [];
    throw new Error("unexpected method " + method);
  };
  try {
    await runHistoricalBackfill({
      rpc, manifest: { status: "verified", chainId: 56, pinnedBlock: 5, markets: [market] },
      checkpointPath, chunkBlocks: 2, safeBlock: 3
    });
    const checkpoint = JSON.parse(await readFile(checkpointPath, "utf8"));
    checkpoint.markets[address].chunks[0].logs += 1;
    await (await import("node:fs/promises")).writeFile(checkpointPath, JSON.stringify(checkpoint));
    await assert.rejects(() => runHistoricalBackfill({
      rpc, manifest: { status: "verified", chainId: 56, pinnedBlock: 5, markets: [market] },
      checkpointPath, chunkBlocks: 2, safeBlock: 5
    }), /Checkpoint chunk history is incomplete, out of bounds, or malformed/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("checkpoint fingerprint binds the pinned manifest block", async () => {
  const directory = await mkdtemp(join(tmpdir(), "venus-backfill-pin-"));
  const checkpointPath = join(directory, "checkpoint.json");
  const rpc = async (method, params) => {
    if (method === "eth_getCode") return params[1] === "0x1" ? "0x" : "0x6000";
    if (method === "eth_getLogs") return [];
    throw new Error("unexpected method " + method);
  };
  try {
    await runHistoricalBackfill({
      rpc, manifest: { status: "verified", chainId: 56, pinnedBlock: 5, markets: [market] },
      checkpointPath, chunkBlocks: 2, safeBlock: 3
    });
    await assert.rejects(() => runHistoricalBackfill({
      rpc, manifest: { status: "verified", chainId: 56, pinnedBlock: 6, markets: [market] },
      checkpointPath, chunkBlocks: 2, safeBlock: 6
    }), /pinned block/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("malformed log aborts the range rather than certifying coverage", async () => {
  await assert.rejects(() => scanMarketRange(async () => [{ ...transferLog(), data: "0x12" }], market, 2, 2), /Malformed/);
});
