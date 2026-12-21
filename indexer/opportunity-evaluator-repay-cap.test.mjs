import test from "node:test";
import assert from "node:assert/strict";
import { isWithinOptionalRepayCap } from "./opportunity-evaluator.js";

test("omitted or zero repay cap allows protocol-sized notionals", () => {
  assert.equal(isWithinOptionalRepayCap("999999999999999999999"), true);
  assert.equal(isWithinOptionalRepayCap("999999999999999999999", "0"), true);
});

test("a positive optional repay cap remains enforceable when explicitly configured", () => {
  assert.equal(isWithinOptionalRepayCap("100", "100"), true);
  assert.equal(isWithinOptionalRepayCap("101", "100"), false);
});

test("negative or malformed repay caps fail closed", () => {
  assert.throws(() => isWithinOptionalRepayCap("100", "-1"));
  assert.throws(() => isWithinOptionalRepayCap("100", "not-a-number"));
});
