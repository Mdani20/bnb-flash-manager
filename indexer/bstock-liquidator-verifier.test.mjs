import test from "node:test";
import assert from "node:assert/strict";
import {
  inspectBStockLiquidator,
  BSTOCK_LIQUIDATOR
} from "./bstock-liquidator-verifier.js";
import { venusLiquidatorSelector } from "./venus-liquidator-verifier.js";

const proxy = BSTOCK_LIQUIDATOR.proxy.toLowerCase();
const implementation = BSTOCK_LIQUIDATOR.documentedImplementation.toLowerCase();
const blockTag = "0x1234";
const word = value => BigInt(value).toString(16).padStart(64, "0");
const addressWord = value => value.slice(2).toLowerCase().padStart(64, "0");
const addr = n => "0x" + BigInt(n).toString(16).padStart(40, "0");
const code = "0x6001600055";
const values = new Map([
  [venusLiquidatorSelector("owner()"), addr(111)],
  [venusLiquidatorSelector("comptroller()"), "0xfd36e2c2a6789db23113685031d7f16329158384"],
  [venusLiquidatorSelector("vBNB()"), addr(112)],
  [venusLiquidatorSelector("vWBNB()"), addr(113)],
  [venusLiquidatorSelector("wBNB()"), addr(114)],
  [venusLiquidatorSelector("poolRegistry()"), "0x" + "0".repeat(40)]
]);
function makeRpc({ chainId = "0x38", missingCode = false } = {}) {
  const calls = [];
  const rpc = async (method, params) => {
    calls.push({ method, params });
    if (method === "eth_chainId") return chainId;
    if (method === "eth_getCode") {
      if (missingCode) return "0x";
      return code;
    }
    if (method === "eth_getStorageAt") {
      assert.equal(params[2], blockTag);
      return "0x" + "0".repeat(24) + implementation.slice(2);
    }
    if (method === "eth_call") {
      assert.equal(params[1], blockTag);
      const sel = params[0].data.slice(0, 10);
      const value = values.get(sel);
      assert.ok(value, "unexpected selector " + sel);
      return "0x" + addressWord(value);
    }
    throw new Error("Unexpected RPC method " + method);
  };
  return { rpc, calls };
}

test("inspects proxy and implementation at one pinned block without sending transactions", async () => {
  const { rpc, calls } = makeRpc();
  const auth = async ({ executor, blockTag: tag }) => ({
    status: "verified", executor, blockTag: tag, authorized: false,
    flashLoanPaused: false, actionable: false
  });
  const report = await inspectBStockLiquidator({ rpc, blockTag, authorizeCheck: auth });
  assert.equal(report.status, "read_only_bstock_liquidator_inspected");
  assert.equal(report.proxy, proxy);
  assert.equal(report.implementation, implementation);
  assert.equal(report.implementationMatchesDocumented, true);
  assert.equal(report.configuration.comptroller, "0xfd36e2c2a6789db23113685031d7f16329158384");
  assert.equal(report.configuration.poolRegistryConfigured, false);
  assert.equal(report.flashLoanAuthorization.authorized, false);
  assert.ok(calls.every(call => !["eth_sendRawTransaction", "eth_sendTransaction"].includes(call.method)));
});

test("rejects a non-BNB chain", async () => {
  const { rpc } = makeRpc({ chainId: "0x1" });
  await assert.rejects(
    inspectBStockLiquidator({ rpc, blockTag, authorizeCheck: async () => ({}) }),
    /BNB Chain 56/
  );
});

test("rejects missing proxy code", async () => {
  const { rpc } = makeRpc({ missingCode: true });
  await assert.rejects(
    inspectBStockLiquidator({ rpc, blockTag, authorizeCheck: async () => ({}) }),
    /Missing or malformed code/
  );
});
