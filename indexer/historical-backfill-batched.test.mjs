import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createPacedRpc,
  scanMarketsBatchRange,
  runBatchedHistoricalBackfill
} from "./historical-backfill-batched.mjs";
import { EVENT_TOPICS } from "./vtoken-events.js";

const marketA = {
  address: "0x1111111111111111111111111111111111111111",
  symbol: "vAAA",
  deploymentBlock: 2
};
const marketB = {
  address: "0x4444444444444444444444444444444444444444",
  symbol: "vBBB",
  deploymentBlock: 4
};
const fromA = "0x2222222222222222222222222222222222222222";
const toA = "0x3333333333333333333333333333333333333333";
const fromB = "0x5555555555555555555555555555555555555555";
const toB = "0x6666666666666666666666666666666666666666";
const word = value => value.toLowerCase().replace(/^0x/, "").padStart(64, "0");
const tx = suffix => "0x" + suffix.repeat(64).slice(0, 64);
const transferLog = (market, from, to, block, suffix) => ({
  address: market.address,
  topics: [EVENT_TOPICS.Transfer, "0x" + word(from), "0x" + word(to)],
  data: "0x" + word("9"),
  transactionHash: tx(suffix),
  blockNumber: "0x" + block.toString(16),
  logIndex: "0x0"
});
const manifest = { chainId: 56, pinnedBlock: 5, markets: [marketA, marketB] };

test("borrower-only scan filters eth_getLogs to Borrow and RepayBorrow topics", async () => {
  const borrower = "0x7777777777777777777777777777777777777777";
  const borrowLog = {
    address: marketA.address,
    topics: [EVENT_TOPICS.Borrow],
    data: "0x" + [word(borrower), word("1"), word("2"), word("3")].join(""),
    transactionHash: tx("c"),
    blockNumber: "0x2",
    logIndex: "0x0"
  };
  let requestedTopics;
  const result = await scanMarketsBatchRange(async (_method, params) => {
    requestedTopics = params[0].topics[0];
    return [borrowLog];
  }, [marketA], 2, 5, ["Borrow", "RepayBorrow"]);
  assert.deepEqual(requestedTopics, [EVENT_TOPICS.Borrow, EVENT_TOPICS.RepayBorrow]);
  assert.equal(result.logs, 1);
  assert.deepEqual(result.candidates.map(item => item.address), [borrower]);
  assert.deepEqual(Object.keys(result.markets[0].eventCounts), ["Borrow"]);
});

test("batched range queries all market addresses in one eth_getLogs filter", async () => {
  let requestedAddress;
  const logs = [
    transferLog(marketA, fromA, toA, 2, "a"),
    transferLog(marketB, fromB, toB, 4, "b")
  ];
  const result = await scanMarketsBatchRange(async (method, params) => {
    assert.equal(method, "eth_getLogs");
    requestedAddress = params[0].address;
    return logs;
  }, [marketA, marketB], 2, 5);

  assert.deepEqual(requestedAddress, [marketA.address, marketB.address]);
  assert.equal(result.complete, true);
  assert.equal(result.logs, 2);
  assert.equal(result.uniqueCandidates, 4);
  assert.equal(result.markets.find(m => m.address === marketA.address).candidateCount, 2);
  assert.equal(result.markets.find(m => m.address === marketB.address).candidateCount, 2);
});


test("batched scan never treats the emitting vToken contract as a user candidate", async () => {
  const selfTransfer = transferLog(marketA, marketA.address, toA, 2, "f");
  const result = await scanMarketsBatchRange(
    async () => [selfTransfer],
    [marketA], 2, 5
  );
  assert.equal(result.logs, 1);
  assert.equal(result.uniqueCandidates, 1);
  assert.deepEqual(result.candidates.map(item => item.address), [toA]);
  assert.equal(result.markets[0].candidateCount, 1);
});

test("batched scan rejects logs before the market deployment block", async () => {
  await assert.rejects(() => scanMarketsBatchRange(
    async () => [transferLog(marketB, fromB, toB, 3, "c")],
    [marketA, marketB], 2, 5
  ), /outside the requested market\/deployment\/range/);
});

test("batched adaptive scanner splits oversized block ranges", async () => {
  const calls = [];
  const rpc = async (_method, params) => {
    const filter = params[0];
    calls.push(filter);
    const start = Number(BigInt(filter.fromBlock));
    const end = Number(BigInt(filter.toBlock));
    if (end - start > 0) throw new Error("RPC HTTP 413");
    return [];
  };
  const result = await scanMarketsBatchRange(rpc, [marketA, marketB], 2, 5);
  assert.equal(result.addressSplits, 0);
  assert.equal(result.rangeSplits, 3);
  assert.equal(result.rpcLogRequests, 7);
  assert.equal(calls[0].address.length, 2);
});

test("batched adaptive scanner splits address filters when provider rejects arrays", async () => {
  const rpc = async (_method, params) => {
    if (Array.isArray(params[0].address)) throw new Error("too many addresses in address array");
    return [];
  };
  const result = await scanMarketsBatchRange(rpc, [marketA, marketB], 4, 5);
  assert.equal(result.addressSplits, 1);
  assert.equal(result.rpcLogRequests, 3);
});

test("batched checkpoint resumes from the last complete global range", async () => {
  const directory = await mkdtemp(join(tmpdir(), "venus-batched-backfill-"));
  const checkpointPath = join(directory, "checkpoint.json");
  let failSecondChunk = true;
  try {
    const rpc = async (method, params) => {
      if (method === "eth_getCode") {
        const marketAddress = params[0];
        const block = Number(BigInt(params[1]));
        const market = [marketA, marketB].find(item => item.address === marketAddress);
        return block < market.deploymentBlock ? "0x" : "0x6000";
      }
      if (method === "eth_getLogs") {
        const start = Number(BigInt(params[0].fromBlock));
        if (start === 4 && failSecondChunk) throw new Error("temporary RPC failure");
        if (start === 2) return [transferLog(marketA, fromA, toA, 2, "d")];
        if (start === 4) return [transferLog(marketB, fromB, toB, 4, "e")];
        return [];
      }
      throw new Error("unexpected method " + method);
    };

    await assert.rejects(() => runBatchedHistoricalBackfill({
      rpc, manifest, checkpointPath, chunkBlocks: 2, safeBlock: 5
    }), /temporary RPC failure/);

    const saved = JSON.parse(await readFile(checkpointPath, "utf8"));
    assert.equal(saved.cursorBlock, 3);
    assert.equal(Object.keys(saved.accounts).length, 2);

    failSecondChunk = false;
    const resumed = await runBatchedHistoricalBackfill({
      rpc, manifest, checkpointPath, chunkBlocks: 2, safeBlock: 5
    });
    assert.equal(resumed.coverageComplete, true);
    assert.equal(resumed.indexedThrough, 5);
    assert.equal(resumed.candidateCount, 4);
    assert.equal(resumed.markets.length, 2);
    assert.equal(resumed.markets.find(m => m.address === marketB.address).candidateCount, 2);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("batched checkpoint refuses a changed manifest", async () => {
  const directory = await mkdtemp(join(tmpdir(), "venus-batched-manifest-"));
  const checkpointPath = join(directory, "checkpoint.json");
  try {
    const rpc = async (method, params) => {
      if (method === "eth_getCode") {
        const market = [marketA, marketB].find(item => item.address === params[0]);
        return Number(BigInt(params[1])) < market.deploymentBlock ? "0x" : "0x6000";
      }
      if (method === "eth_getLogs") return [];
      throw new Error("unexpected method " + method);
    };
    await runBatchedHistoricalBackfill({
      rpc, manifest, checkpointPath, chunkBlocks: 2, safeBlock: 5
    });
    await assert.rejects(() => runBatchedHistoricalBackfill({
      rpc,
      manifest: { ...manifest, markets: [{ ...marketA, deploymentBlock: 3 }, marketB] },
      checkpointPath, chunkBlocks: 2, safeBlock: 5
    }), /checkpoint|manifest/i);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("paced RPC retries 429 responses", async () => {
  let calls = 0;
  const fakeFetch = async () => {
    calls++;
    if (calls === 1) return new Response("rate limited", { status: 429, headers: { "retry-after": "0.1" } });
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 2, result: "0x38" }), {
      status: 200, headers: { "content-type": "application/json" }
    });
  };
  const rpc = createPacedRpc("https://secret-host.invalid/path?token=hidden", {
    minIntervalMs: 100, maxRetries: 1, fetchImpl: fakeFetch
  });
  assert.equal(await rpc("eth_chainId", []), "0x38");
  assert.equal(calls, 2);
});


test("paced RPC serializes concurrent callers", async () => {
  const starts = [];
  const fakeFetch = async () => {
    starts.push(Date.now());
    await new Promise(resolve => setTimeout(resolve, 10));
    return new Response(JSON.stringify({ jsonrpc: "2.0", id: 1, result: "0x38" }), {
      status: 200, headers: { "content-type": "application/json" }
    });
  };
  const rpc = createPacedRpc("https://rpc.invalid", {
    minIntervalMs: 100, maxRetries: 0, fetchImpl: fakeFetch
  });
  await Promise.all([
    rpc("eth_chainId", []),
    rpc("eth_chainId", []),
    rpc("eth_chainId", [])
  ]);
  assert.equal(starts.length, 3);
  assert.ok(starts[1] - starts[0] >= 90);
  assert.ok(starts[2] - starts[1] >= 90);
});


test("batched scan deduplicates repeated log identities and ignores removed logs", async () => {
  const valid = transferLog(marketA, fromA, toA, 2, "9");
  const removed = { ...transferLog(marketA, fromB, toB, 2, "8"), removed: true };
  const result = await scanMarketsBatchRange(
    async () => [valid, { ...valid }, removed],
    [marketA], 2, 5
  );
  assert.equal(result.logs, 1);
  assert.equal(result.uniqueCandidates, 2);
  assert.equal(result.markets[0].logs, 1);
  assert.equal(result.markets[0].candidateCount, 2);
});

test("batched scan excludes zero-address mint or burn endpoints from candidates", async () => {
  const burn = transferLog(marketA, fromA, "0x0000000000000000000000000000000000000000", 2, "7");
  const result = await scanMarketsBatchRange(
    async () => [burn],
    [marketA], 2, 5
  );
  assert.equal(result.logs, 1);
  assert.deepEqual(result.candidates.map(item => item.address), [fromA]);
});
