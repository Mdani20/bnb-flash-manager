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
  const request = (path, body, authorization) => coordinator.fetch(new Request("https://coordinator.test" + path, {
    method: "POST", headers: { authorization, "content-type": "application/json" }, body: JSON.stringify(body)
  }));
  const serviceCall = (path, body) => request(path, body, "Bearer " + "x".repeat(40));
  return { request, serviceCall, storage };
}
const borrower = "0x1111111111111111111111111111111111111111";
const debtMarket = "0x2222222222222222222222222222222222222222";
const collateralMarket = "0x3333333333333333333333333333333333333333";
const discovery = {
  chainId: 56, borrower, debtMarket, collateralMarket, episodeId: "episode_0001",
  blockNumber: 141207845, source: "device"
};
async function enroll(h, deviceId = "device_123456", accountId = "account_1234") {
  const result = await (await h.serviceCall("/device/enroll", { deviceId, accountId })).json();
  assert.ok(result.deviceToken);
  return result.deviceToken;
}
function deviceCall(h, path, body, token) {
  return h.request(path, body, "Device " + token);
}

test("service enrollment is protected and issues a per-device credential", async () => {
  const h = makeCoordinator();
  assert.equal((await h.request("/device/enroll", { deviceId: "device_123456", accountId: "account_1234" }, "Bearer wrong")).status, 401);
  const token = await enroll(h);
  assert.match(token, /^[a-f0-9]{64}$/);
  assert.equal([...h.storage.values.keys()].some(key => key.includes(token)), false);
});

test("client-supplied device/account IDs cannot override credential identity", async () => {
  const h = makeCoordinator();
  const token = await enroll(h);
  const lease = await (await deviceCall(h, "/lease/acquire", {
    taskKey: "venus:health:batch01", deviceId: "device_attacker", accountId: "account_attacker", ttlSeconds: 30
  }, token)).json();
  assert.equal(lease.lease.deviceId, "device_123456");
  assert.equal(lease.lease.accountId, "account_1234");
});

test("task lease is exclusive and fencing token increases after expiry", async () => {
  const h = makeCoordinator();
  const firstToken = await enroll(h);
  const secondToken = await enroll(h, "device_abcdef", "account_5678");
  const first = await (await deviceCall(h, "/lease/acquire", { taskKey: "venus:health:batch01", ttlSeconds: 30 }, firstToken)).json();
  assert.equal(first.acquired, true);
  const blocked = await (await deviceCall(h, "/lease/acquire", { taskKey: "venus:health:batch01", ttlSeconds: 30 }, secondToken)).json();
  assert.equal(blocked.acquired, false);
  assert.equal(blocked.lease.deviceId, "device_123456");
  const expired = { ...h.storage.values.get("lease:venus:health:batch01"), expiresAt: Date.now() - 1 };
  h.storage.values.set("lease:venus:health:batch01", expired);
  const second = await (await deviceCall(h, "/lease/acquire", { taskKey: "venus:health:batch01", ttlSeconds: 30 }, secondToken)).json();
  assert.equal(second.acquired, true);
  assert.equal(second.lease.fencingToken, first.lease.fencingToken + 1);
});

test("only authenticated device can claim and duplicate claims cannot replace attribution", async () => {
  const h = makeCoordinator();
  const token = await enroll(h);
  const lease = await (await deviceCall(h, "/lease/acquire", { taskKey: "venus:health:batch01" }, token)).json();
  const claimPayload = { ...discovery, taskKey: "venus:health:batch01", fencingToken: lease.lease.fencingToken };
  const first = await (await deviceCall(h, "/claim", claimPayload, token)).json();
  const second = await (await deviceCall(h, "/claim", claimPayload, token)).json();
  assert.equal(first.accepted, true);
  assert.equal(second.accepted, false);
  assert.equal(second.claim.deviceId, "device_123456");
  assert.equal(second.claim.accountId, "account_1234");
});

test("revoked device credentials are rejected", async () => {
  const h = makeCoordinator();
  const token = await enroll(h);
  const hash = [...h.storage.values.keys()].find(key => key.startsWith("device-token:")).slice("device-token:".length);
  assert.equal((await h.serviceCall("/device/revoke", { tokenHash: hash })).status, 200);
  assert.equal((await deviceCall(h, "/lease/acquire", { taskKey: "venus:health:batch01" }, token)).status, 401);
});

test("device cannot settle and service settlement requires an existing first-device claim", async () => {
  const h = makeCoordinator();
  const token = await enroll(h);
  const payload = { opportunityKey: "56:0x1111111111111111111111111111111111111111:0x2222222222222222222222222222222222222222:0x3333333333333333333333333333333333333333:episode_0001",
    txHash: "0x" + "9".repeat(64), tradeStatus: "confirmed", netProfitRaw: "999999999" };
  assert.equal((await deviceCall(h, "/settle", payload, token)).status, 401);
  assert.equal((await h.serviceCall("/settle", payload)).status, 404);
  assert.equal([...h.storage.values.keys()].some(key => key.startsWith("settlement:")), false);
});
