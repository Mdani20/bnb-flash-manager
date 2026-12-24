import test from "node:test";
import assert from "node:assert/strict";
import { selectWatcherAddresses } from "./fresh-watchlist-screen.js";

const a = "0x1111111111111111111111111111111111111111";
const b = "0x2222222222222222222222222222222222222222";
const c = "0x3333333333333333333333333333333333333333";

test("prioritizes live shortfall candidates, deduplicates, and caps the batch", () => {
  const selected = selectWatcherAddresses({
    candidates: [{ address: a }, { address: b }],
    tracked: [{ address: b }, { address: c }]
  }, 3);
  assert.deepEqual(selected, [a, b, c]);
});

test("rejects unsafe batch sizes and ignores malformed addresses", () => {
  assert.deepEqual(selectWatcherAddresses({
    candidates: [{ address: "bad" }, { address: a }],
    tracked: [{ address: "0x0000000000000000000000000000000000000000" }]
  }, 5), [a]);
  assert.throws(() => selectWatcherAddresses({}, 26), /1 and 25/);
});
