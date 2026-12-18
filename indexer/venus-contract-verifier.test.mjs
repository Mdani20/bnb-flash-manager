import test from "node:test";
import assert from "node:assert/strict";
import { verifyVenusCoreDeployment, VENUS_CORE_SELECTORS } from "./venus-contract-verifier.js";

const UNITROLLER = "0xfd36e2c2a6789db23113685031d7f16329158384";
const FACET = "0x935905a58e91a406eead60cd9aabc7a64edae264";
const ADDRESS_WORD = "0x" + FACET.slice(2).padStart(64, "0");

function mockRpc({ chainId = "0x38", missingSelector = null } = {}) {
  const calls = [];
  const rpc = async (method, params) => {
    calls.push({ method, params });
    if (method === "eth_chainId") return chainId;
    if (method === "eth_getCode") return "0x60006000";
    if (method === "eth_call") {
      const data = params[0].data;
      if (data.slice(0, 10) === VENUS_CORE_SELECTORS.facetAddress) {
        const selector = ("0x" + data.slice(10, 18)).toLowerCase();
        if (selector === missingSelector?.toLowerCase()) return "0x" + "0".repeat(64);
        return ADDRESS_WORD;
      }
    }
    throw new Error("Unexpected RPC request " + method);
  };
  return { rpc, calls };
}

test("verifies BNB chain, Unitroller bytecode and live selector routes at one block", async () => {
  const { rpc, calls } = mockRpc();
  const result = await verifyVenusCoreDeployment({
    rpc,
    unitroller: UNITROLLER,
    blockTag: "0x123456"
  });
  assert.equal(result.status, "verified_routes");
  assert.equal(result.chainId, "56");
  assert.equal(result.routes[VENUS_CORE_SELECTORS.getAssetsIn], FACET);
  assert.ok(calls.every(call => call.method !== "eth_sendRawTransaction"));
  assert.ok(calls.filter(call => call.method === "eth_call").every(call => call.params[1] === "0x123456"));
});

test("fails closed on a wrong chain", async () => {
  const { rpc } = mockRpc({ chainId: "0x1" });
  await assert.rejects(
    verifyVenusCoreDeployment({ rpc, unitroller: UNITROLLER, blockTag: "0x123" }),
    /Wrong chain/
  );
});

test("fails closed when an explicitly required selector is not routed", async () => {
  const missing = VENUS_CORE_SELECTORS.closeFactorMantissa;
  const { rpc } = mockRpc({ missingSelector: missing });
  await assert.rejects(
    verifyVenusCoreDeployment({
      rpc,
      unitroller: UNITROLLER,
      blockTag: "0x123",
      requiredSelectors: [missing]
    }),
    /Selector is not routed/
  );
});

test("ABI-encodes the bytes4 selector left-aligned", async () => {
  const { rpc, calls } = mockRpc();
  await verifyVenusCoreDeployment({ rpc, unitroller: UNITROLLER, blockTag: "0x123" });
  const loupeCall = calls.find(call =>
    call.method === "eth_call" && call.params[0].data.startsWith(VENUS_CORE_SELECTORS.facetAddress)
  );
  assert.equal(loupeCall.params[0].data, VENUS_CORE_SELECTORS.facetAddress + VENUS_CORE_SELECTORS.getAssetsIn.slice(2) + "0".repeat(56));
});
