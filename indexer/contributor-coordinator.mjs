import { validateDeviceDiscovery, calculateContributorSettlement } from "./contributor-attribution.mjs";

const DEVICE_ID = /^[a-zA-Z0-9_-]{8,80}$/;
const ACCOUNT_ID = /^[a-zA-Z0-9_-]{8,80}$/;
const TASK_KEY = /^[a-zA-Z0-9:_-]{8,180}$/;
const TOKEN_BYTES = 32;

function response(body, status = 200) {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}
function constantTimeEqual(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}
function authorizedService(request, env) {
  const expected = String(env.CONTRIBUTOR_COORDINATOR_TOKEN || "");
  const supplied = String(request.headers.get("authorization") || "").replace(/^Bearer\\s+/i, "");
  return expected.length >= 32 && constantTimeEqual(supplied, expected);
}
function clampTtl(value) {
  const ttl = Number(value);
  if (!Number.isInteger(ttl)) throw new Error("ttlSeconds must be an integer");
  return Math.max(30, Math.min(300, ttl));
}
function hex(bytes) {
  return [...bytes].map(value => value.toString(16).padStart(2, "0")).join("");
}
async function digestToken(token) {
  const bytes = new TextEncoder().encode(token);
  return hex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}
function newDeviceToken() {
  const bytes = new Uint8Array(TOKEN_BYTES);
  crypto.getRandomValues(bytes);
  return hex(bytes);
}

/**
 * Single-writer coordinator. Device identity is derived from a hashed,
 * revocable per-device bearer credential, never from client-supplied IDs.
 * Settlement stays disabled until an independent on-chain verifier is wired.
 */
export class ContributorCoordinator {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async authenticateDevice(request) {
    const header = String(request.headers.get("authorization") || "");
    const match = /^Device\\s+([a-f0-9]{64})$/i.exec(header);
    if (!match) return null;
    const tokenHash = await digestToken(match[1].toLowerCase());
    const record = await this.state.storage.get("device-token:" + tokenHash);
    if (!record || record.revokedAt || record.status !== "active") return null;
    return Object.freeze({ deviceId: record.deviceId, accountId: record.accountId });
  }

  async fetch(request) {
    if (request.method !== "POST") return response({ ok: false, error: "POST required" }, 405);
    let body;
    try { body = await request.json(); } catch { return response({ ok: false, error: "Invalid JSON" }, 400); }
    const path = new URL(request.url).pathname;

    // Enrollment/revocation is service-to-service only. The caller must derive
    // accountId from its authenticated account/subscription session.
    if (path === "/device/enroll") {
      if (!authorizedService(request, this.env)) return response({ ok: false, error: "Unauthorized service request" }, 401);
      if (!DEVICE_ID.test(String(body.deviceId || "")) || !ACCOUNT_ID.test(String(body.accountId || ""))) {
        return response({ ok: false, error: "Valid deviceId and authenticated accountId are required" }, 400);
      }
      const token = newDeviceToken();
      const tokenHash = await digestToken(token);
      const record = { deviceId: body.deviceId, accountId: body.accountId, status: "active",
        createdAt: new Date().toISOString(), revokedAt: null };
      await this.state.storage.put("device-token:" + tokenHash, record);
      return response({ ok: true, deviceId: record.deviceId, accountId: record.accountId, deviceToken: token }, 201);
    }

    if (path === "/device/revoke") {
      if (!authorizedService(request, this.env)) return response({ ok: false, error: "Unauthorized service request" }, 401);
      const tokenHash = String(body.tokenHash || "");
      if (!/^[a-f0-9]{64}$/i.test(tokenHash)) return response({ ok: false, error: "Valid tokenHash is required" }, 400);
      const key = "device-token:" + tokenHash.toLowerCase();
      const record = await this.state.storage.get(key);
      if (!record) return response({ ok: false, error: "Device credential not found" }, 404);
      await this.state.storage.put(key, { ...record, status: "revoked", revokedAt: new Date().toISOString() });
      return response({ ok: true, revoked: true });
    }

    const principal = await this.authenticateDevice(request);
    if (!principal) return response({ ok: false, error: "Valid active device credential required" }, 401);

    try {
      if (path === "/lease/acquire") {
        if (!TASK_KEY.test(String(body.taskKey || ""))) return response({ ok: false, error: "Valid taskKey required" }, 400);
        const ttlSeconds = clampTtl(body.ttlSeconds ?? 90);
        const now = Date.now();
        const result = await this.state.storage.transaction(async tx => {
          const key = "lease:" + body.taskKey;
          const previous = await tx.get(key);
          if (previous && previous.expiresAt > now) return { acquired: false, lease: previous };
          const fencingToken = Number(previous?.fencingToken || 0) + 1;
          const lease = { taskKey: body.taskKey, ...principal, fencingToken,
            acquiredAt: new Date(now).toISOString(), expiresAt: now + ttlSeconds * 1000 };
          await tx.put(key, lease);
          return { acquired: true, lease };
        });
        return response({ ok: true, ...result });
      }

      if (path === "/lease/renew") {
        if (!TASK_KEY.test(String(body.taskKey || "")) ||
            !Number.isSafeInteger(body.fencingToken) || body.fencingToken < 1) {
          return response({ ok: false, error: "Valid taskKey and fencingToken required" }, 400);
        }
        const ttlSeconds = clampTtl(body.ttlSeconds ?? 90);
        const now = Date.now();
        const result = await this.state.storage.transaction(async tx => {
          const key = "lease:" + body.taskKey;
          const lease = await tx.get(key);
          if (!lease || lease.expiresAt <= now || lease.deviceId !== principal.deviceId ||
              lease.accountId !== principal.accountId || lease.fencingToken !== body.fencingToken) return null;
          const renewed = { ...lease, expiresAt: now + ttlSeconds * 1000 };
          await tx.put(key, renewed);
          return renewed;
        });
        return result ? response({ ok: true, lease: result }) :
          response({ ok: false, error: "Lease expired or fencing token is stale" }, 409);
      }

      if (path === "/claim") {
        const discovery = validateDeviceDiscovery({ ...body, ...principal });
        if (!TASK_KEY.test(String(body.taskKey || "")) ||
            !Number.isSafeInteger(body.fencingToken) || body.fencingToken < 1) {
          return response({ ok: false, error: "A current task lease and fencingToken are required" }, 400);
        }
        const result = await this.state.storage.transaction(async tx => {
          const lease = await tx.get("lease:" + body.taskKey);
          if (!lease || lease.expiresAt <= Date.now() || lease.deviceId !== principal.deviceId ||
              lease.accountId !== principal.accountId || lease.fencingToken !== body.fencingToken) {
            throw new Error("Discovery rejected: task lease is missing, expired or fenced out");
          }
          const key = "claim:" + discovery.opportunityKey;
          const existing = await tx.get(key);
          if (existing) return { accepted: false, duplicate: true, claim: existing };
          const claim = { ...discovery, taskKey: body.taskKey, fencingToken: body.fencingToken,
            submittedAt: new Date().toISOString(), status: "first_device_claim" };
          await tx.put(key, claim);
          return { accepted: true, duplicate: false, claim };
        });
        return response({ ok: true, ...result }, result.accepted ? 201 : 200);
      }

      if (path === "/settle") {
        // Do not trust caller-supplied "confirmed" or netProfitRaw. The trusted
        // receipt + balance-delta verifier is intentionally not integrated yet.
        return response({ ok: false, error: "Settlement locked: independent on-chain receipt and realized-net-profit verification is not configured" }, 503);
      }

      return response({ ok: false, error: "Not found" }, 404);
    } catch (error) {
      return response({ ok: false, error: String(error?.message || error) }, 400);
    }
  }
}
