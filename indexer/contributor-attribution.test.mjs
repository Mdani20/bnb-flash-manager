import test from "node:test";
import assert from "node:assert/strict";
import { buildOpportunityKey, validateDeviceDiscovery, calculateContributorSettlement } from "./contributor-attribution.mjs";

const borrower = "0x1111111111111111111111111111111111111111";
const debtMarket = "0x2222222222222222222222222222222222222222";
const collateralMarket = "0x3333333333333333333333333333333333333333";
const token = "0x4444444444444444444444444444444444444444";

test("opportunity identity is stable across scanners and block heights within one episode", () => {
  const a = buildOpportunityKey({ chainId: 56, borrower, debtMarket, collateralMarket, episodeId: "episode_0001" });
  const b = buildOpportunityKey({ chainId: "56", borrower: borrower.toUpperCase(), debtMarket, collateralMarket, episodeId: "episode_0001" });
  assert.equal(a, b);
});

test("rejects non-BNB chain, malformed addresses, same market and missing episode", () => {
  assert.throws(() => buildOpportunityKey({ chainId: 1, borrower, debtMarket, collateralMarket, episodeId: "episode_0001" }), /BNB Chain/);
  assert.throws(() => buildOpportunityKey({ chainId: 56, borrower: "bad", debtMarket, collateralMarket, episodeId: "episode_0001" }), /borrower/);
  assert.throws(() => buildOpportunityKey({ chainId: 56, borrower, debtMarket, collateralMarket: debtMarket, episodeId: "episode_0001" }), /different/);
  assert.throws(() => buildOpportunityKey({ chainId: 56, borrower, debtMarket, collateralMarket }), /episodeId/);
});

test("only device-originated pinned-block discovery records qualify for attribution", () => {
  const record = validateDeviceDiscovery({
    chainId: 56, borrower, debtMarket, collateralMarket, episodeId: "episode_0001",
    deviceId: "device_123456", accountId: "account_1234", blockNumber: 141207845,
    source: "device", blockHash: "0x" + "a".repeat(64), submittedAt: "client-time-is-ignored"
  });
  assert.equal(record.blockNumber, 141207845);
  assert.equal(record.submittedAt, null);
  assert.equal(record.deviceId, "device_123456");
  assert.throws(() => validateDeviceDiscovery({ ...record, source: "cloud" }), /device-originated/);
  assert.throws(() => validateDeviceDiscovery({ ...record, source: "device", blockNumber: 0 }), /blockNumber/);
});

test("settlement allocates only realized net profit to the discovering device", () => {
  const result = calculateContributorSettlement({
    tradeId: "trade_123456", opportunityKey: "56:" + borrower + ":" + debtMarket + ":" + collateralMarket + ":episode_0001",
    deviceId: "device_123456", accountId: "account_1234", profitToken: token,
    netProfitRaw: "1000000", contributorShareBps: 1500, tradeStatus: "confirmed"
  });
  assert.equal(result.contributorAmountRaw, "150000");
  assert.equal(result.platformAmountRaw, "850000");
  assert.equal(result.status, "payable_ledger_only");
  assert.equal(result.payoutSubmitted, false);
});

test("rejects pending, failed, gross-only, zero-profit and excessive-share settlements", () => {
  const base = {
    tradeId: "trade_123456", opportunityKey: "56:" + borrower + ":" + debtMarket + ":" + collateralMarket + ":episode_0001",
    deviceId: "device_123456", accountId: "account_1234", profitToken: token,
    netProfitRaw: "1000000", contributorShareBps: 1500, tradeStatus: "pending"
  };
  assert.throws(() => calculateContributorSettlement(base), /confirmed/);
  assert.throws(() => calculateContributorSettlement({ ...base, tradeStatus: "confirmed", netProfitRaw: "0" }), /positive/);
  assert.throws(() => calculateContributorSettlement({ ...base, tradeStatus: "confirmed", contributorShareBps: 6000 }), /basis points/);
  assert.throws(() => calculateContributorSettlement({ ...base, tradeStatus: "confirmed", netProfitRaw: "100" , contributorShareBps: 1 }), /too small/);
});
