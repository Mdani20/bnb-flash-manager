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
  [venusLiquidatorSelector("wbnb()"), addr(114)],
  [venusLiquidatorSelector("poolRegistry()"), "0x" + "0".repeat(40)]
]);
function makeRpc({ chainId = "0x38", missingCode = false, bools = {} } = {}) {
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
      if (sel === venusLiquidatorSelector("isOperator(address)") ||
          sel === venusLiquidatorSelector("isRouter(address)")) {
        return "0x" + word(bools[sel] ? 1 : 0);
      }
      if (sel === venusLiquidatorSelector("routerSpender(address)")) {
        return "0x" + addressWord(addr(115));
      }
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
  assert.equal(report.access.operator.status, "not_configured");
  assert.equal(report.access.actionable, false);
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


test("marks BStock access actionable only when caller, router, spender and flash loan are verified", async () => {
  const operator = addr(200);
  const router = addr(201);
  const { rpc } = makeRpc({
    bools: {
      [venusLiquidatorSelector("isOperator(address)")]: true,
      [venusLiquidatorSelector("isRouter(address)")]: true
    }
  });
  const auth = async ({ executor, blockTag: tag }) => ({
    status: "verified", executor, blockTag: tag, authorized: true,
    flashLoanPaused: false, actionable: true
  });
  const report = await inspectBStockLiquidator({
    rpc, blockTag, authorizeCheck: auth,
    operatorProbeAddress: operator,
    routerProbeAddresses: [router]
  });
  assert.equal(report.access.operator.allowed, true);
  assert.equal(report.access.routers[0].allowed, true);
  assert.equal(report.access.routers[0].usable, true);
  assert.equal(report.access.actionable, true);
});

test("does not treat a non-operator or unapproved router as actionable", async () => {
  const { rpc } = makeRpc();
  const report = await inspectBStockLiquidator({
    rpc, blockTag,
    authorizeCheck: async () => ({
      status: "verified", authorized: true, flashLoanPaused: false, actionable: true
    }),
    operatorProbeAddress: addr(202),
    routerProbeAddresses: [addr(203)]
  });
  assert.equal(report.access.operator.allowed, false);
  assert.equal(report.access.routerReady, false);
  assert.equal(report.access.actionable, false);
});


test("accepts the configured owner as caller even when isOperator is false", async () => {
  const owner = addr(111);
  const router = addr(204);
  const { rpc } = makeRpc({
    bools: {
      [venusLiquidatorSelector("isOperator(address)")]: false,
      [venusLiquidatorSelector("isRouter(address)")]: true
    }
  });
  const report = await inspectBStockLiquidator({
    rpc, blockTag,
    authorizeCheck: async () => ({
      status: "verified", authorized: true, flashLoanPaused: false, actionable: true
    }),
    operatorProbeAddress: owner,
    routerProbeAddresses: [router]
  });
  assert.equal(report.access.caller.isOwner, true);
  assert.equal(report.access.caller.isOperator, false);
  assert.equal(report.access.caller.allowed, true);
  assert.equal(report.access.actionable, true);
});
