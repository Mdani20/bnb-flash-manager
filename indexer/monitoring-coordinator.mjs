const NODE_ID = /^[a-zA-Z0-9_-]{8,80}$/;
const TASK_ID = /^[a-zA-Z0-9:_-]{8,160}$/;
const TASK_TYPES = new Set(["rpc_health", "borrower_health", "dex_quote_check"]);
const TOKEN_RE = /^[a-f0-9]{64}$/i;
const MAX_PENDING_TASKS = 100;
const MAX_RETAINED_TASKS = 200;
const COMPLETED_RETENTION_MS = 24 * 60 * 60 * 1000;
const BORROWER_TASK_COOLDOWN_MS = 5 * 60 * 1000;
const MAX_RESULT_BYTES = 12_000;
const MAX_PAYLOAD_BYTES = 8_000;
const RATE_WINDOW_MS = 60_000;
const NODE_REQUESTS_PER_WINDOW = 60;
const ADMIN_REQUESTS_PER_WINDOW = 120;
const BLOCK_HASH_RE = /^0x[a-f0-9]{64}$/i;

function json(body, status = 200) {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}
function hex(bytes) {
  return [...bytes].map(value => value.toString(16).padStart(2, "0")).join("");
}
async function sha256(value) {
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))));
}
function randomToken() {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return hex(bytes);
}
function safeJsonBytes(value) {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}
async function readJsonLimited(request, maxBytes) {
  if (!request.body) return { value: {}, error: null };
  const reader = request.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return { value: null, error: "Request body exceeds 20 KB", status: 413 };
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try { return { value: JSON.parse(new TextDecoder().decode(bytes)), error: null }; }
  catch { return { value: null, error: "Invalid JSON", status: 400 }; }
}
async function consumeRateLimit(storage, key, now, limit) {
  return storage.transaction(async tx => {
    const current = await tx.get(key);
    const windowStart = Math.floor(now / RATE_WINDOW_MS) * RATE_WINDOW_MS;
    const record = current?.windowStart === windowStart ? current : { windowStart, count: 0 };
    if (record.count >= limit) return false;
    await tx.put(key, { windowStart, count: record.count + 1 });
    return true;
  });
}
function isAddress(value) {
  return typeof value === "string" && /^0x[a-f0-9]{40}$/i.test(value);
}
function validateTask(task) {
  if (!TASK_ID.test(String(task.taskId || ""))) throw new Error("Invalid taskId");
  if (!TASK_TYPES.has(task.taskType)) throw new Error("Unsupported read-only taskType");
  if (!task.payload || typeof task.payload !== "object" || Array.isArray(task.payload)) throw new Error("payload must be an object");
  if (safeJsonBytes(task.payload) > MAX_PAYLOAD_BYTES) throw new Error("Task payload exceeds 8 KB");
  const p = task.payload;
  if (p.chainId !== 56) throw new Error("Only BNB Chain ID 56 tasks are accepted");
  if (task.taskType === "borrower_health" && !isAddress(p.account)) throw new Error("borrower_health requires a valid account");
  if (task.taskType === "dex_quote_check" &&
      (!isAddress(p.router) || typeof p.calldata !== "string" || !/^0x[0-9a-f]{8,8192}$/i.test(p.calldata))) {
    throw new Error("dex_quote_check requires a router address and bounded calldata for eth_call");
  }
  if (task.taskType === "rpc_health" && p.probe !== "chain_identity") throw new Error("rpc_health only supports chain_identity probe");
  if (task.taskType !== "rpc_health" && !Number.isSafeInteger(p.blockNumber)) {
    throw new Error("Pinned blockNumber is required for account and DEX checks");
  }
  if (task.taskType !== "rpc_health" && !BLOCK_HASH_RE.test(String(p.blockHash || ""))) {
    throw new Error("Pinned blockHash is required for account and DEX checks");
  }
  if (p.blockNumber !== undefined && (!Number.isSafeInteger(p.blockNumber) || p.blockNumber < 1)) {
    throw new Error("blockNumber must be a positive safe integer");
  }
  if (p.fromBlock !== undefined || p.toBlock !== undefined) {
    if (!Number.isSafeInteger(p.fromBlock) || !Number.isSafeInteger(p.toBlock) ||
        p.fromBlock < 1 || p.toBlock < p.fromBlock || p.toBlock - p.fromBlock > 100) {
      throw new Error("Block ranges must be ordered and no wider than 101 blocks");
    }
  }
  return { taskId: task.taskId, taskType: task.taskType, payload: p };
}
function authorizedService(request, env) {
  const expected = String(env.WATCHER_CONTROL_TOKEN || env.MONITORING_COORDINATOR_TOKEN || env.ADMIN_TOKEN || "");
  const supplied = String(request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  if (expected.length < 32 || supplied.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ supplied.charCodeAt(i);
  return diff === 0;
}
function ttl(value) {
  const n = Number(value ?? 90);
  if (!Number.isInteger(n)) throw new Error("ttlSeconds must be an integer");
  return Math.max(30, Math.min(300, n));
}

/**
 * Atomic single-tenant queue and lease coordinator for read-only device agents.
 * This class never stores wallet keys and has no transaction-submission route.
 */
export class MonitoringCoordinator {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async authenticateNode(request) {
    const match = /^Device\s+([a-f0-9]{64})$/i.exec(String(request.headers.get("authorization") || ""));
    if (!match) return null;
    const tokenHash = await sha256(match[1].toLowerCase());
    const record = await this.state.storage.get("token:" + tokenHash);
    if (!record || record.revokedAt || record.status !== "active") return null;
    return { nodeId: record.nodeId, role: record.role };
  }

  async fetch(request) {
    const path = new URL(request.url).pathname;
    if (request.method !== "POST" && !(request.method === "GET" && ["/admin/nodes", "/admin/tasks"].includes(path))) {
      return json({ ok: false, error: "Method not allowed" }, 405);
    }
    let body = {};
    if (request.method === "POST") {
      const declaredLength = Number(request.headers.get("content-length") || 0);
      if (declaredLength > 20_000) return json({ ok: false, error: "Request body exceeds 20 KB" }, 413);
      const parsed = await readJsonLimited(request, 20_000);
      if (parsed.error) return json({ ok: false, error: parsed.error }, parsed.status);
      body = parsed.value;
    }

    if (path.startsWith("/admin/")) {
      if (!authorizedService(request, this.env)) return json({ ok: false, error: "Unauthorized" }, 401);
      if (!await consumeRateLimit(this.state.storage, "rate:admin", Date.now(), ADMIN_REQUESTS_PER_WINDOW)) {
        return json({ ok: false, error: "Admin rate limit exceeded; retry next minute" }, 429);
      }
      try {
        if (path === "/admin/enroll") {
          const nodeId = String(body.nodeId || "");
          const role = String(body.role || "");
          if (!NODE_ID.test(nodeId) || !["desktop", "laptop", "android-observer"].includes(role)) {
            return json({ ok: false, error: "Valid nodeId and role are required" }, 400);
          }
          const existing = await this.state.storage.get("node:" + nodeId);
          if (existing?.status === "active") return json({ ok: false, error: "Node already enrolled; revoke before re-enrolling" }, 409);
          const token = randomToken();
          const tokenHash = await sha256(token);
          const now = new Date().toISOString();
          await this.state.storage.put("token:" + tokenHash, { nodeId, role, status: "active", revokedAt: null });
          await this.state.storage.put("node:" + nodeId, { nodeId, role, status: "active", createdAt: now, lastSeenAt: null });
          return json({ ok: true, nodeId, role, deviceToken: token, warning: "Save this token securely; it is shown once. Never commit it to Git." }, 201);
        }
        if (path === "/admin/revoke") {
          const nodeId = String(body.nodeId || "");
          if (!NODE_ID.test(nodeId)) return json({ ok: false, error: "Valid nodeId required" }, 400);
          const node = await this.state.storage.get("node:" + nodeId);
          if (!node) return json({ ok: false, error: "Node not found" }, 404);
          const entries = await this.state.storage.list({ prefix: "token:" });
          for (const [key, record] of entries) {
            if (record.nodeId === nodeId && record.status === "active") {
              await this.state.storage.put(key, { ...record, status: "revoked", revokedAt: new Date().toISOString() });
            }
          }
          await this.state.storage.put("node:" + nodeId, { ...node, status: "revoked", revokedAt: new Date().toISOString() });
          return json({ ok: true, nodeId, revoked: true });
        }
        if (path === "/admin/tasks" && request.method === "GET") {
          const tasks = await this.state.storage.list({ prefix: "task:" });
          return json({ ok: true, tasks: [...tasks.values()].map(task => ({
            taskId: task.taskId, taskType: task.taskType, status: task.status,
            createdAt: task.createdAt, completedAt: task.completedAt || null,
            resultNodeId: task.resultNodeId || null, resultHash: task.resultHash || null, result: task.result || null
          })) });
        }
        if (path === "/admin/tasks") {
          const task = validateTask(body);
          const result = await this.state.storage.transaction(async tx => {
            const existing = await tx.get("task:" + task.taskId);
            if (existing) {
              if (existing.taskType !== task.taskType || JSON.stringify(existing.payload) !== JSON.stringify(task.payload)) {
                throw new Error("taskId already exists with different task content");
              }
              return { created: false, task: existing };
            }
            const all = await tx.list({ prefix: "task:" });
            const now = Date.now();
            const cooldownKey = task.taskType === "borrower_health"
              ? "cooldown:borrower:" + String(task.payload.account).toLowerCase() : null;
            if (cooldownKey) {
              const account = String(task.payload.account).toLowerCase();
              for (const [key, value] of all) {
                if (value.taskType !== "borrower_health" ||
                    String(value.payload?.account || "").toLowerCase() !== account ||
                    !["queued", "leased"].includes(value.status)) continue;
                if (Number(value.expiresAt || 0) > now) {
                  return { created: false, throttled: true, task: null };
                }
                await tx.put(key, { ...value, status: "expired", expiredAt: new Date(now).toISOString(), lease: null });
              }
              const cooldownUntil = Number(await tx.get(cooldownKey) || 0);
              if (cooldownUntil > now) return { created: false, throttled: true, task: null };
            }
            for (const [key, value] of all) {
              if (["completed", "expired"].includes(value.status) && now - Date.parse(value.completedAt || value.expiredAt || value.createdAt) > COMPLETED_RETENTION_MS) {
                await tx.delete(key);
              }
            }
            const retained = await tx.list({ prefix: "task:" });
            const pending = [...retained.values()].filter(item => item.status === "queued" || item.status === "leased").length;
            if (pending >= MAX_PENDING_TASKS) throw new Error("Pending task queue is full; refusing unbounded work");
            if (retained.size >= MAX_RETAINED_TASKS) {
              const completed = [...retained.entries()].filter(([, item]) => ["completed", "expired"].includes(item.status))
                .sort((a, b) => String(a[1].completedAt || a[1].expiredAt || "").localeCompare(String(b[1].completedAt || b[1].expiredAt || "")));
              while (retained.size >= MAX_RETAINED_TASKS && completed.length) {
                const [key] = completed.shift();
                await tx.delete(key);
                retained.delete(key);
              }
              if (retained.size >= MAX_RETAINED_TASKS) throw new Error("Task storage is full; no completed records can be pruned");
            }
            const record = { ...task, status: "queued", createdAt: new Date(now).toISOString(), expiresAt: now + (task.taskType === "borrower_health" ? 10 * 60 * 1000 : 30 * 60 * 1000), lease: null, result: null };
            await tx.put("task:" + task.taskId, record);
            if (cooldownKey) await tx.put(cooldownKey, now + BORROWER_TASK_COOLDOWN_MS);
            return { created: true, task: record };
          });
          return json({ ok: true, ...result }, result.created ? 201 : 200);
        }
        if (path === "/admin/nodes") {
          const nodes = await this.state.storage.list({ prefix: "node:" });
          return json({ ok: true, nodes: [...nodes.values()] });
        }
        return json({ ok: false, error: "Not found" }, 404);
      } catch (error) {
        return json({ ok: false, error: String(error?.message || error) }, 400);
      }
    }

    const principal = await this.authenticateNode(request);
    if (!principal) return json({ ok: false, error: "Active device credential required" }, 401);
    const now = Date.now();
    if (!await consumeRateLimit(this.state.storage, "rate:node:" + principal.nodeId, now, NODE_REQUESTS_PER_WINDOW)) {
      return json({ ok: false, error: "Device rate limit exceeded; retry next minute" }, 429);
    }
    try {
      if (path === "/node/heartbeat") {
        const node = await this.state.storage.get("node:" + principal.nodeId);
        if (!node || node.status !== "active") return json({ ok: false, error: "Node revoked" }, 401);
        const updated = { ...node, lastSeenAt: new Date(now).toISOString(), lastStatus: "online" };
        await this.state.storage.put("node:" + principal.nodeId, updated);
        return json({ ok: true, nodeId: principal.nodeId, role: principal.role, serverTime: now });
      }
      if (path === "/node/next") {
        if (principal.role === "android-observer") return json({ ok: true, task: null, reason: "observer_only" });
        const result = await this.state.storage.transaction(async tx => {
          const tasks = await tx.list({ prefix: "task:" });
          const candidates = [];
          for (const [key, value] of tasks) {
            if (["queued", "leased"].includes(value.status) && Number(value.expiresAt || 0) <= now) {
              await tx.put(key, { ...value, status: "expired", expiredAt: new Date(now).toISOString(), lease: null });
              continue;
            }
            if (value.status === "queued" ||
                (value.status === "leased" && Number(value.lease?.expiresAt || 0) <= now)) {
              candidates.push({ key, value });
            }
          }
          candidates.sort((a, b) => a.value.createdAt.localeCompare(b.value.createdAt));
          const selected = candidates[0];
          if (!selected) return null;
          const leaseToken = randomToken();
          const lease = { nodeId: principal.nodeId, tokenHash: await sha256(leaseToken),
            fencingToken: Number(selected.value.lease?.fencingToken || 0) + 1,
            expiresAt: now + 90_000, acquiredAt: new Date(now).toISOString() };
          const updated = { ...selected.value, status: "leased", lease };
          await tx.put(selected.key, updated);
          return { taskId: updated.taskId, taskType: updated.taskType, payload: updated.payload,
            leaseToken, fencingToken: lease.fencingToken, expiresAt: lease.expiresAt };
        });
        return json({ ok: true, task: result });
      }
      if (path === "/node/complete") {
        const taskId = String(body.taskId || "");
        const leaseToken = String(body.leaseToken || "");
        const fencingToken = Number(body.fencingToken);
        if (!TASK_ID.test(taskId) || !TOKEN_RE.test(leaseToken) || !Number.isSafeInteger(fencingToken) || fencingToken < 1) {
          return json({ ok: false, error: "taskId, leaseToken and fencingToken are required" }, 400);
        }
        if (!body.result || typeof body.result !== "object" || Array.isArray(body.result) ||
            safeJsonBytes(body.result) > MAX_RESULT_BYTES || body.result.chainId !== 56 ||
            !Number.isSafeInteger(body.result.blockNumber) || body.result.blockNumber < 1 ||
            !BLOCK_HASH_RE.test(String(body.result.blockHash || ""))) {
          return json({ ok: false, error: "Result must be <=12 KB and include chainId 56, blockNumber and blockHash" }, 400);
        }
        const tokenHash = await sha256(leaseToken);
        const resultHash = await sha256(JSON.stringify(body.result));
        const accepted = await this.state.storage.transaction(async tx => {
          const key = "task:" + taskId;
          const task = await tx.get(key);
          if (!task || task.status !== "leased" || !task.lease || task.lease.expiresAt <= now ||
              task.lease.nodeId !== principal.nodeId || task.lease.fencingToken !== fencingToken ||
              task.lease.tokenHash !== tokenHash ||
              (task.taskType !== "rpc_health" && (body.result.blockNumber !== task.payload.blockNumber ||
                String(body.result.blockHash).toLowerCase() !== String(task.payload.blockHash).toLowerCase()))) return false;
          await tx.put(key, { ...task, status: "completed", completedAt: new Date(now).toISOString(),
            result: body.result, resultHash, resultNodeId: principal.nodeId, lease: null });
          return true;
        });
        return accepted ? json({ ok: true, accepted: true }) :
          json({ ok: false, error: "Lease expired, revoked or fenced out" }, 409);
      }
      return json({ ok: false, error: "Not found" }, 404);
    } catch (error) {
      return json({ ok: false, error: String(error?.message || error) }, 400);
    }
  }
}
