// Read-only, fixed-block adapters for a whitelisted Uniswap-V2-compatible router
// and a transaction-specific gas estimate. No signing or transaction submission.

const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const BLOCK = /^0x[0-9a-fA-F]+$/;
const UINT = /^0x[0-9a-fA-F]+$/;
const WAD = 10n ** 18n;
const BPS = 10_000n;
const SELECTOR_GET_AMOUNTS_OUT = "0xd06ca61f"; // getAmountsOut(uint256,address[])

function addressWord(value, label) {
  if (!ADDRESS.test(value || "")) throw new Error(label + " is not a valid address");
  return value.slice(2).toLowerCase().padStart(64, "0");
}
function uint(value, label) {
  let n;
  try { n = BigInt(value); } catch { throw new Error(label + " is missing or invalid"); }
  if (n < 0n) throw new Error(label + " cannot be negative");
  return n;
}
function decodeUint(data, label) {
  if (typeof data !== "string" || !/^0x[0-9a-fA-F]{64,}$/.test(data) || (data.length - 2) % 64 !== 0) {
    throw new Error("Malformed ABI response for " + label);
  }
  return BigInt("0x" + data.slice(2, 66));
}
function encodeGetAmountsOut(amountIn, path) {
  const offset = 64n;
  const head = uint(amountIn, "Input amount").toString(16).padStart(64, "0") +
    offset.toString(16).padStart(64, "0");
  const tail = BigInt(path.length).toString(16).padStart(64, "0") +
    path.map((a, i) => addressWord(a, "Path token " + i)).join("");
  return SELECTOR_GET_AMOUNTS_OUT + head + tail;
}
function decodeAmounts(data, expectedLength) {
  if (typeof data !== "string" || !/^0x[0-9a-fA-F]+$/.test(data) || (data.length - 2) % 64 !== 0) {
    throw new Error("Malformed getAmountsOut return data");
  }
  const words = data.slice(2).match(/.{64}/g) || [];
  if (words.length < 2) throw new Error("Incomplete getAmountsOut response");
  const offset = Number(BigInt("0x" + words[0]));
  if (!Number.isSafeInteger(offset) || offset % 32 !== 0 || offset / 32 >= words.length) {
    throw new Error("Invalid getAmountsOut array offset");
  }
  const start = offset / 32;
  const length = Number(BigInt("0x" + words[start]));
  if (length !== expectedLength || start + 1 + length > words.length) {
    throw new Error("getAmountsOut returned an unexpected path length");
  }
  return words.slice(start + 1, start + 1 + length).map(x => BigInt("0x" + x));
}
async function rpcCall(rpc, method, params) {
  const result = await rpc(method, params);
  if (result === null || result === undefined) throw new Error(method + " returned null");
  return result;
}
async function requireCode(rpc, address, blockTag, label) {
  const code = await rpcCall(rpc, "eth_getCode", [address, blockTag]);
  if (typeof code !== "string" || !/^0x[0-9a-fA-F]+$/.test(code) || code === "0x") {
    throw new Error(label + " has no deployed code at the pinned block");
  }
}

export async function quoteV2ExactInputAtBlock({
  rpc, router, allowedRouters, path, amountInRaw, blockTag,
  slippageBps = 100
}) {
  if (typeof rpc !== "function" || !BLOCK.test(blockTag || "")) throw new Error("RPC and fixed blockTag are required");
  if (!ADDRESS.test(router || "")) throw new Error("Invalid DEX router address");
  if (!Array.isArray(allowedRouters) || !allowedRouters.some(a => ADDRESS.test(a || "") && a.toLowerCase() === router.toLowerCase())) {
    throw new Error("DEX router is not in the explicit router allowlist");
  }
  if (!Array.isArray(path) || path.length < 2 || path.length > 5) throw new Error("Swap path must contain 2-5 tokens");
  const normalizedPath = path.map((a, i) => {
    addressWord(a, "Path token " + i);
    return a.toLowerCase();
  });
  if (new Set(normalizedPath).size !== normalizedPath.length) throw new Error("Swap path contains a repeated token");
  const amountIn = uint(amountInRaw, "Input amount");
  if (amountIn === 0n) throw new Error("Input amount must be positive");
  const slip = uint(slippageBps, "Slippage basis points");
  if (slip > 2_000n) throw new Error("Slippage must be between 0 and 2000 bps");
  const chain = await rpcCall(rpc, "eth_chainId", []);
  if (typeof chain !== "string" || !UINT.test(chain) || BigInt(chain) !== 56n) throw new Error("RPC is not BNB Chain 56");
  await requireCode(rpc, router, blockTag, "DEX router");
  for (const token of normalizedPath) await requireCode(rpc, token, blockTag, "Path token");
  const raw = await rpcCall(rpc, "eth_call", [{
    to: router,
    data: encodeGetAmountsOut(amountIn, normalizedPath)
  }, blockTag]);
  const amounts = decodeAmounts(raw, normalizedPath.length);
  if (amounts[0] !== amountIn || amounts.some(x => x === 0n)) throw new Error("DEX quote has invalid or zero route amounts");
  const amountOutMin = amounts.at(-1) * (BPS - slip) / BPS;
  if (amountOutMin === 0n) throw new Error("Slippage-adjusted minimum output is zero");
  return {
    status: "verified",
    source: "whitelisted Uniswap-V2-compatible router getAmountsOut at fixed block",
    chainId: 56,
    blockTag,
    router: router.toLowerCase(),
    tokenIn: normalizedPath[0],
    tokenOut: normalizedPath.at(-1),
    path: normalizedPath,
    amountInRaw: amountIn.toString(),
    quotedOutputRaw: amounts.at(-1).toString(),
    amountOutMinRaw: amountOutMin.toString(),
    slippageBps: Number(slip),
    feesIncluded: true,
    slippageIncluded: true,
    limitations: [
      "Router must be explicitly allowlisted and independently reviewed; deployed bytecode presence is not source verification.",
      "This quote is a state snapshot, not a guarantee of execution output; transaction-time state must be revalidated.",
      "The evaluator still requires exact matching input amount and a full fork simulation."
    ]
  };
}


/**
 * Execute the exact candidate calldata as a read-only eth_call at the same fixed
 * BNB block. This exercises the complete EVM call path (Venus authorization,
 * flash-loan callback, liquidation, redemption, swap and repayment) without
 * signing or broadcasting. It is not a guarantee against later state changes.
 */
export async function simulateTransactionAtBlock({
  rpc, transaction, blockTag, maxFeePerGasWei, maxGasLimit
}) {
  if (typeof rpc !== "function" || !BLOCK.test(blockTag || "")) throw new Error("RPC and fixed blockTag are required");
  if (!transaction || !ADDRESS.test(transaction.from || "") || !ADDRESS.test(transaction.to || "")) {
    throw new Error("A concrete from/to transaction is required for simulation");
  }
  if (typeof transaction.data !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(transaction.data)) {
    throw new Error("Transaction calldata must be explicit even-length hex");
  }
  const feeCap = uint(maxFeePerGasWei, "Maximum fee per gas");
  const gasLimit = uint(maxGasLimit, "Maximum gas limit");
  if (feeCap === 0n || gasLimit === 0n) throw new Error("Simulation fee cap and gas limit must be positive");
  const chain = await rpcCall(rpc, "eth_chainId", []);
  if (typeof chain !== "string" || !UINT.test(chain) || BigInt(chain) !== 56n) throw new Error("RPC is not BNB Chain 56");
  const tx = {
    from: transaction.from.toLowerCase(),
    to: transaction.to.toLowerCase(),
    data: transaction.data,
    value: "0x" + uint(transaction.value ?? "0", "Transaction value").toString(16),
    gas: "0x" + gasLimit.toString(16),
    gasPrice: "0x" + feeCap.toString(16)
  };
  const returnData = await rpcCall(rpc, "eth_call", [tx, blockTag]);
  if (typeof returnData !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(returnData)) {
    throw new Error("eth_call returned malformed simulation data");
  }
  return {
    status: "simulated_success",
    chainId: 56,
    blockTag,
    from: tx.from,
    to: tx.to,
    gasLimit: gasLimit.toString(),
    maxFeePerGasWei: feeCap.toString(),
    returnData,
    signed: false,
    submitted: false,
    limitations: [
      "This is an exact-calldata eth_call against the historical block state, not a private fork or a guarantee of inclusion.",
      "State, gas price, liquidity, borrower health and authorization can change before broadcast; all gates must be repeated immediately before execution."
    ]
  };
}

export async function estimateTransactionGasAtBlock({
  rpc, transaction, blockTag, maxFeePerGasWei,
  nativePriceSnapshot, gasBufferBps = 12_000
}) {
  if (typeof rpc !== "function" || !BLOCK.test(blockTag || "")) throw new Error("RPC and fixed blockTag are required");
  if (!transaction || !ADDRESS.test(transaction.from || "") || !ADDRESS.test(transaction.to || "")) {
    throw new Error("A concrete from/to transaction is required for gas estimation");
  }
  if (typeof transaction.data !== "string" || !/^0x(?:[0-9a-fA-F]{2})*$/.test(transaction.data)) {
    throw new Error("Transaction calldata must be explicit even-length hex");
  }
  const feeCap = uint(maxFeePerGasWei, "Maximum fee per gas");
  if (feeCap === 0n) throw new Error("Maximum fee per gas must be positive");
  const buffer = uint(gasBufferBps, "Gas buffer");
  if (buffer < BPS || buffer > 20_000n) throw new Error("Gas buffer must be between 10000 and 20000 bps");
  if (!nativePriceSnapshot || nativePriceSnapshot.blockTag !== blockTag ||
      nativePriceSnapshot.chainId !== 56 || nativePriceSnapshot.status !== "verified" ||
      !(nativePriceSnapshot.asset === "native:BNB" || ADDRESS.test(nativePriceSnapshot.asset || "")) ||
      uint(nativePriceSnapshot.priceUsdWad, "Native USD price") === 0n) {
    throw new Error("Native-asset USD price must be verified at the same block");
  }
  const chain = await rpcCall(rpc, "eth_chainId", []);
  if (typeof chain !== "string" || !UINT.test(chain) || BigInt(chain) !== 56n) throw new Error("RPC is not BNB Chain 56");
  const tx = {
    from: transaction.from.toLowerCase(),
    to: transaction.to.toLowerCase(),
    data: transaction.data,
    value: "0x" + uint(transaction.value ?? "0", "Transaction value").toString(16),
    gasPrice: "0x" + feeCap.toString(16)
  };
  if (transaction.gas !== undefined) tx.gas = "0x" + uint(transaction.gas, "Transaction gas limit").toString(16);
  const estimatedHex = await rpcCall(rpc, "eth_estimateGas", [tx, blockTag]);
  if (typeof estimatedHex !== "string" || !UINT.test(estimatedHex)) throw new Error("eth_estimateGas returned an invalid result");
  const estimated = BigInt(estimatedHex);
  if (estimated === 0n) throw new Error("Gas estimate is zero");
  const buffered = (estimated * buffer + BPS - 1n) / BPS;
  return {
    status: "verified",
    source: "eth_estimateGas with explicit transaction and fixed blockTag",
    chainId: 56,
    blockTag,
    gasEstimate: estimated.toString(),
    gasLimit: buffered.toString(),
    gasBufferBps: Number(buffer),
    maxFeePerGasWei: feeCap.toString(),
    nativeAsset: nativePriceSnapshot.asset === "native:BNB" ? "native:BNB" : nativePriceSnapshot.asset.toLowerCase(),
    nativePriceUsdWad: uint(nativePriceSnapshot.priceUsdWad, "Native USD price").toString(),
    limitations: [
      "maxFeePerGasWei is a caller-supplied conservative cap, not a gas-price prediction.",
      "The RPC must support eth_estimateGas with a block parameter; errors are not downgraded to latest-state estimates.",
      "The estimate is for the exact supplied transaction and does not replace fork simulation or transaction-time revalidation."
    ]
  };
}
