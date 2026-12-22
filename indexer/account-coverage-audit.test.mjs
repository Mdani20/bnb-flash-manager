import test from "node:test";
import assert from "node:assert/strict";
import { summarizeAccountCoverage } from "./account-coverage-audit.js";

const a = "0x" + "1".repeat(40);
const b = "0x" + "2".repeat(40);
const c = "0x" + "3".repeat(40);
const d = "0x" + "4".repeat(40);

test("coverage keeps unscanned and mismatched snapshots indeterminate", () => {
  const result = summarizeAccountCoverage([
    { address:a, health_block_number:100, position_block_number:100, error_code:"0", health_status:"shortfall", debt_market_count:1, collateral_market_count:2 },
    { address:b, health_block_number:100, position_block_number:99, error_code:"0", health_status:"healthy", debt_market_count:0, collateral_market_count:1 },
    { address:c, health_block_number:null, position_block_number:null },
    { address:d, health_block_number:100, position_block_number:100, error_code:"7", health_status:"protocol_error", debt_market_count:0, collateral_market_count:0 }
  ]);
  assert.equal(result.totalCandidates, 4);
  assert.equal(result.evaluated, 3);
  assert.equal(result.neverEvaluated, 1);
  assert.equal(result.sameBlockPositions, 2);
  assert.equal(result.missingSameBlockPositions, 1);
  assert.equal(result.shortfallWithDebtAndCollateral, 1);
  assert.equal(result.healthy, 0);
  assert.equal(result.protocolErrors, 1);
  assert.equal(result.indeterminate, 3);
  assert.equal(result.claimsComplete, false);
});

test("empty coverage is safe and does not claim completeness", () => {
  const result = summarizeAccountCoverage([]);
  assert.equal(result.coveragePercent, 0);
  assert.equal(result.claimsComplete, false);
});

test("duplicate or malformed accounts are rejected", () => {
  assert.throws(() => summarizeAccountCoverage([{address:a},{address:a}]), /Duplicate/);
  assert.throws(() => summarizeAccountCoverage([{address:"bad"}]), /Invalid/);
});
