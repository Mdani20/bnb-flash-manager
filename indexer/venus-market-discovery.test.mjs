import test from "node:test";
import assert from "node:assert/strict";
import { decodeAddressArray, decodeAbiString, getCoreMarketsFromComptroller } from "./venus-market-discovery.js";
import { venusLiquidatorSelector as selector } from "./venus-liquidator-verifier.js";

const comptroller = "0xfd36e2c2a6789db23113685031d7f16329158384";
const a = "0x1111111111111111111111111111111111111111";
const b = "0x2222222222222222222222222222222222222222";
const word = n => BigInt(n).toString(16).padStart(64, "0");
const addressWord = value => value.slice(2).toLowerCase().padStart(64, "0");

test("decodes Comptroller getAllMarkets dynamic address array", () => {
  const data = "0x" + word(32) + word(2) + addressWord(a) + addressWord(b);
  assert.deepEqual(decodeAddressArray(data), [a,b]);
});
test("decodes ABI dynamic market symbol", () => {
  const data = "0x" + word(32) + word(5) + Buffer.from("vCAKE").toString("hex").padEnd(64,"0");
  assert.equal(decodeAbiString(data), "vCAKE");
});
test("rejects malformed and duplicate market lists", () => {
  assert.throws(() => decodeAddressArray("0x1234"), /Malformed ABI/);
  assert.throws(() => decodeAddressArray("0x" + word(32) + word(2) + addressWord(a) + addressWord(a)), /duplicate/);
});
test("uses the pinned Comptroller list and caches known symbols", async () => {
  const calls = [];
  const rpc = async (method, params) => {
    calls.push({method,params});
    if (method === "eth_call" && params[0].data === selector("getAllMarkets()")) return "0x" + word(32) + word(2) + addressWord(a) + addressWord(b);
    if (method === "eth_call" && params[0].data === selector("symbol()") && params[0].to === b) {
      return "0x" + word(32) + word(5) + Buffer.from("vCAKE").toString("hex").padEnd(64,"0");
    }
    throw new Error("Unexpected RPC");
  };
  const db = { prepare: () => ({ all: async () => ({results:[{address:a,symbol:"vBNB"}]}) }) };
  const result = await getCoreMarketsFromComptroller({rpc,db,comptroller,blockTag:"0x1234"});
  assert.deepEqual(result,[{address:a,symbol:"vBNB"},{address:b,symbol:"vCAKE"}]);
  assert.deepEqual(result.changedMarkets,[{address:b,symbol:"vCAKE"}]);
  assert.equal(Object.keys(result).includes("changedMarkets"),false);
  assert.equal(calls.length,2);
  assert.equal(calls[0].params[1],"0x1234");
  assert.equal(calls[1].params[1],"0x1234");
});

test("does not mark unchanged cached market symbols for D1 upsert", async () => {
  const rpc = async (method, params) => {
    if (method === "eth_call" && params[0].data === selector("getAllMarkets()")) {
      return "0x" + word(32) + word(2) + addressWord(a) + addressWord(b);
    }
    throw new Error("Cached symbols should not require symbol RPC");
  };
  const db = { prepare: () => ({ all: async () => ({results:[
    {address:a,symbol:"vBNB"},{address:b,symbol:"vCAKE"}
  ]}) }) };
  const result = await getCoreMarketsFromComptroller({rpc,db,comptroller,blockTag:"0x1234"});
  assert.deepEqual(result,[{address:a,symbol:"vBNB"},{address:b,symbol:"vCAKE"}]);
  assert.deepEqual(result.changedMarkets,[]);
});
