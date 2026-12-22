import test from "node:test";
import assert from "node:assert/strict";
import { MULTICALL3_ADDRESS, encodeAggregate3CallData, decodeAggregate3Result, multicall3 } from "./multicall3.js";

const word = value => BigInt(value).toString(16).padStart(64, "0");
const bytesResult = (success, data) => {
  const hex = data.slice(2);
  return word(success ? 1 : 0) + word(64) + word(hex.length / 2) +
    hex.padEnd(Math.ceil(hex.length / 64) * 64, "0");
};
const aggregateResult = results => {
  const tuples = results.map(item => bytesResult(item.success, item.data));
  const headSize = tuples.length * 32;
  let offset = headSize;
  const offsets = [];
  for (const tuple of tuples) { offsets.push(word(offset)); offset += tuple.length / 2; }
  const array = word(tuples.length) + offsets.join("") + tuples.join("");
  return "0x" + word(32) + array;
};

test("encodes aggregate3 calls with strict target, calldata and tuple offsets", () => {
  const data = encodeAggregate3CallData([
    { to: "0x1111111111111111111111111111111111111111", data: "0x12345678" },
    { to: "0x2222222222222222222222222222222222222222", data: "0xabcd" }
  ]);
  assert.equal(data.slice(0, 10), "0x82ad56cb");
  assert.equal(data.length % 64, 10);
  assert.throws(() => encodeAggregate3CallData([{ to: "bad", data: "0x" }]), /invalid target/);
});

test("decodes aggregate3 results and fails closed on failed subcalls or malformed lengths", () => {
  const encoded = aggregateResult([
    { success: true, data: "0x12345678" },
    { success: true, data: "0xaabbcc" }
  ]);
  assert.deepEqual(decodeAggregate3Result(encoded, 2), ["0x12345678", "0xaabbcc"]);
  assert.throws(() => decodeAggregate3Result(aggregateResult([
    { success: true, data: "0x12" }, { success: false, data: "0x" }
  ]), 2), /subcall 1 failed/);
  assert.throws(() => decodeAggregate3Result(encoded, 1), /unexpected result count/);
});

test("multicall3 pins each eth_call block and chunks batches at eighty subcalls", async () => {
  const calls = Array.from({ length: 81 }, (_, i) => ({
    to: "0x1111111111111111111111111111111111111111",
    data: "0x" + i.toString(16).padStart(8, "0")
  }));
  const requests = [];
  const rpc = async (method, params) => {
    assert.equal(method, "eth_call");
    assert.equal(params[0].to, MULTICALL3_ADDRESS);
    assert.equal(params[1], "0x1234");
    requests.push(params[0].data);
    const count = requests.length === 1 ? 80 : 1;
    return aggregateResult(Array.from({ length: count }, (_, i) => ({
      success: true, data: "0x" + (i + 1).toString(16).padStart(2, "0")
    })));
  };
  const results = await multicall3(rpc, calls, "0x1234");
  assert.equal(requests.length, 2);
  assert.equal(results.length, 81);
  assert.throws(() => encodeAggregate3CallData([]), /at least one call/);
});

test("refuses Multicall3 reads without a fixed block tag", async () => {
  let invoked = false;
  await assert.rejects(multicall3(async () => { invoked = true; return "0x"; }, [
    { to: "0x1111111111111111111111111111111111111111", data: "0x12345678" }
  ], undefined), /fixed blockTag/);
  assert.equal(invoked, false);
});
