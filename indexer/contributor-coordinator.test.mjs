import test from "node:test";
import assert from "node:assert/strict";
import { ContributorCoordinator } from "./contributor-coordinator.mjs";

class MemoryStorage {
  values = new Map();
  async get(key) { return this.values.get(key); }
  async put(key, value) { this.values.set(key, structuredClone(value)); }
  async transaction(fn) { return fn(this); }
}
function makeCoordinator() {
  const storage = new MemoryStorage();
  const coordinator = new ContributorCoordinator({ storage }, { CONTRIBUTOR_COORDINATOR_TOKEN: "x".repeat(40) });
  const call = (path, body, token = "x".repeat(40)) => coordinator.fetch(new Request("https://coordinator.test" + path, {
    method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify(body)
  }));
  return { call, storage };
}
const borrower = "0x1111111111111111111111111111111111111111";
const debtMarket = "0x2222222222222222222222222222222222222222";
const collateralMarket = "0x3333333333333333333333333333333333333333";
const token = "0x4444444444444444444444444444444444444444";
const discovery = {
  chainId: 56, borrower, debtMarket, collateralMarket, episodeId: "episode_0001",
  deviceId: "device_123456", accountId: "account_1234", blockNumber: 141207845, source: "device"
};

test("coordinator rejects requests without its internal service credential", async () => {
  const { call } = makeCoordinator();
  const response = await call("/claim", discovery, "wrong");
  assert.equal(response.status, 401);
});

test("task lease is exclusive and fencing token increases after expiry", async () => {
  const { call, storage } = makeCoordinator();
  const first = await (await call("/lease/acquire", { taskKey: "venus:health:batch01", deviceId: "device_123456", ttlSeconds: 30 })).json();
  assert.equal(first.acquired, true);
  const blocked = await (await call("/lease/acquire", { taskKey: "venus:health:batch01", deviceId: "device_abcdef", ttlSeconds: 30 })).json();
  assert.equal(blocked.acquired, false);
  assert.equal(blocked.lease.deviceId, "device_123456");
  const expired = { ...storage.values.get("lease:venus:health:batch01"), expiresAt: Date.now() - 1 };
  storage.values.set("lease:venus:health:batch01", expired);
  const second = await (await call("/lease/acquire", { taskKey: "venus:health:batch01", deviceId: "device_abcdef", ttlSeconds: 30 })).json();
  assert.equal(second.acquired, true);
  assert.equal(second.lease.fencingToken, first.lease.fencingToken + 1);
});

test("first valid device discovery wins and duplicate devices cannot replace it", async () => {
  const { call } = makeCoordinator();
  const lease = await (await call("/lease/acquire", { taskKey: "venus:health:batch01", deviceId: discovery.deviceId, ttlSeconds: 30 })).json();
  const claimPayload = { ...discovery, taskKey: "venus:health:batch01", fencingToken: lease.lease.fencingToken };
  const first = await (await call("/claim", claimPayload)).json();
  const second = await (await call("/claim", claimPayload)).json();
  assert.equal(first.accepted, true);
  assert.equal(second.accepted, false);
  assert.equal(second.claim.deviceId, "device_123456");
});

test("only the first claimant can create a realized-net-profit ledger entry", async () => {
  const { call } = makeCoordinator();
  const lease = await (await call("/lease/acquire", { taskKey: "venus:health:batch01", deviceId: discovery.deviceId, ttlSeconds: 30 })).json();
  const claim = await (await call("/claim", { ...discovery, taskKey: "venus:health:batch01", fencingToken: lease.lease.fencingToken })).json();
  const settlement = {
    tradeId: "trade_123456", opportunityKey: claim.claim.opportunityKey,
    deviceId: discovery.deviceId, accountId: discovery.accountId, profitToken: token,
    netProfitRaw: "1000000", contributorShareBps: 1500, tradeStatus: "confirmed"
  };
  const denied = await call("/settle", { ...settlement, deviceId: "device_abcdef" });
  assert.equal(denied.status, 400);
  const paid = await (await call("/settle", settlement)).json();
  assert.equal(paid.settlement.contributorAmountRaw, "150000");
  assert.equal(paid.settlement.payoutSubmitted, false);
  const duplicate = await (await call("/settle", settlement)).json();
  assert.equal(duplicate.duplicate, true);
});

test("no ledger entry is created for pending or zero-net-profit trades", async () => {
  const { call, storage } = makeCoordinator();
  const lease = await (await call("/lease/acquire", { taskKey: "venus:health:batch01", deviceId: discovery.deviceId, ttlSeconds: 30 })).json();
  const claim = await (await call("/claim", { ...discovery, taskKey: "venus:health:batch01", fencingToken: lease.lease.fencingToken })).json();
  const base = {
    tradeId: "trade_123456", opportunityKey: claim.claim.opportunityKey,
    deviceId: discovery.deviceId, accountId: discovery.accountId, profitToken: token,
    netProfitRaw: "0", contributorShareBps: 1500, tradeStatus: "confirmed"
  };
  assert.equal((await call("/settle", base)).status, 400);
  assert.equal((await call("/settle", { ...base, netProfitRaw: "1000", tradeStatus: "pending" })).status, 400);
  assert.equal([...storage.values.keys()].filter(key => key.startsWith("settlement:")).length, 0);
});
