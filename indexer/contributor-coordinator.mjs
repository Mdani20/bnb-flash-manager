import { validateDeviceDiscovery, calculateContributorSettlement } from "./contributor-attribution.mjs";

const DEVICE_ID = /^[a-zA-Z0-9_-]{8,80}$/;
const TASK_KEY = /^[a-zA-Z0-9:_-]{8,180}$/;

function response(body, status = 200) {
  return Response.json(body, { status, headers: { "cache-control": "no-store" } });
}

function authorized(request, env) {
  const expected = String(env.CONTRIBUTOR_COORDINATOR_TOKEN || "");
  const supplied = String(request.headers.get("authorization") || "").replace(/^Bearer\s+/i, "");
  return expected.length >= 32 && supplied.length === expected.length && supplied === expected;
}

function clampTtl(value) {
  const ttl = Number(value);
  if (!Number.isInteger(ttl)) throw new Error("ttlSeconds must be an integer");
  return Math.max(30, Math.min(300, ttl));
}

/**
 * Single-writer Durable Object for device task leases, first-discovery claims,
 * and idempotent realized-profit ledger entries. It never signs or pays out.
 * Public user enrollment must be handled by an authenticated subscription layer.
 */
export class ContributorCoordinator {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request) {
    if (!authorized(request, this.env)) return response({ ok: false, error: "Unauthorized coordinator request" }, 401);
    if (request.method !== "POST") return response({ ok: false, error: "POST required" }, 405);

    let body;
    try { body = await request.json(); } catch { return response({ ok: false, error: "Invalid JSON" }, 400); }
    const path = new URL(request.url).pathname;

    try {
      if (path === "/lease/acquire") {
        if (!DEVICE_ID.test(String(body.deviceId || "")) || !TASK_KEY.test(String(body.taskKey || ""))) {
          return response({ ok: false, error: "Valid deviceId and taskKey are required" }, 400);
        }
        const ttlSeconds = clampTtl(body.ttlSeconds ?? 90);
        const now = Date.now();
        const result = await this.state.storage.transaction(async tx => {
          const key = "lease:" + body.taskKey;
          const previous = await tx.get(key);
          if (previous && previous.expiresAt > now) return { acquired: false, lease: previous };
          const fencingToken = Number(previous?.fencingToken || 0) + 1;
          const lease = {
            taskKey: body.taskKey,
            deviceId: body.deviceId,
            fencingToken,
            acquiredAt: new Date(now).toISOString(),
            expiresAt: now + ttlSeconds * 1000
          };
          await tx.put(key, lease);
          return { acquired: true, lease };
        });
        return response({ ok: true, ...result });
      }

      if (path === "/lease/renew") {
        if (!DEVICE_ID.test(String(body.deviceId || "")) || !TASK_KEY.test(String(body.taskKey || "")) ||
            !Number.isSafeInteger(body.fencingToken) || body.fencingToken < 1) {
          return response({ ok: false, error: "Valid lease identity and fencingToken are required" }, 400);
        }
        const ttlSeconds = clampTtl(body.ttlSeconds ?? 90);
        const now = Date.now();
        const result = await this.state.storage.transaction(async tx => {
          const key = "lease:" + body.taskKey;
          const lease = await tx.get(key);
          if (!lease || lease.expiresAt <= now || lease.deviceId !== body.deviceId ||
              lease.fencingToken !== body.fencingToken) return null;
          const renewed = { ...lease, expiresAt: now + ttlSeconds * 1000 };
          await tx.put(key, renewed);
          return renewed;
        });
        return result ? response({ ok: true, lease: result }) :
          response({ ok: false, error: "Lease expired or fencing token is stale" }, 409);
      }

      if (path === "/claim") {
        const discovery = validateDeviceDiscovery(body);
        if (!TASK_KEY.test(String(body.taskKey || "")) ||
            !Number.isSafeInteger(body.fencingToken) || body.fencingToken < 1) {
          return response({ ok: false, error: "A current task lease and fencingToken are required" }, 400);
        }
        const result = await this.state.storage.transaction(async tx => {
          const lease = await tx.get("lease:" + body.taskKey);
          if (!lease || lease.expiresAt <= Date.now() || lease.deviceId !== discovery.deviceId ||
              lease.fencingToken !== body.fencingToken) {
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
        const result = await this.state.storage.transaction(async tx => {
          const claim = await tx.get("claim:" + String(body.opportunityKey || ""));
          if (!claim) throw new Error("No accepted device discovery exists for this opportunity");
          if (claim.deviceId !== body.deviceId || claim.accountId !== body.accountId) {
            throw new Error("Settlement claimant does not match the first accepted discovery");
          }
          const settlement = calculateContributorSettlement({ ...body, tradeStatus: body.tradeStatus });
          const tradeKey = "settlement:trade:" + settlement.tradeId;
          const opportunityKey = "settlement:opportunity:" + settlement.opportunityKey;
          const existingTrade = await tx.get(tradeKey);
          if (existingTrade) return { duplicate: true, settlement: existingTrade };
          const existingOpportunity = await tx.get(opportunityKey);
          if (existingOpportunity) throw new Error("This opportunity already has a settlement");
          await tx.put(tradeKey, settlement);
          await tx.put(opportunityKey, { tradeId: settlement.tradeId, status: settlement.status });
          return { duplicate: false, settlement };
        });
        return response({ ok: true, ...result }, result.duplicate ? 200 : 201);
      }

      return response({ ok: false, error: "Not found" }, 404);
    } catch (error) {
      return response({ ok: false, error: String(error?.message || error) }, 400);
    }
  }
}
