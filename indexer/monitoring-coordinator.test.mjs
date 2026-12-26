import test from "node:test";
import assert from "node:assert/strict";
import { MonitoringCoordinator } from "./monitoring-coordinator.mjs";

class MemoryStorage {
  constructor() { this.data = new Map(); }
  async get(key) { return this.data.get(key) ?? null; }
  async put(key, value) { this.data.set(key, structuredClone(value)); }
  async list({ prefix = "" } = {}) {
    return new Map([...this.data.entries()].filter(([key]) => key.startsWith(prefix)).map(([k,v])=>[k,structuredClone(v)]));
  }
  async transaction(fn) {
    const copy = new Map([...this.data.entries()].map(([k,v])=>[k,structuredClone(v)]));
    const tx = {
      get: async key => copy.get(key) ?? null,
      put: async (key,value) => copy.set(key,structuredClone(value)),
      delete: async key => copy.delete(key),
      list: async ({prefix=""}={}) => new Map([...copy.entries()].filter(([key])=>key.startsWith(prefix)))
    };
    const result = await fn(tx);
    this.data = copy;
    return result;
  }
}
function env() { return { ADMIN_TOKEN: "a".repeat(40) }; }
function request(path, body, auth = "Bearer " + "a".repeat(40)) {
  return new Request("https://unit.test" + path, { method: "POST", headers: { authorization: auth, "content-type": "application/json" }, body: JSON.stringify(body) });
}
async function enroll(coordinator, nodeId = "desktop-node-01", role = "desktop") {
  const response = await coordinator.fetch(request("/admin/enroll", { nodeId, role }));
  const body = await response.json();
  assert.equal(response.status, 201);
  return body.deviceToken;
}

test("enrollment requires service auth and returns a one-time device token", async () => {
  const coordinator = new MonitoringCoordinator({ storage: new MemoryStorage() }, env());
  const denied = await coordinator.fetch(request("/admin/enroll", { nodeId: "desktop-node-01", role: "desktop" }, "Bearer wrong"));
  assert.equal(denied.status, 401);
  const token = await enroll(coordinator);
  assert.match(token, /^[a-f0-9]{64}$/);
});

test("one queued task is leased to one node; a second node cannot claim it until expiry", async () => {
  const coordinator = new MonitoringCoordinator({ storage: new MemoryStorage() }, env());
  const tokenA = await enroll(coordinator, "desktop-node-01");
  const tokenB = await enroll(coordinator, "laptop-node-01", "laptop");
  const task = { taskId: "rpc-health-0001", taskType: "rpc_health", payload: { chainId: 56, probe: "chain_identity" } };
  assert.equal((await coordinator.fetch(request("/admin/tasks", task))).status, 201);
  const first = await coordinator.fetch(request("/node/next", {}, "Device " + tokenA));
  const firstBody = await first.json();
  assert.equal(firstBody.task.taskId, task.taskId);
  const second = await coordinator.fetch(request("/node/next", {}, "Device " + tokenB));
  assert.equal((await second.json()).task, null);
});

test("android observer cannot claim work", async () => {
  const coordinator = new MonitoringCoordinator({ storage: new MemoryStorage() }, env());
  const token = await enroll(coordinator, "android-node-01", "android-observer");
  const response = await coordinator.fetch(request("/node/next", {}, "Device " + token));
  assert.equal((await response.json()).reason, "observer_only");
});

test("task validation rejects broad block ranges and non-BNB tasks", async () => {
  const coordinator = new MonitoringCoordinator({ storage: new MemoryStorage() }, env());
  const tooWide = await coordinator.fetch(request("/admin/tasks", {
    taskId: "borrower-health-01", taskType: "borrower_health",
    payload: { chainId: 56, account: "0x" + "1".repeat(40), fromBlock: 100, toBlock: 300 }
  }));
  assert.equal(tooWide.status, 400);
  const wrongChain = await coordinator.fetch(request("/admin/tasks", {
    taskId: "rpc-health-0002", taskType: "rpc_health", payload: { chainId: 1, probe: "chain_identity" }
  }));
  assert.equal(wrongChain.status, 400);
});

test("completion requires matching unexpired lease, fencing token and pinned BNB block", async () => {
  const coordinator = new MonitoringCoordinator({ storage: new MemoryStorage() }, env());
  const token = await enroll(coordinator);
  await coordinator.fetch(request("/admin/tasks", {
    taskId: "rpc-health-0003", taskType: "rpc_health", payload: { chainId: 56, probe: "chain_identity" }
  }));
  const claim = await (await coordinator.fetch(request("/node/next", {}, "Device " + token))).json();
  const bad = await coordinator.fetch(request("/node/complete", {
    taskId: claim.task.taskId, leaseToken: claim.task.leaseToken, fencingToken: claim.task.fencingToken,
    result: { chainId: 1, blockNumber: 123 }
  }, "Device " + token));
  assert.equal(bad.status, 400);
  const good = await coordinator.fetch(request("/node/complete", {
    taskId: claim.task.taskId, leaseToken: claim.task.leaseToken, fencingToken: claim.task.fencingToken,
    result: { chainId: 56, blockNumber: 123, rpcChainId: 56 }
  }, "Device " + token));
  assert.equal(good.status, 200);
  const stale = await coordinator.fetch(request("/node/complete", {
    taskId: claim.task.taskId, leaseToken: claim.task.leaseToken, fencingToken: claim.task.fencingToken,
    result: { chainId: 56, blockNumber: 123 }
  }, "Device " + token));
  assert.equal(stale.status, 409);
});


test("expired lease is reclaimed with a higher fencing token", async () => {
  const coordinator = new MonitoringCoordinator({ storage: new MemoryStorage() }, env());
  const tokenA = await enroll(coordinator, "desktop-node-02");
  const tokenB = await enroll(coordinator, "laptop-node-02", "laptop");
  const originalNow = Date.now;
  let clock = 1_800_000_000_000;
  Date.now = () => clock;
  try {
    await coordinator.fetch(request("/admin/tasks", {
      taskId: "rpc-health-lease-01", taskType: "rpc_health", payload: { chainId: 56, probe: "chain_identity" }
    }));
    const first = await (await coordinator.fetch(request("/node/next", {}, "Device " + tokenA))).json();
    clock += 91_000;
    const second = await (await coordinator.fetch(request("/node/next", {}, "Device " + tokenB))).json();
    assert.equal(second.task.taskId, first.task.taskId);
    assert.ok(second.task.fencingToken > first.task.fencingToken);
    const stale = await coordinator.fetch(request("/node/complete", {
      taskId: first.task.taskId, leaseToken: first.task.leaseToken, fencingToken: first.task.fencingToken,
      result: { chainId: 56, blockNumber: 100 }
    }, "Device " + tokenA));
    assert.equal(stale.status, 409);
  } finally {
    Date.now = originalNow;
  }
});

test("revoked node credentials are rejected", async () => {
  const coordinator = new MonitoringCoordinator({ storage: new MemoryStorage() }, env());
  const token = await enroll(coordinator, "desktop-node-03");
  const revoked = await coordinator.fetch(request("/admin/revoke", { nodeId: "desktop-node-03" }));
  assert.equal(revoked.status, 200);
  const heartbeat = await coordinator.fetch(request("/node/heartbeat", {}, "Device " + token));
  assert.equal(heartbeat.status, 401);
});

test("duplicate task IDs cannot silently change payload", async () => {
  const coordinator = new MonitoringCoordinator({ storage: new MemoryStorage() }, env());
  const first = await coordinator.fetch(request("/admin/tasks", {
    taskId: "borrower-health-dup", taskType: "borrower_health", payload: { chainId: 56, account: "0x" + "1".repeat(40), blockNumber: 123 }
  }));
  assert.equal(first.status, 201);
  const second = await coordinator.fetch(request("/admin/tasks", {
    taskId: "borrower-health-dup", taskType: "borrower_health", payload: { chainId: 56, account: "0x" + "2".repeat(40), blockNumber: 123 }
  }));
  assert.equal(second.status, 400);
});


test("borrower task cooldown prevents every watcher tick from duplicating node work", async () => {
  const coordinator = new MonitoringCoordinator({ storage: new MemoryStorage() }, env());
  await enroll(coordinator, "desktop-node-04");
  const account = "0x" + "3".repeat(40);
  const first = await coordinator.fetch(request("/admin/tasks", {
    taskId: "borrower-health-100-33333333", taskType: "borrower_health",
    payload: { chainId: 56, account, blockNumber: 100 }
  }));
  assert.equal(first.status, 201);
  const second = await coordinator.fetch(request("/admin/tasks", {
    taskId: "borrower-health-101-33333333", taskType: "borrower_health",
    payload: { chainId: 56, account, blockNumber: 101 }
  }));
  assert.equal(second.status, 200);
  assert.equal((await second.json()).throttled, true);
});


test("unclaimed borrower tasks expire instead of creating a stale backlog", async () => {
  const coordinator = new MonitoringCoordinator({ storage: new MemoryStorage() }, env());
  const token = await enroll(coordinator, "desktop-node-05");
  const originalNow = Date.now;
  let clock = 1_800_000_000_000;
  Date.now = () => clock;
  try {
    await coordinator.fetch(request("/admin/tasks", {
      taskId: "borrower-health-expire-01", taskType: "borrower_health",
      payload: { chainId: 56, account: "0x" + "4".repeat(40), blockNumber: 123 }
    }));
    clock += 11 * 60 * 1000;
    const next = await coordinator.fetch(request("/node/next", {}, "Device " + token));
    assert.equal((await next.json()).task, null);
    const tasks = await coordinator.fetch(new Request("https://unit.test/admin/tasks", {
      method: "GET", headers: { authorization: "Bearer " + "a".repeat(40) }
    }));
    assert.equal((await tasks.json()).tasks[0].status, "expired");
  } finally {
    Date.now = originalNow;
  }
});


test("borrower results are rejected when they do not match the task's pinned block", async () => {
  const coordinator = new MonitoringCoordinator({ storage: new MemoryStorage() }, env());
  const token = await enroll(coordinator, "desktop-node-06");
  await coordinator.fetch(request("/admin/tasks", {
    taskId: "borrower-health-pin-01", taskType: "borrower_health",
    payload: { chainId: 56, account: "0x" + "5".repeat(40), blockNumber: 200 }
  }));
  const claim = await (await coordinator.fetch(request("/node/next", {}, "Device " + token))).json();
  const response = await coordinator.fetch(request("/node/complete", {
    taskId: claim.task.taskId, leaseToken: claim.task.leaseToken, fencingToken: claim.task.fencingToken,
    result: { chainId: 56, blockNumber: 201, shortfallRaw: "0" }
  }, "Device " + token));
  assert.equal(response.status, 409);
});
