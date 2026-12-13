// Read-only deployment verifier for the BNB Chain Venus Core Unitroller.
// All calls are pinned to one blockTag. This module never signs or submits transactions.

const EXPECTED_CHAIN_ID = 56n;
const SELECTORS = Object.freeze({
  facetAddress: "0xcdffacc6",
  getAssetsIn: "0xabfceffc",
  liquidateCalculateSeizeTokens: "0xc488847b",
  closeFactorMantissa: "0xe8755446"
});

function validAddress(value) {
  return typeof value === "string" && /^0x[0-9a-fA-F]{40}$/.test(value);
}
function decodeAddressWord(data, index = 0) {
  if (typeof data !== "string" || !/^0x[0-9a-fA-F]+$/.test(data)) {
    throw new Error("Malformed ABI return data");
  }
  const body = data.slice(2);
  const part = body.slice(index * 64, (index + 1) * 64);
  if (part.length !== 64) throw new Error("Truncated ABI return data");
  return "0x" + part.slice(24).toLowerCase();
}
function encodeBytes4Word(selector) {
  if (!/^0x[0-9a-fA-F]{8}$/.test(selector)) throw new Error("Invalid function selector");
  // ABI fixed-bytes values are left-aligned in their 32-byte word.
  return selector.slice(2).toLowerCase().padEnd(64, "0");
}
async function rpcCall(rpc, method, params) {
  const result = await rpc(method, params);
  if (result === null || result === undefined) throw new Error(method + " returned null");
  return result;
}
async function codeAt(rpc, address, blockTag) {
  const code = await rpcCall(rpc, "eth_getCode", [address, blockTag]);
  if (typeof code !== "string" || !/^0x[0-9a-fA-F]*$/.test(code) || code === "0x") {
    throw new Error("No deployed bytecode at " + address);
  }
  return code;
}
async function routedFacet(rpc, unitroller, selector, blockTag) {
  const callData = SELECTORS.facetAddress + encodeBytes4Word(selector);
  const result = await rpcCall(rpc, "eth_call", [{ to: unitroller, data: callData }, blockTag]);
  const facet = decodeAddressWord(result, 0);
  if (facet === "0x0000000000000000000000000000000000000000") {
    throw new Error("Selector is not routed by the live Unitroller: " + selector);
  }
  await codeAt(rpc, facet, blockTag);
  return facet;
}

/**
 * Verify chain, Unitroller code, Diamond loupe, and required live selector routes.
 * Returns evidence only; it does not assert market eligibility or transaction profitability.
 */
export async function verifyVenusCoreDeployment({
  rpc,
  unitroller,
  blockTag,
  requiredSelectors = [SELECTORS.getAssetsIn]
}) {
  if (typeof rpc !== "function") throw new Error("An RPC function is required");
  if (!validAddress(unitroller)) throw new Error("Invalid Unitroller address");
  if (typeof blockTag !== "string" || !/^0x[0-9a-fA-F]+$/.test(blockTag)) {
    throw new Error("A fixed hexadecimal blockTag is required");
  }

  const chainIdHex = await rpcCall(rpc, "eth_chainId", []);
  if (typeof chainIdHex !== "string" || !/^0x[0-9a-fA-F]+$/.test(chainIdHex)) {
    throw new Error("Malformed chain ID");
  }
  const chainId = BigInt(chainIdHex);
  if (chainId !== EXPECTED_CHAIN_ID) {
    throw new Error("Wrong chain: expected BNB Chain 56, received " + chainId.toString());
  }

  await codeAt(rpc, unitroller, blockTag);
  // facetAddress(bytes4) is a native Diamond loupe function, not a facet-routed
  // application selector. Calling it with its own selector therefore returns
  // the zero mapping entry; inspect application selectors such as getAssetsIn.
  const routes = {};
  for (const selector of requiredSelectors) {
    if (!/^0x[0-9a-fA-F]{8}$/.test(selector)) throw new Error("Invalid required selector");
    routes[selector.toLowerCase()] = await routedFacet(rpc, unitroller, selector, blockTag);
  }

  return {
    status: "verified_routes",
    chainId: chainId.toString(),
    unitroller: unitroller.toLowerCase(),
    blockTag,
    loupeInspection: "facetAddress(bytes4) queried through Unitroller for each required application selector",
    routes,
    limitations: [
      "This is a pinned-block code and selector-routing check only.",
      "It does not verify market listing, pauses, oracle prices, borrower shortfall, close-factor value, flash-loan authorization, fees, swap execution, or profitability.",
      "A successful selector route does not prove the returned ABI or protocol behavior is compatible; read and decode live values separately."
    ]
  };
}

export const VENUS_CORE_SELECTORS = SELECTORS;
