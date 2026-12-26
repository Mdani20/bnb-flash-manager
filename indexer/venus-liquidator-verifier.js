// Read-only, pinned-block verifier for Venus BNB Core Liquidator.
// No signing, approvals, state-changing calls, or transaction submission.

const EXPECTED_CHAIN_ID = 56n;
const ADDRESSES = Object.freeze({
  liquidator: "0x0870793286aaDA55D39CE7f82fb2766e8004cF43",
  comptroller: "0xfD36E2c2a6789Db23113685031d7F16329158384",
  vBnb: "0xA07c5b74C9B40447a954e1466938b865b6BBea36",
  vaiController: "0x004065D34C6b18cE4370ced1CeBDE94865DbFAFE",
  wBNB: "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c",
  protocolShareReserveRegistry: "0xCa01D5A9A248a830E9D93231e791B1afFed7c446"
});
const EIP1967_IMPLEMENTATION_SLOT =
  "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc";
const MASK_64 = (1n << 64n) - 1n;
const ROT = [
  0, 1, 62, 28, 27,
  36, 44, 6, 55, 20,
  3, 10, 43, 25, 39,
  41, 45, 15, 21, 8,
  18, 2, 61, 56, 14
];
const RC = [
  0x0000000000000001n, 0x0000000000008082n, 0x800000000000808an,
  0x8000000080008000n, 0x000000000000808bn, 0x0000000080000001n,
  0x8000000080008081n, 0x8000000000008009n, 0x000000000000008an,
  0x0000000000000088n, 0x0000000080008009n, 0x000000008000000an,
  0x000000008000808bn, 0x800000000000008bn, 0x8000000000008089n,
  0x8000000000008003n, 0x8000000000008002n, 0x8000000000000080n,
  0x000000000000800an, 0x800000008000000an, 0x8000000080008081n,
  0x8000000000008080n, 0x0000000080000001n, 0x8000000080008008n
];

function rotateLeft64(value, shift) {
  if (shift === 0) return value & MASK_64;
  const n = BigInt(shift);
  return ((value << n) | (value >> (64n - n))) & MASK_64;
}
function keccakPermutation(state) {
  for (const rc of RC) {
    const c = new Array(5), d = new Array(5);
    for (let x = 0; x < 5; x++) {
      c[x] = state[x] ^ state[x + 5] ^ state[x + 10] ^ state[x + 15] ^ state[x + 20];
    }
    for (let x = 0; x < 5; x++) d[x] = c[(x + 4) % 5] ^ rotateLeft64(c[(x + 1) % 5], 1);
    for (let y = 0; y < 5; y++) for (let x = 0; x < 5; x++) state[x + 5 * y] ^= d[x];
    const b = new Array(25).fill(0n);
    for (let y = 0; y < 5; y++) {
      for (let x = 0; x < 5; x++) {
        const index = x + 5 * y;
        const nx = y;
        const ny = (2 * x + 3 * y) % 5;
        b[nx + 5 * ny] = rotateLeft64(state[index], ROT[index]);
      }
    }
    for (let y = 0; y < 5; y++) {
      for (let x = 0; x < 5; x++) {
        state[x + 5 * y] = b[x + 5 * y] ^
          ((~b[(x + 1) % 5 + 5 * y]) & b[(x + 2) % 5 + 5 * y]);
      }
    }
    state[0] ^= rc;
  }
}
function keccak256Bytes(inputBytes) {
  const bytes = [...inputBytes];
  const rate = 136;
  bytes.push(0x01);
  while (bytes.length % rate !== rate - 1) bytes.push(0);
  bytes.push(0x80);
  const state = new Array(25).fill(0n);
  for (let offset = 0; offset < bytes.length; offset += rate) {
    for (let i = 0; i < rate; i++) {
      state[Math.floor(i / 8)] ^= BigInt(bytes[offset + i]) << BigInt((i % 8) * 8);
    }
    keccakPermutation(state);
  }
  let output = "";
  for (let i = 0; i < 32; i++) {
    const byte = Number((state[Math.floor(i / 8)] >> BigInt((i % 8) * 8)) & 0xffn);
    output += byte.toString(16).padStart(2, "0");
  }
  return "0x" + output;
}
function keccak256(input) {
  return keccak256Bytes(Array.from(new TextEncoder().encode(input)));
}
export function venusKeccak256Hex(hex) {
  if (typeof hex !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(hex)) {
    throw new Error("Expected even-length 0x-prefixed hex bytes");
  }
  const body=hex.slice(2);
  const bytes=[];
  for(let i=0;i<body.length;i+=2) bytes.push(Number.parseInt(body.slice(i,i+2),16));
  return keccak256Bytes(bytes);
}
function selector(signature) { return keccak256(signature).slice(0, 10); }
function addressWord(value) {
  if (typeof value !== "string" || !/^0x[0-9a-fA-F]{40}$/.test(value)) throw new Error("Invalid address argument");
  return value.slice(2).toLowerCase().padStart(64, "0");
}
function decodeWord(data) {
  if (typeof data !== "string" || !/^0x[0-9a-fA-F]{64,}$/.test(data)) throw new Error("Malformed or empty ABI return data");
  return BigInt("0x" + data.slice(2, 66));
}
function decodeAddress(data) {
  const value = decodeWord(data);
  if (value >> 160n) throw new Error("Malformed ABI address word");
  return "0x" + value.toString(16).padStart(40, "0");
}
function nonzeroAddress(value, label) {
  if (!/^0x[0-9a-f]{40}$/.test(value) || value === "0x" + "0".repeat(40)) {
    throw new Error(label + " is zero or malformed");
  }
  return value;
}
async function rpcCall(rpc, method, params) {
  const result = await rpc(method, params);
  if (result === null || result === undefined) throw new Error(method + " returned null");
  return result;
}
async function getCode(rpc, address, blockTag) {
  const code = await rpcCall(rpc, "eth_getCode", [address, blockTag]);
  if (typeof code !== "string" || !/^0x[0-9a-fA-F]*$/.test(code) || code === "0x") {
    throw new Error("No deployed bytecode at " + address);
  }
  return code;
}
async function callWord(rpc, to, signature, args, blockTag) {
  const data = selector(signature) + args.map(addressWord).join("");
  return rpcCall(rpc, "eth_call", [{ to, data }, blockTag]);
}
async function readAddress(rpc, to, signature, blockTag) {
  return decodeAddress(await callWord(rpc, to, signature, [], blockTag));
}
async function readUint(rpc, to, signature, blockTag) {
  return decodeWord(await callWord(rpc, to, signature, [], blockTag));
}
async function readBool(rpc, to, signature, blockTag) {
  const value = decodeWord(await callWord(rpc, to, signature, [], blockTag));
  if (value !== 0n && value !== 1n) throw new Error(signature + " returned a non-boolean word");
  return value === 1n;
}

/**
 * Inspect the EIP-1967 Liquidator proxy and its live configuration at one fixed block.
 * Optional borrower+liquidator arguments add the source-defined restriction/allowlist check.
 * A verified result is deployment/configuration evidence only, not liquidation authorization.
 */
export async function verifyVenusLiquidator({
  rpc,
  liquidator = ADDRESSES.liquidator,
  blockTag,
  borrower,
  liquidatorAccount
}) {
  if (typeof rpc !== "function") throw new Error("An RPC function is required");
  if (!/^0x[0-9a-fA-F]{40}$/.test(liquidator)) throw new Error("Invalid Liquidator proxy address");
  if (!/^0x[0-9a-fA-F]+$/.test(blockTag || "")) throw new Error("A fixed hexadecimal blockTag is required");
  if (borrower === undefined && liquidatorAccount !== undefined) {
    throw new Error("A borrower is required when checking a liquidator account");
  }
  if (borrower !== undefined) addressWord(borrower);
  if (liquidatorAccount !== undefined) addressWord(liquidatorAccount);

  const chainHex = await rpcCall(rpc, "eth_chainId", []);
  if (typeof chainHex !== "string" || !/^0x[0-9a-fA-F]+$/.test(chainHex)) throw new Error("Malformed chain ID");
  const chainId = BigInt(chainHex);
  if (chainId !== EXPECTED_CHAIN_ID) throw new Error("Wrong chain: expected 56, received " + chainId);

  const proxy = liquidator.toLowerCase();
  await getCode(rpc, proxy, blockTag);
  const slot = await rpcCall(rpc, "eth_getStorageAt", [proxy, EIP1967_IMPLEMENTATION_SLOT, blockTag]);
  if (typeof slot !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(slot)) throw new Error("Malformed EIP-1967 implementation slot");
  const implementation = "0x" + slot.slice(-40).toLowerCase();
  nonzeroAddress(implementation, "EIP-1967 implementation");
  const implementationCode = await getCode(rpc, implementation, blockTag);

  const [comptroller, vBnb, vaiController, wBNB, protocolShareReserve, accessControlManager, owner,
    treasuryPercentMantissa, minLiquidatableVAI, forceVAILiquidate] = await Promise.all([
    readAddress(rpc, proxy, "comptroller()", blockTag),
    readAddress(rpc, proxy, "vBnb()", blockTag),
    readAddress(rpc, proxy, "vaiController()", blockTag),
    readAddress(rpc, proxy, "wBNB()", blockTag),
    readAddress(rpc, proxy, "protocolShareReserve()", blockTag),
    readAddress(rpc, proxy, "accessControlManager()", blockTag),
    readAddress(rpc, proxy, "owner()", blockTag),
    readUint(rpc, proxy, "treasuryPercentMantissa()", blockTag),
    readUint(rpc, proxy, "minLiquidatableVAI()", blockTag),
    readBool(rpc, proxy, "forceVAILiquidate()", blockTag)
  ]);

  const observed = { comptroller, vBnb, vaiController, wBNB };
  const expected = {
    comptroller: ADDRESSES.comptroller.toLowerCase(),
    vBnb: ADDRESSES.vBnb.toLowerCase(),
    vaiController: ADDRESSES.vaiController.toLowerCase(),
    wBNB: ADDRESSES.wBNB.toLowerCase()
  };
  for (const [key, value] of Object.entries(observed)) {
    nonzeroAddress(value, key);
    if (value !== expected[key]) throw new Error("Unexpected Liquidator " + key + ": " + value);
  }
  nonzeroAddress(protocolShareReserve, "protocolShareReserve");
  nonzeroAddress(accessControlManager, "accessControlManager");
  nonzeroAddress(owner, "owner");
  if (treasuryPercentMantissa > 10n ** 18n) throw new Error("treasuryPercentMantissa exceeds 1e18");

  let borrowerRestriction = null;
  if (borrower !== undefined) {
    const restrictedData = await callWord(rpc, proxy, "liquidationRestricted(address)", [borrower], blockTag);
    const restrictedWord = decodeWord(restrictedData);
    if (restrictedWord !== 0n && restrictedWord !== 1n) throw new Error("Malformed liquidationRestricted result");
    let allowlisted = null;
    if (liquidatorAccount !== undefined) {
      const allowData = await callWord(rpc, proxy, "allowedLiquidatorsByAccount(address,address)",
        [borrower, liquidatorAccount], blockTag);
      const allowedWord = decodeWord(allowData);
      if (allowedWord !== 0n && allowedWord !== 1n) throw new Error("Malformed allowlist result");
      allowlisted = allowedWord === 1n;
    }
    const restricted = restrictedWord === 1n;
    borrowerRestriction = {
      borrower: borrower.toLowerCase(),
      liquidator: liquidatorAccount?.toLowerCase() ?? null,
      restricted,
      allowlisted,
      allowedByThisCheck: restricted ? (allowlisted === null ? null : allowlisted) : true
    };
  }

  return {
    status: "verified_liquidator_configuration",
    chainId: chainId.toString(),
    blockTag,
    proxy,
    implementation,
    implementationCodeBytes: (implementationCode.length - 2) / 2,
    implementationIdentity: "Live implementation resolved; source/version equivalence is not established by address or bytecode presence alone.",
    configuration: {
      ...observed,
      protocolShareReserve,
      accessControlManager,
      owner,
      treasuryPercentMantissa: treasuryPercentMantissa.toString(),
      treasuryPercent: Number(treasuryPercentMantissa) / 1e18,
      minLiquidatableVAI: minLiquidatableVAI.toString(),
      forceVAILiquidate
    },
    registryComparison: {
      protocolShareReserveExpected: ADDRESSES.protocolShareReserveRegistry.toLowerCase(),
      matchesDocumentedRegistry: protocolShareReserve === ADDRESSES.protocolShareReserveRegistry.toLowerCase()
    },
    borrowerRestriction,
    selectors: {
      liquidateBorrow: selector("liquidateBorrow(address,address,uint256,address)"),
      treasuryPercentMantissa: selector("treasuryPercentMantissa()"),
      protocolShareReserve: selector("protocolShareReserve()")
    },
    limitations: [
      "Only EIP-1967 implementation resolution, runtime code presence, source-family getters, and configured addresses were checked at this pinned block.",
      "The implementation bytecode has not been matched to a verified compiler artifact or source commit.",
      "No VAI debt, market listing/pause state, borrower shortfall, close factor, accrued debt, oracle price, effective liquidation incentive, flash-loan fee, swap quote, gas cost, or exact transaction simulation was checked.",
      "forceVAILiquidate and minLiquidatableVAI are configuration values only; VAI debt and Comptroller forced-liquidation flags still affect eligibility.",
      "Protocol treasury share applies to the liquidation bonus portion, not the entire seized collateral; calculate it using the live effective liquidation incentive and the exact implementation logic.",
      "A successful report is not authorization to submit a liquidation or evidence of profitability."
    ]
  };
}

export const VENUS_LIQUIDATOR_ADDRESSES = ADDRESSES;
export const VENUS_LIQUIDATOR_EIP1967_IMPLEMENTATION_SLOT = EIP1967_IMPLEMENTATION_SLOT;
export const venusLiquidatorSelector = selector;
