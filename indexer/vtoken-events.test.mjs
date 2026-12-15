import test from "node:test";
import assert from "node:assert/strict";
import { EVENT_TOPICS, decodeVTokenEventAccount, validateVTokenEventLog } from "./vtoken-events.js";
import { venusKeccak256Hex } from "./venus-liquidator-verifier.js";

const market = "0x1111111111111111111111111111111111111111";
const tx = "0x" + "a".repeat(64);
const borrower = "2222222222222222222222222222222222222222";
const payer = "3333333333333333333333333333333333333333";
const word = value => value.toLowerCase().replace(/^0x/, "").padStart(64, "0");
const log = (name, data) => ({
  address: market,
  topics: [EVENT_TOPICS[name]],
  data: "0x" + data.map(word).join(""),
  transactionHash: tx,
  blockNumber: "0x10",
  logIndex: "0x2"
});

test("Mint and Redeem decode their three non-indexed ABI words", () => {
  for (const name of ["Mint", "Redeem"]) {
    const item = log(name, [borrower, "1", "2"]);
    assert.equal(decodeVTokenEventAccount(item, name), "0x" + borrower);
    assert.equal(validateVTokenEventLog(item, name), true);
  }
});

test("Borrow decodes account from first non-indexed ABI word", () => {
  const item = log("Borrow", [borrower, "1", "2", "3"]);
  assert.equal(decodeVTokenEventAccount(item, "Borrow"), "0x" + borrower);
  assert.equal(validateVTokenEventLog(item, "Borrow"), true);
});

test("RepayBorrow decodes borrower, not payer", () => {
  const item = log("RepayBorrow", [payer, borrower, "1", "2", "3"]);
  assert.equal(decodeVTokenEventAccount(item, "RepayBorrow"), "0x" + borrower);
  assert.equal(validateVTokenEventLog(item, "RepayBorrow"), true);
});

test("rejects malformed ABI lengths, non-zero address padding and topic mismatch", () => {
  const short = log("Borrow", [borrower, "1", "2"]);
  assert.equal(validateVTokenEventLog(short, "Borrow"), false);
  const badAddressWord = log("Borrow", ["0x" + "f".repeat(24) + borrower, "1", "2", "3"]);
  assert.equal(decodeVTokenEventAccount(badAddressWord, "Borrow"), null);
  const wrongTopic = { ...log("Borrow", [borrower, "1", "2", "3"]), topics: [EVENT_TOPICS.Mint] };
  assert.equal(validateVTokenEventLog(wrongTopic, "Borrow"), false);
});

test("rejects invalid transaction metadata and malformed addresses", () => {
  const item = log("Mint", [borrower, "1", "2"]);
  assert.equal(validateVTokenEventLog({ ...item, transactionHash: "0x12" }, "Mint"), false);
  assert.equal(validateVTokenEventLog({ ...item, address: "0x1234" }, "Mint"), false);
});


test("Transfer discovers the recipient from indexed topics", () => {
  const from = "5555555555555555555555555555555555555555";
  const to = "6666666666666666666666666666666666666666";
  const item = {
    address: market,
    topics: [EVENT_TOPICS.Transfer, "0x" + word(from), "0x" + word(to)],
    data: "0x" + word("7"),
    transactionHash: tx,
    blockNumber: "0x10",
    logIndex: "0x3"
  };
  assert.equal(decodeVTokenEventAccount(item, "Transfer"), "0x" + to);
  assert.equal(validateVTokenEventLog(item, "Transfer"), true);
});

test("Transfer burn to zero address is valid but does not create a zero-address candidate", () => {
  const from = "5555555555555555555555555555555555555555";
  const item = {
    address: market,
    topics: [EVENT_TOPICS.Transfer, "0x" + word(from), "0x" + word("0x" + "0".repeat(40))],
    data: "0x" + word("7"),
    transactionHash: tx,
    blockNumber: "0x10",
    logIndex: "0x4"
  };
  assert.equal(validateVTokenEventLog(item, "Transfer"), true);
  assert.equal(decodeVTokenEventAccount(item, "Transfer"), null);
});


test("Transfer discovers both non-zero sender and recipient", async () => {
  const { decodeVTokenEventAccounts } = await import("./vtoken-events.js");
  const from = "5555555555555555555555555555555555555555";
  const to = "6666666666666666666666666666666666666666";
  const item = {
    address: market,
    topics: [EVENT_TOPICS.Transfer, "0x" + word(from), "0x" + word(to)],
    data: "0x" + word("7"),
    transactionHash: tx,
    blockNumber: "0x10",
    logIndex: "0x3"
  };
  assert.deepEqual(decodeVTokenEventAccounts(item, "Transfer"), ["0x" + from, "0x" + to]);
});

test("Transfer mint and burn discover only the non-zero participant", async () => {
  const { decodeVTokenEventAccounts } = await import("./vtoken-events.js");
  const zero = "0x" + "0".repeat(40);
  const account = "7777777777777777777777777777777777777777";
  const mint = {
    topics: [EVENT_TOPICS.Transfer, "0x" + word(zero), "0x" + word(account)],
    data: "0x" + word("1")
  };
  const burn = {
    topics: [EVENT_TOPICS.Transfer, "0x" + word(account), "0x" + word(zero)],
    data: "0x" + word("1")
  };
  assert.deepEqual(decodeVTokenEventAccounts(mint, "Transfer"), ["0x" + account]);
  assert.deepEqual(decodeVTokenEventAccounts(burn, "Transfer"), ["0x" + account]);
});


test("event topic constants match canonical Venus VToken ABI signatures", () => {
  const signatures = {
    Mint: "Mint(address,uint256,uint256)",
    Redeem: "Redeem(address,uint256,uint256)",
    Borrow: "Borrow(address,uint256,uint256,uint256)",
    RepayBorrow: "RepayBorrow(address,address,uint256,uint256,uint256)",
    Transfer: "Transfer(address,address,uint256)"
  };
  const toHex = value => "0x" + Array.from(new TextEncoder().encode(value), byte =>
    byte.toString(16).padStart(2, "0")
  ).join("");
  const mismatches = [];
  for (const [name, signature] of Object.entries(signatures)) {
    const actual = venusKeccak256Hex(toHex(signature));
    if (actual !== EVENT_TOPICS[name]) mismatches.push({
      name,
      expectedInCode: EVENT_TOPICS[name],
      canonicalFromSignature: actual
    });
  }
  assert.deepEqual(mismatches, [], "VToken event topic mismatches: " + JSON.stringify(mismatches));
});
