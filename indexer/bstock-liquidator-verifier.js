// Read-only compatibility check for Venus's deployed BNB BStockLiquidator.
// This is a Venus-owned, operator-gated backstop for bStock collateral, not a
// permissionless general-purpose liquidator. No transaction is constructed or sent.
import {
  venusLiquidatorSelector,
  venusKeccak256Hex,
  VENUS_LIQUIDATOR_ADDRESSES
} from "./venus-liquidator-verifier.js";
import { verifyCoreFlashLoanExecutor } from "./venus-market-inspector.js";

export const BSTOCK_LIQUIDATOR = Object.freeze({
  proxy: "0x5974Badab6911a78Ba15229045514C2C1bD42343",
  documentedImplementation: "0x122E8f16a6cab6549075fa0b102c01E1b2dD63B6",
  documentedReadBlock: "130265265",
  implementationSlot: "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc",
  source: "https://docs-v4.venus.io/technical-reference/reference-core-pool/bstock-liquidator"
});

const ZERO = "0x" + "0".repeat(40);
const selector = signature => venusLiquidatorSelector(signature);
const addressArg = value => {
  if (!/^0x[0-9a-fA-F]{40}$/.test(value || "")) throw new Error("Invalid address argument");
  return value.slice(2).toLowerCase().padStart(64, "0");
};
function decodeWord(data) {
  if (typeof data !== "string" || !/^0x[0-9a-fA-F]{64,}$/.test(data)) {
    throw new Error("Malformed ABI return data");
  }
  return BigInt("0x" + data.slice(2, 66));
}
function decodeAddress(data) {
  const value = decodeWord(data);
  if (value >= (1n << 160n)) throw new Error("Malformed ABI address");
  return "0x" + value.toString(16).padStart(40, "0");
}
async function rpcCall(rpc, method, params) {
  const result = await rpc(method, params);
  if (result === null || result === undefined) throw new Error(method + " returned null");
  return result;
}
async function getCode(rpc, address, blockTag) {
  const code = await rpcCall(rpc, "eth_getCode", [address, blockTag]);
  if (typeof code !== "string" || !/^0x(?:[0-9a-fA-F]{2})+$/.test(code)) {
    throw new Error("Missing or malformed code at " + address);
  }
  return code;
}
async function readAddress(rpc, target, signature, blockTag) {
  return decodeAddress(await rpcCall(rpc, "eth_call", [
    { to: target, data: selector(signature) }, blockTag
  ]));
}
async function readAddressWithArg(rpc, target, signature, account, blockTag) {
  const data = selector(signature) + addressArg(account);
  return decodeAddress(await rpcCall(rpc, "eth_call", [
    { to: target, data }, blockTag
  ]));
}
async function readBool(rpc, target, signature, account, blockTag) {
  const data = selector(signature) + addressArg(account);
  const value = decodeWord(await rpcCall(rpc, "eth_call", [
    { to: target, data }, blockTag
  ]));
  if (value !== 0n && value !== 1n) throw new Error(signature + " returned non-boolean");
  return value === 1n;
}

/**
 * Resolves the live proxy implementation, immutable Venus Core addresses,
 * owner, pool registry and Core flash-loan authorization at one block.
 * A successful report is not an operator authorization or a profit signal.
 */
export async function inspectBStockLiquidator({
  rpc,
  blockTag,
  proxy = BSTOCK_LIQUIDATOR.proxy,
  authorizeCheck = verifyCoreFlashLoanExecutor,
  operatorProbeAddress = null,
  routerProbeAddresses = []
}) {
  if (typeof rpc !== "function") throw new Error("RPC function is required");
  if (!/^0x[0-9a-fA-F]+$/.test(blockTag || "")) throw new Error("A fixed blockTag is required");
  if (!/^0x[0-9a-fA-F]{40}$/.test(proxy)) throw new Error("Invalid BStockLiquidator proxy");

  const chainHex = await rpcCall(rpc, "eth_chainId", []);
  if (typeof chainHex !== "string" || BigInt(chainHex) !== 56n) {
    throw new Error("BStockLiquidator check requires BNB Chain 56");
  }

  const normalizedProxy = proxy.toLowerCase();
  const proxyCode = await getCode(rpc, normalizedProxy, blockTag);
  const slot = await rpcCall(rpc, "eth_getStorageAt", [
    normalizedProxy, BSTOCK_LIQUIDATOR.implementationSlot, blockTag
  ]);
  if (typeof slot !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(slot)) {
    throw new Error("Malformed EIP-1967 implementation slot");
  }
  const implementation = "0x" + slot.slice(-40).toLowerCase();
  if (implementation === ZERO) throw new Error("BStockLiquidator implementation is zero");
  const implementationCode = await getCode(rpc, implementation, blockTag);

  const [owner, comptroller, vBnb, vWbnb, wbnb, poolRegistry] = await Promise.all([
    readAddress(rpc, normalizedProxy, "owner()", blockTag),
    readAddress(rpc, normalizedProxy, "comptroller()", blockTag),
    readAddress(rpc, normalizedProxy, "vBNB()", blockTag),
    readAddress(rpc, normalizedProxy, "vWBNB()", blockTag),
    readAddress(rpc, normalizedProxy, "wbnb()", blockTag),
    readAddress(rpc, normalizedProxy, "poolRegistry()", blockTag)
  ]);
  for (const [label, value] of Object.entries({ owner, comptroller, vBnb, vWbnb, wbnb })) {
    if (value === ZERO) throw new Error("BStockLiquidator " + label + " is zero");
  }

  const flashLoanAuthorization = await authorizeCheck({
    rpc, executor: normalizedProxy, blockTag, unitroller: VENUS_LIQUIDATOR_ADDRESSES.comptroller
  });
  if (operatorProbeAddress !== null && !/^0x[0-9a-fA-F]{40}$/.test(operatorProbeAddress)) {
    throw new Error("operatorProbeAddress must be a valid EVM address");
  }
  if (!Array.isArray(routerProbeAddresses) || routerProbeAddresses.length > 10 ||
      routerProbeAddresses.some(address => !/^0x[0-9a-fA-F]{40}$/.test(address || ""))) {
    throw new Error("routerProbeAddresses must contain at most 10 valid EVM addresses");
  }
  const operatorAllowed = operatorProbeAddress
    ? await readBool(rpc, normalizedProxy, "isOperator(address)", operatorProbeAddress, blockTag)
    : null;
  const callerIsOwner = operatorProbeAddress
    ? operatorProbeAddress.toLowerCase() === owner.toLowerCase()
    : null;
  const callerAllowed = operatorProbeAddress
    ? callerIsOwner === true || operatorAllowed === true
    : false;
  const routerAccess = await Promise.all(routerProbeAddresses.map(async router => {
    const allowed = await readBool(rpc, normalizedProxy, "isRouter(address)", router, blockTag);
    let codePresent = false;
    let spender = null;
    let spenderCodePresent = false;
    if (allowed) {
      const code = await getCode(rpc, router.toLowerCase(), blockTag);
      codePresent = code.length > 2;
      spender = await readAddressWithArg(rpc, normalizedProxy, "routerSpender(address)", router, blockTag);
      const effectiveSpender = spender === ZERO ? router.toLowerCase() : spender;
      const spenderCode = await getCode(rpc, effectiveSpender, blockTag);
      spenderCodePresent = spenderCode.length > 2;
    }
    return {
      router: router.toLowerCase(),
      allowed,
      codePresent,
      spender,
      spenderCodePresent,
      usable: allowed && codePresent && spenderCodePresent
    };
  }));
  const routerReady = routerAccess.some(item => item.usable);
  const implementationMatchesDocumented =
    implementation === BSTOCK_LIQUIDATOR.documentedImplementation.toLowerCase();

  return {
    status: "read_only_bstock_liquidator_inspected",
    chainId: "56",
    blockTag,
    proxy: normalizedProxy,
    proxyCodeBytes: (proxyCode.length - 2) / 2,
    proxyCodeHash: venusKeccak256Hex(proxyCode),
    implementation,
    implementationCodeBytes: (implementationCode.length - 2) / 2,
    implementationCodeHash: venusKeccak256Hex(implementationCode),
    implementationMatchesDocumented,
    documentedImplementation: BSTOCK_LIQUIDATOR.documentedImplementation.toLowerCase(),
    configuration: {
      owner,
      comptroller,
      vBnb,
      vWbnb,
      wbnb,
      poolRegistry,
      poolRegistryConfigured: poolRegistry !== ZERO
    },
    flashLoanAuthorization,
    access: {
      operator: operatorProbeAddress
        ? { address: operatorProbeAddress.toLowerCase(), allowed: operatorAllowed }
        : { status: "not_configured", reason: "Set BSTOCK_OPERATOR_PROBE_ADDRESS to the actual transaction caller before relying on operator access." },
      caller: operatorProbeAddress
        ? { address: operatorProbeAddress.toLowerCase(), isOwner: callerIsOwner, isOperator: operatorAllowed, allowed: callerAllowed }
        : { status: "not_configured", reason: "Set BSTOCK_OPERATOR_PROBE_ADDRESS to the actual transaction caller before relying on owner/operator access." },
      routers: routerAccess,
      routerReady,
      actionable: implementationMatchesDocumented &&
        flashLoanAuthorization?.authorized === true &&
        callerAllowed === true &&
        routerReady
    },
    documentedAccessModel: "owner or allowlisted operator; flashLiquidate also requires Core authorizedFlashLoan",
    documentedCollateralScope: "bStock collateral markets; do not assume general-market support",
    documentedSwapModel: "allowlisted router(s) with caller-supplied swap calldata and minOut",
    source: BSTOCK_LIQUIDATOR.source,
    limitations: [
      "The BStockLiquidator is a Venus-owned, operator-gated backstop; a successful read does not grant this project operator access.",
      "A live implementation address and code hash do not prove source verification or audit equivalence.",
      "The documented contract targets bStock collateral and must not be treated as a general-purpose replacement for this project's executor.",
      "Owner, operators, routers, router spenders, pool registry, and Core flash-loan authorization must be re-read at the execution block.",
      "Access is actionable only when the configured caller is the owner or an allowlisted operator, at least one configured router and its effective spender have code, and Core flash-loan authorization is true.",
      "This check does not inspect a borrower, liquidation eligibility, debt/collateral balances, swap quote, gas, or net profitability.",
      "No transaction was built, signed, simulated, or submitted."
    ]
  };
}
