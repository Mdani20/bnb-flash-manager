#!/usr/bin/env node
/**
 * Read-only BNB monitoring worker.
 * Requires Node.js 18+. No wallet, signing library, or transaction method is used.
 */
import process from "node:process";

const baseUrl = String(process.env.MONITORING_URL || "").replace(/\/+$/, "");
const deviceToken = String(process.env.MONITORING_DEVICE_TOKEN || "");
const rpcUrls = [...new Set(String(process.env.BSC_RPC_URLS || process.env.BSC_RPC_URL || "")
  .split(",").map(value => value.trim()).filter(Boolean))];
const pollMs = Math.max(5000, Math.min(60000, Number(process.env.MONITORING_POLL_MS || 15000)));
const comptroller = "0xfd36e2c2a6789db23113685031d7f16329158384";

if (!baseUrl || !/^https:\/\//i.test(baseUrl)) throw new Error("MONITORING_URL must be an HTTPS Worker URL ending in /nodes");
if (!/^[a-f0-9]{64}$/i.test(deviceToken)) throw new Error("MONITORING_DEVICE_TOKEN must be the 64-character enrollment token");
if (!rpcUrls.length) throw new Error("Set BSC_RPC_URLS to one or more read-only BNB RPC HTTPS URLs");

const stop = { value: false };
process.on("SIGINT", () => { stop.value = true; });
process.on("SIGTERM", () => { stop.value = true; });

async function coordinator(path, body = {}) {
  const response = await fetch(baseUrl + path, {
    method: "POST",
    headers: { authorization: "Device " + deviceToken, "content-type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(12000)
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error("Coordinator HTTP " + response.status + ": " + (data.error || "request failed"));
  return data;
}

async function rpc(method, params, endpointOverride = null) {
  const errors = [];
  const endpoints = endpointOverride ? [endpointOverride] : rpcUrls;
  for (const endpoint of endpoints) {
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: AbortSignal.timeout(10000)
      });
      if (!response.ok) throw new Error("HTTP " + response.status);
      const payload = await response.json();
      if (payload.error) throw new Error(String(payload.error.message || "RPC error"));
      if (payload.result === undefined) throw new Error("Missing JSON-RPC result");
      return payload.result;
    } catch (error) {
      errors.push(String(error?.message || error).slice(0, 160));
    }
  }
  throw new Error("All local RPC endpoints failed: " + errors.join(" | "));
}

function hexBlock(number) {
  if (!Number.isSafeInteger(number) || number < 1) throw new Error("Invalid pinned block number");
  return "0x" + number.toString(16);
}
function word(value) {
  return BigInt(value).toString(16).padStart(64, "0");
}

async function rpcAtPinnedBlock(method, params, blockTag, blockNumber, expectedHash) {
  const errors = [];
  for (const endpoint of rpcUrls) {
    try {
      const block = await rpc("eth_getBlockByNumber", [blockTag, false], endpoint);
      const blockHash = String(block?.hash || "").toLowerCase();
      if (Number(BigInt(block?.number || "0x0")) !== blockNumber ||
          !/^0x[a-f0-9]{64}$/.test(blockHash) ||
          blockHash !== String(expectedHash || "").toLowerCase()) {
        throw new Error("RPC endpoint block does not match the task's pinned BNB block hash");
      }
      const result = await rpc(method, params, endpoint);
      return { result, blockHash };
    } catch (error) {
      errors.push(String(error?.message || error).slice(0, 160));
    }
  }
  throw new Error("No RPC endpoint verified and served the pinned block: " + errors.join(" | "));
}

async function executeTask(task) {
  if (task.payload.chainId !== 56) throw new Error("Refusing non-BNB task");
  if (task.taskType === "rpc_health") {
    const chainId = Number(BigInt(await rpc("eth_chainId", [])));
    if (chainId !== 56) throw new Error("RPC endpoint is not BNB Chain ID 56");
    const blockNumber = Number(BigInt(await rpc("eth_blockNumber", [])));
    const blockTag = hexBlock(blockNumber);
    const block = await rpc("eth_getBlockByNumber", [blockTag, false]);
    const blockHash = String(block?.hash || "").toLowerCase();
    if (Number(BigInt(block?.number || "0x0")) !== blockNumber || !/^0x[a-f0-9]{64}$/.test(blockHash)) {
      throw new Error("RPC health probe could not verify its reported block hash");
    }
    return { chainId, blockNumber, blockHash, rpcChainId: chainId, status: "read_only_rpc_ok" };
  }
  const blockNumber = Number(task.payload.blockNumber);
  const blockTag = hexBlock(blockNumber);
  if (task.taskType === "borrower_health") {
    const account = String(task.payload.account || "").toLowerCase();
    if (!/^0x[a-f0-9]{40}$/.test(account)) throw new Error("Invalid borrower account");
    const data = "0x5ec88c79" + account.slice(2).padStart(64, "0");
    const pinned = await rpcAtPinnedBlock("eth_call", [{ to: comptroller, data }, blockTag], blockTag, blockNumber, task.payload.blockHash);
    const raw = pinned.result;
    const blockHash = pinned.blockHash;
    if (typeof raw !== "string" || !/^0x[0-9a-f]{192}$/i.test(raw)) throw new Error("Unexpected Comptroller liquidity response");
    const words = raw.slice(2).match(/.{64}/g);
    return {
      chainId: 56, blockNumber, blockHash,
      errorCode: BigInt("0x" + words[0]).toString(),
      liquidityRaw: BigInt("0x" + words[1]).toString(),
      shortfallRaw: BigInt("0x" + words[2]).toString(),
      status: "read_only_comptroller_health"
    };
  }
  if (task.taskType === "dex_quote_check") {
    const router = String(task.payload.router || "").toLowerCase();
    const calldata = String(task.payload.calldata || "");
    if (!/^0x[a-f0-9]{40}$/.test(router) || !/^0x[0-9a-f]{8,8192}$/i.test(calldata)) {
      throw new Error("Invalid router or calldata");
    }
    const pinned = await rpcAtPinnedBlock("eth_call", [{ to: router, data: calldata }, blockTag], blockTag, blockNumber, task.payload.blockHash);
    const returnData = pinned.result;
    const blockHash = pinned.blockHash;
    if (typeof returnData !== "string" || !/^0x[0-9a-f]*$/i.test(returnData)) throw new Error("Invalid eth_call response");
    return { chainId: 56, blockNumber, blockHash, router, returnData, status: "read_only_dex_call" };
  }
  throw new Error("Unsupported task type");
}

const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

console.log(JSON.stringify({ service: "bnb-readonly-monitoring-node", mode: "read-only", pollMs, rpcEndpoints: rpcUrls.length }));
while (!stop.value) {
  try {
    await coordinator("/node/heartbeat");
    const next = await coordinator("/node/next");
    if (next.task) {
      const task = next.task;
      try {
        const result = await executeTask(task);
        await coordinator("/node/complete", {
          taskId: task.taskId, leaseToken: task.leaseToken,
          fencingToken: task.fencingToken, result
        });
        console.log(JSON.stringify({ event: "task_completed", taskId: task.taskId, taskType: task.taskType, blockNumber: result.blockNumber }));
      } catch (error) {
        console.error(JSON.stringify({ event: "task_failed", taskId: task.taskId, error: String(error?.message || error).slice(0, 240) }));
      }
    }
  } catch (error) {
    console.error(JSON.stringify({ event: "coordinator_error", error: String(error?.message || error).slice(0, 240) }));
  }
  await sleep(pollMs);
}
console.log("Monitoring node stopped.");
