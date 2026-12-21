import test from "node:test";
import assert from "node:assert/strict";
import { EVENT_TOPICS, decodeVTokenEventAccount, validateVTokenEventLog } from "./vtoken-events.js";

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

test("Venus Core Mint decodes minter plus three uint256 words", () => {
  const item = log("Mint", [borrower, "1", "2", "3"]);
  assert.equal(decodeVTokenEventAccount(item, "Mint"), "0x" + borrower);
  assert.equal(validateVTokenEventLog(item, "Mint"), true);
  const truncated = log("Mint", [borrower, "1", "2"]);
  assert.equal(validateVTokenEventLog(truncated, "Mint"), false);
});

test("legacy vBNB Mint and Redeem decode their three-word ABI payloads", () => {
  const mint = log("MintLegacy", [borrower, "1", "2"]);
  assert.equal(decodeVTokenEventAccount(mint, "MintLegacy"), "0x" + borrower);
  assert.equal(validateVTokenEventLog(mint, "MintLegacy"), true);
  assert.equal(validateVTokenEventLog(log("MintLegacy", [borrower, "1", "2", "3"]), "MintLegacy"), false);

  const redeem = log("RedeemLegacy", [borrower, "1", "2"]);
  assert.equal(decodeVTokenEventAccount(redeem, "RedeemLegacy"), "0x" + borrower);
  assert.equal(validateVTokenEventLog(redeem, "RedeemLegacy"), true);
  assert.equal(validateVTokenEventLog(log("RedeemLegacy", [borrower, "1", "2", "3"]), "RedeemLegacy"), false);
});

test("Venus Core Redeem decodes redeemer plus three uint256 words", () => {
  const item = log("Redeem", [borrower, "1", "2", "3"]);
  assert.equal(decodeVTokenEventAccount(item, "Redeem"), "0x" + borrower);
  assert.equal(validateVTokenEventLog(item, "Redeem"), true);
  const truncated = log("Redeem", [borrower, "1", "2"]);
  assert.equal(validateVTokenEventLog(truncated, "Redeem"), false);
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
