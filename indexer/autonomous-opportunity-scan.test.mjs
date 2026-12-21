import test from "node:test";
import assert from "node:assert/strict";
import {
  buildLiquidationPairs, buildSwapPaths, encodeFlashLiquidateCalldata, minimumProfitRawFromUsdWad, scanAutonomousOpportunityBatch
} from "./autonomous-opportunity-scan.js";
import { venusLiquidatorSelector as selector } from "./venus-liquidator-verifier.js";
import { encodePancakeFlashLiquidateCalldata, requiredPancakeV2Repayment } from "./pancake-flashswap-adapter.js";

const a = "0x1111111111111111111111111111111111111111";
const b = "0x2222222222222222222222222222222222222222";
const c = "0x3333333333333333333333333333333333333333";
const d = "0x4444444444444444444444444444444444444444";
const e = "0x5555555555555555555555555555555555555555";
const fToken = "0x6666666666666666666666666666666666666666";
const g = "0x7777777777777777777777777777777777777777";

test("builds only distinct positive debt/collateral market pairs", () => {
  const pairs = buildLiquidationPairs([
    { market: a, underlying: d, borrowBalanceRaw: "10", underlyingBalanceRaw: "0" },
    { market: b, underlying: e, borrowBalanceRaw: "0", underlyingBalanceRaw: "100" },
    { market: c, underlying: fToken, borrowBalanceRaw: "0", underlyingBalanceRaw: "200" },
    { market: e, underlying: a, borrowBalanceRaw: "0", underlyingBalanceRaw: "0" },
    { market: d, underlying: "native", borrowBalanceRaw: "1", underlyingBalanceRaw: "0" }
  ]);
  assert.deepEqual(pairs.map(x => [x.borrowedMarket, x.collateralMarket]), [[a,b],[a,c]]);
});

test("generates direct and one-bridge routes without repeated endpoints", () => {
  assert.deepEqual(buildSwapPaths(a,b,[c,a,b,c]), [[a,b],[a,c,b]]);
  assert.throws(() => buildSwapPaths(a,a,[]), /invalid or identical/);
});

test("encodes the exact dynamic LiquidationParams tuple for flashLiquidate", () => {
  const data = encodeFlashLiquidateCalldata({
    borrower: a, debtMarket: b, collateralMarket: c, router: d,
    path: [e,d], repayAmountRaw: "5", amountOutMinRaw: "6",
    minProfitRaw: "7", deadline: "1700000120"
  });
  assert.equal(data.slice(0,10), selector("flashLiquidate((address,address,address,address,uint256,address,address[],uint256,uint256,uint256))"));
  const body = data.slice(10);
  const words = body.match(/.{64}/g);
  assert.equal(BigInt("0x"+words[0]), 32n);
  assert.equal("0x"+words[1].slice(-40), a);
  assert.equal("0x"+words[2].slice(-40), b);
  assert.equal("0x"+words[3].slice(-40), b); // flashLoanMarket = debtMarket
  assert.equal("0x"+words[4].slice(-40), c);
  assert.equal(BigInt("0x"+words[5]), 5n);
  assert.equal("0x"+words[6].slice(-40), d);
  assert.equal(BigInt("0x"+words[7]), 320n);
  assert.equal(BigInt("0x"+words[8]), 6n);
  assert.equal(BigInt("0x"+words[9]), 7n);
  assert.equal(BigInt("0x"+words[10]), 1700000120n);
  assert.equal(BigInt("0x"+words[11]), 2n);
  assert.equal("0x"+words[12].slice(-40), e);
  assert.equal("0x"+words[13].slice(-40), d);
});


test("encodes exact Pancake V2 flashLiquidate factory and dynamic Params tuple", () => {
  const data = encodePancakeFlashLiquidateCalldata({
    factory: a, borrower: b, debtMarket: c, collateralMarket: d,
    pairToken: e, router: fToken, path: [a, e, fToken],
    repayAmountRaw: "1000", amountOutMinRaw: "1200",
    minProfitRaw: "5", deadline: "1700000120"
  });
  assert.equal(data.slice(0,10), selector("flashLiquidate(address,(address,address,address,address,address,address[],uint256,uint256,uint256,uint256))"));
  const words = data.slice(10).match(/.{64}/g);
  assert.equal("0x"+words[0].slice(-40), a);
  assert.equal(BigInt("0x"+words[1]), 64n);
  assert.equal("0x"+words[2].slice(-40), b);
  assert.equal("0x"+words[3].slice(-40), c);
  assert.equal("0x"+words[4].slice(-40), d);
  assert.equal("0x"+words[5].slice(-40), e);
  assert.equal("0x"+words[6].slice(-40), fToken);
  assert.equal(BigInt("0x"+words[7]), 320n);
  assert.equal(BigInt("0x"+words[8]), 1000n);
  assert.equal(BigInt("0x"+words[9]), 1200n);
  assert.equal(BigInt("0x"+words[10]), 5n);
  assert.equal(BigInt("0x"+words[11]), 1700000120n);
  assert.equal(BigInt("0x"+words[12]), 3n);
  assert.equal("0x"+words[13].slice(-40), a);
  assert.equal("0x"+words[14].slice(-40), e);
  assert.equal("0x"+words[15].slice(-40), fToken);
});

test("calculates Pancake V2 same-token repayment with ceiling rounding", () => {
  assert.equal(requiredPancakeV2Repayment("1000"), 1003n);
  assert.equal(requiredPancakeV2Repayment("10000"), 10026n);
  assert.throws(() => requiredPancakeV2Repayment("0"), /positive/);
});

test("converts a positive USD-WAD minimum into debt-token raw units with upward rounding", () => {
  const WAD = 10n ** 18n;
  assert.equal(minimumProfitRawFromUsdWad((5n * WAD).toString(), (2n * WAD).toString()), 25n * 10n ** 17n);
  assert.equal(minimumProfitRawFromUsdWad("1", (3n * WAD).toString()), 1n);
  assert.throws(() => minimumProfitRawFromUsdWad("0", WAD.toString()), /must be positive/);
});

test("autonomous scan stays inactive when executor configuration is absent", async () => {
  const result = await scanAutonomousOpportunityBatch({
    rpc: async () => { throw new Error("RPC must not be called"); },
    blockTag: "0x1234",
    candidates: [a],
    executor: "",
    executorCaller: "",
    allowedRouters: [],
    maxFeePerGasWei: "1"
  });
  assert.equal(result.status, "not_configured");
  assert.equal(result.execution, "disabled");
  assert.deepEqual(result.results, []);
});


test("opportunity scan resumes at the exact next router/path/pair without skips or duplicates", async () => {
  const seen = [];
  const args = {
    rpc: async (method) => method === "eth_getBlockByNumber" ? { timestamp: "0x65a00000" } : null,
    blockTag: "0x1234",
    candidates: [a],
    executor: a,
    executorCaller: b,
    allowedRouters: [c, d],
    bridgeTokens: [g],
    maxFeePerGasWei: "1",
    maxChecks: 3,
    readers: {
      readAccruedAccountPositions: async () => ({
        positions: [
          { market: a, underlying: d, borrowBalanceRaw: "10", underlyingBalanceRaw: "0" },
          { market: b, underlying: e, borrowBalanceRaw: "0", underlyingBalanceRaw: "100" },
          { market: c, underlying: fToken, borrowBalanceRaw: "0", underlyingBalanceRaw: "200" }
        ]
      })
    },
    screenCandidate: async (input) => {
      seen.push([input.borrowedMarket, input.collateralMarket, input.router, input.swapPath.join(",")].join("|"));
      return { status: "screened_not_profitable", borrower: input.borrower };
    }
  };
  let cursor;
  let completed = false;
  for (let page = 0; page < 5; page++) {
    const result = await scanAutonomousOpportunityBatch({ ...args, resumeCursor: cursor });
    cursor = result.continuationCursor;
    completed = result.completed;
    if (completed) break;
  }
  assert.equal(completed, true);
  assert.equal(seen.length, 8);
  assert.equal(new Set(seen).size, 8);
});

test("opportunity scan marks exact-budget final route complete without a redundant cursor", async () => {
  let checks = 0;
  const result = await scanAutonomousOpportunityBatch({
    rpc: async (method) => method === "eth_getBlockByNumber" ? { timestamp: "0x65a00000" } : null,
    blockTag: "0x1234",
    candidates: [a],
    executor: a,
    executorCaller: b,
    allowedRouters: [c, d],
    bridgeTokens: [g],
    maxFeePerGasWei: "1",
    maxChecks: 8,
    readers: {
      readAccruedAccountPositions: async () => ({
        positions: [
          { market: a, underlying: d, borrowBalanceRaw: "10", underlyingBalanceRaw: "0" },
          { market: b, underlying: e, borrowBalanceRaw: "0", underlyingBalanceRaw: "100" },
          { market: c, underlying: fToken, borrowBalanceRaw: "0", underlyingBalanceRaw: "200" }
        ]
      })
    },
    screenCandidate: async () => { checks++; return { status: "screened_not_profitable" }; }
  });
  assert.equal(checks, 8);
  assert.equal(result.completed, true);
  assert.equal(result.continuationCursor, null);
});


test("rejects malformed continuation cursors instead of silently restarting at index zero", async () => {
  const base = {
    rpc: async () => null, blockTag: "0x1234", candidates: [a],
    executor: a, executorCaller: b, allowedRouters: [c, d], maxFeePerGasWei: "1",
    readers: { readAccruedAccountPositions: async () => ({ positions: [
      { market: a, underlying: d, borrowBalanceRaw: "10", underlyingBalanceRaw: "0" },
      { market: b, underlying: e, borrowBalanceRaw: "0", underlyingBalanceRaw: "100" }
    ] }) },
    screenCandidate: async () => ({ status: "screened_not_profitable" })
  };
  const cursor = { candidateIndex: 0, pairIndex: 0, pathIndex: 0, routerIndex: 0, candidates: [a], blockTag: "0x1234" };
  await assert.rejects(
    scanAutonomousOpportunityBatch({ ...base, resumeCursor: { ...cursor, candidateIndex: 9 } }),
    /malformed or does not match/
  );
  await assert.rejects(
    scanAutonomousOpportunityBatch({ ...base, resumeCursor: { ...cursor, pairIndex: 9 } }),
    /pairIndex is outside/
  );
  await assert.rejects(
    scanAutonomousOpportunityBatch({ ...base, resumeCursor: { ...cursor, pathIndex: 9 } }),
    /pathIndex is outside/
  );
  await assert.rejects(
    scanAutonomousOpportunityBatch({ ...base, resumeCursor: { ...cursor, routerIndex: 2 } }),
    /routerIndex is outside/
  );
  await assert.rejects(
    scanAutonomousOpportunityBatch({ ...base, resumeCursor: { ...cursor, blockTag: "0x9999" } }),
    /malformed or does not match/
  );
});
