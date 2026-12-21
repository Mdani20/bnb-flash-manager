import test from "node:test";
import assert from "node:assert/strict";
import { runBounded } from "./bounded-concurrency.js";
import { summarizeSnapshotCoherence } from "./snapshot-coherence.js";
import { rankVerifiedOpportunities } from "./opportunity-ranking.js";

const a = "0x" + "a".repeat(40), b = "0x" + "b".repeat(40), c = "0x" + "c".repeat(40);

test("bounded fan-out preserves order and isolates individual failures", async () => {
  const results = await runBounded([3,2,1], async value => {
    if (value === 2) throw new Error("provider timeout");
    return value * 2;
  }, 2);
  assert.deepEqual(results, [
    {status:"fulfilled",value:6},
    {status:"rejected",error:"provider timeout"},
    {status:"fulfilled",value:2}
  ]);
  await assert.rejects(() => runBounded([], async () => {}, 33), /concurrency/);
});

test("snapshot audit separates missing, mismatched and same-block rows", () => {
  const result = summarizeSnapshotCoherence([
    {address:a,health_block_number:100,position_block_number:100},
    {address:b,health_block_number:100,position_block_number:99},
    {address:c,health_block_number:null,position_block_number:null}
  ]);
  assert.equal(result.coherent,1);
  assert.equal(result.mismatched,1);
  assert.equal(result.missingHealth,1);
  assert.equal(result.latestHealthBlock,100);
  assert.equal(result.latestCoherentBlock,100);
  assert.equal(result.complete,false);
});

test("opportunity ranking accepts only verified positive-net candidates", () => {
  const result = rankVerifiedOpportunities([
    {candidateId:"low",eligibilityVerified:true,simulationVerified:true,netProfitRaw:"10",riskScore:5},
    {candidateId:"high",eligibilityVerified:true,simulationVerified:true,netProfitRaw:"100",riskScore:20},
    {candidateId:"unsafe",eligibilityVerified:false,simulationVerified:true,netProfitRaw:"999",riskScore:1}
  ]);
  assert.deepEqual(result.ranked.map(x=>x.candidateId),["high","low"]);
  assert.equal(result.rejected.length,1);
  assert.equal(result.execution,"disabled");
});
