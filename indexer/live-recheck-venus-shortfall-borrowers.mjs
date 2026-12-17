import {
  inspectVenusCoreMarkets,
  inspectVenusFlashLoanSources,
  VENUS_CORE_MARKET_SELECTORS
} from "./venus-market-inspector.js";
import {
  venusLiquidatorSelector as selector,
  venusKeccak256Hex,
  VENUS_LIQUIDATOR_ADDRESSES
} from "./venus-liquidator-verifier.js";
import { isTransientRpcError as transient, isPermanentlyUnavailableRpcError as unavailableEndpoint, nextRpcEndpoint } from "./rpc-retry-policy.mjs";
import { readAccruedBorrowBalance, calculateConservativeRepayAmount } from "./venus-accrued-borrow-reader.mjs";
import { discoverRecentVenusBorrowers } from "./venus-recent-borrower-discovery.mjs";

const UNITROLLER = VENUS_LIQUIDATOR_ADDRESSES.comptroller;
const LIQUIDATOR = VENUS_LIQUIDATOR_ADDRESSES.liquidator;
const VBNB = VENUS_LIQUIDATOR_ADDRESSES.vBnb.toLowerCase();
const VUSDT_ANCHOR = "0xfd5840cd36d94d7229439859c0112a4185bc0255";
const WAD = 10n ** 18n;
const SOURCE_BLOCK = "139323868";
const BORROWERS = [
  "0x3aa33f92778c3dd95252869dc84e9d36cbe9de2f",
  "0x42e3da8e7c1dbff7f9fe544fff5c4531ecd6f8a4",
  "0x4e06d458674ab85287261c166c1e66becf06bdb6",
  "0x734ac110a7644e3e7675c001400473d763ca640f",
  "0x9a0e5ae6f26fc68bdb9ad6373940eb11cfb381ab",
  "0xd15a9a3a1b833552d57b5e11e963bdf1ecabe084"
];

const DEFAULT_RPC_URLS = [
  // Public archive-capable BNB endpoints are tried before pruned public dataseeds.
  "https://bsc-mainnet.public.blastapi.io",
  "https://bnb.api.onfinality.io/public",
  "https://bsc-rpc.blockreq.com/v1/rpc/public",
  "https://bsc-dataseed.binance.org",
  "https://bsc-dataseed1.binance.org",
  "https://bsc-dataseed2.binance.org",
  "https://bsc-dataseed3.binance.org"
];
const configuredRpcUrls = [
  process.env.BSC_ARCHIVE_RPC_URLS,
  process.env.BSC_ARCHIVE_RPC_URL,
  process.env.BSC_RPC_URLS,
  process.env.BSC_RPC_URL
].filter(Boolean).join(",").split(",").map(value => value.trim()).filter(Boolean);
// If archive RPCs are configured, never mix in unverified public/pruned endpoints.
// Recent-state probes do not prove historical eth_getLogs support.
let RPC_URLS = configuredRpcUrls.length
  ? [...new Set(configuredRpcUrls)]
  : DEFAULT_RPC_URLS;
let preferredRpcUrl = null;
const unavailableRpcEndpoints = new Set();
let requestId = 0;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function selectCommonRecentRpcEndpoints() {
  const probes = await Promise.all(RPC_URLS.map(async (url, index) => {
    const host = (() => { try { return new URL(url).host; } catch { return "invalid-rpc-url"; } })();
    const label = index < configuredRpcUrls.length ? "configured" : "public";
    const reject = reason => ({ ok: false, host, label, reason });
    const post = async (method, params, id) => {
      const response = await fetch(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        signal: AbortSignal.timeout(10000)
      });
      if (!response.ok) throw new Error("HTTP " + response.status);
      let payload;
      try { payload = await response.json(); }
      catch { throw new Error("invalid_json_response"); }
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) throw new Error("invalid_json_rpc_shape");
      if (payload.error) {
        const code = Number.isInteger(payload.error.code) ? payload.error.code : "unknown";
        throw new Error("json_rpc_error_" + code);
      }
      if (!("result" in payload)) throw new Error("missing_result");
      return payload.result;
    };
    try {
      const [chainId, head] = await Promise.all([
        post("eth_chainId", [], 1),
        post("eth_blockNumber", [], 2)
      ]);
      if (chainId !== "0x38") return reject("wrong_chain_id");
      if (typeof head !== "string" || !/^0x[0-9a-fA-F]+$/.test(head)) return reject("invalid_block_number");
      const headNumber = BigInt(head);
      if (headNumber <= 16n) return reject("head_too_low");
      const probeBlock = "0x" + (headNumber - 15n).toString(16);
      const code = await post("eth_getCode", [UNITROLLER, probeBlock], 3);
      if (typeof code !== "string" || !/^0x[0-9a-fA-F]+$/.test(code)) return reject("invalid_contract_code_response");
      if (code === "0x") return reject("contract_code_empty_at_recent_block");
      return { ok: true, url, host, label, head: headNumber, stateProbeBlock: probeBlock };
    } catch (error) {
      const message = String(error);
      const reason = /HTTP \d+/.test(message) ? message.replace(/^Error: /, "") :
        /AbortError|TimeoutError|timed out/i.test(message) ? "probe_timeout" :
        /fetch failed|ECONN|ENOTFOUND|EAI_AGAIN/i.test(message) ? "network_error" :
        message.replace(/^Error: /, "").slice(0, 80);
      return reject(reason);
    }
  }));

  const healthy = probes.filter(item => item.ok);
  const rejected = probes.filter(item => !item.ok);
  console.log("RPC probe summary: " + healthy.length + "/" + probes.length + " passed; rejected: " +
    (rejected.length ? rejected.map(item => item.label + ":" + item.host + " (" + item.reason + ")").join("; ") : "none"));
  if (healthy.length === 0) throw new Error("No RPC endpoint passed the BNB Chain head and recent-state probe");
  const highestHead = healthy.reduce((max, item) => item.head > max ? item.head : max, 0n);
  // Exclude lagging providers before choosing a common block, so a head from one
  // provider is never assumed to exist on every other provider used for pinned reads.
  const nearHead = healthy.filter(item => highestHead - item.head <= 64n);
  const lagging = healthy.filter(item => highestHead - item.head > 64n);
  if (lagging.length) console.log("RPC probe lagging: " + lagging.map(item => item.label + ":" + item.host).join("; "));
  if (nearHead.length === 0) throw new Error("No sufficiently synchronized RPC endpoints");
  RPC_URLS = nearHead.map(item => item.url);
  unavailableRpcEndpoints.clear();
  preferredRpcUrl = RPC_URLS[0] || null;
  const commonHead = nearHead.reduce((min, item) => item.head < min ? item.head : min, nearHead[0].head);
  return commonHead;
}


async function rpc(method, params) {
  let lastError;
  const endpointErrors = [];
  const maxAttempts = Math.max(8, RPC_URLS.length * 4);
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const available = RPC_URLS.filter(url => !unavailableRpcEndpoints.has(url));
    if (available.length === 0) break;
    const endpoint = preferredRpcUrl && available.includes(preferredRpcUrl)
      ? preferredRpcUrl
      : available[0];
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++requestId, method, params }),
        signal: AbortSignal.timeout(15000)
      });
      if (!response.ok) throw new Error("RPC HTTP " + response.status + " from " + new URL(endpoint).host);
      const payload = await response.json();
      if (payload.error) throw new Error(method + " RPC error: " + JSON.stringify(payload.error));
      if (!("result" in payload)) throw new Error(method + " returned no result");
      // Keep all pinned-block reads on one provider whenever possible. Switching
      // providers between calls can mix incomplete historical state-trie coverage.
      preferredRpcUrl = endpoint;
      return payload.result;
    } catch (error) {
      lastError = error;
      const host = (() => { try { return new URL(endpoint).host; } catch { return "unknown-rpc"; } })();
      endpointErrors.push(host + ": " + String(error).slice(0, 220));
      // A provider that cannot serve this state is excluded for the remainder
      // of this run, not merely for this one RPC method.
      if (unavailableEndpoint(error)) {
        unavailableRpcEndpoints.add(endpoint);
        preferredRpcUrl = RPC_URLS.find(url => !unavailableRpcEndpoints.has(url)) || null;
        continue;
      }
      if (!transient(error) || attempt === maxAttempts - 1) break;
      // HTTP 429 is temporary throttling: rotate providers instead of disabling one.
      // All reads remain pinned to the same block; permanent trie/quota errors stay excluded.
      preferredRpcUrl = nextRpcEndpoint(RPC_URLS, unavailableRpcEndpoints, endpoint);
      await sleep(Math.min(2000 * 2 ** attempt, 30000));
    }
  }
  const unavailableHosts = [...unavailableRpcEndpoints].map(url => {
    try { return new URL(url).host; } catch { return "invalid-rpc-url"; }
  });
  throw new Error(method + " failed across available RPC endpoints: " +
    (endpointErrors.join(" | ") || (unavailableHosts.length
      ? "all endpoints unavailable: " + unavailableHosts.join(", ")
      : lastError ? String(lastError).slice(0, 220) : "no endpoint was attempted")));
}

const encodeUint = value => BigInt(value).toString(16).padStart(64, "0");
const encodeAddress = value => {
  if (!/^0x[0-9a-fA-F]{40}$/.test(value || "")) throw new Error("Invalid address");
  return value.slice(2).toLowerCase().padStart(64, "0");
};
function decodeWords(data, minimum = 1) {
  if (typeof data !== "string" || !/^0x[0-9a-fA-F]+$/.test(data)) throw new Error("Malformed ABI data");
  const body = data.slice(2);
  if (body.length % 64 !== 0 || body.length / 64 < minimum) throw new Error("Truncated ABI data");
  return body.match(/.{64}/g).map(word => BigInt("0x" + word));
}
async function callWords(to, signature, args, blockTag, minimum = 1) {
  const data = selector(signature) + args.map(encodeAddress).join("");
  return decodeWords(await rpc("eth_call", [{ to, data }, blockTag]), minimum);
}
async function callUint(to, signature, args, blockTag) {
  return callWords(to, signature, args, blockTag, 1).then(words => words[0]);
}
function formatUnits(raw, decimals) {
  const negative = raw < 0n;
  const value = negative ? -raw : raw;
  const base = 10n ** BigInt(decimals);
  const whole = value / base;
  const fraction = (value % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  const formatted = fraction ? whole.toString() + "." + fraction : whole.toString();
  return negative ? "-" + formatted : formatted;
}
async function tokenDecimals(token, blockTag) {
  const word = await callUint(token, "decimals()", [], blockTag);
  if (word > 36n) throw new Error("Unsupported token decimals at " + token);
  return Number(word);
}
async function readPosition(market, borrower, blockTag) {
  const vToken = market.toLowerCase();
  const isNative = vToken === VBNB;
  const underlying = isNative
    ? "native:BNB"
    : "0x" + (await callUint(vToken, "underlying()", [], blockTag)).toString(16).padStart(40, "0");
  const [vTokenDecimals, borrowRaw, borrowStoredRaw, vTokenBalanceRaw, exchangeRateMantissa] = await Promise.all([
    tokenDecimals(vToken, blockTag),
    readAccruedBorrowBalance({ rpc, market: vToken, borrower, blockTag, selector }),
    callUint(vToken, "borrowBalanceStored(address)", [borrower], blockTag),
    callUint(vToken, "balanceOf(address)", [borrower], blockTag),
    callUint(vToken, "exchangeRateCurrent()", [], blockTag)
  ]);
  const underlyingDecimals = isNative ? 18 : await tokenDecimals(underlying, blockTag);
  const suppliedRaw = (vTokenBalanceRaw * exchangeRateMantissa) / WAD;
  return {
    market: vToken,
    underlying,
    nativeAsset: isNative,
    underlyingDecimals,
    vTokenDecimals,
    borrowRaw: borrowRaw.toString(),
    borrow: formatUnits(borrowRaw, underlyingDecimals),
    borrowStoredRaw: borrowStoredRaw.toString(),
    borrowStored: formatUnits(borrowStoredRaw, underlyingDecimals),
    vTokenBalanceRaw: vTokenBalanceRaw.toString(),
    suppliedUnderlyingRaw: suppliedRaw.toString(),
    suppliedUnderlying: formatUnits(suppliedRaw, underlyingDecimals),
    exchangeRateMantissa: exchangeRateMantissa.toString()
  };
}
async function readLiquidatorBorrowerRestriction(borrower, blockTag) {
  const restricted = await callUint(LIQUIDATOR, "liquidationRestricted(address)", [borrower], blockTag);
  if (restricted !== 0n && restricted !== 1n) throw new Error("Malformed Liquidator restriction flag");
  return restricted === 1n;
}
async function readVaiDebt(borrower, blockTag) {
  return callUint(VENUS_LIQUIDATOR_ADDRESSES.vaiController, "getVAIRepayAmount(address)", [borrower], blockTag);
}
async function readTreasuryPercent(blockTag) {
  return callUint(LIQUIDATOR, "treasuryPercentMantissa()", [], blockTag);
}
async function readLiquidationAllowed(debtMarket, collateralMarket, borrower, repayAmount, blockTag) {
  const data = VENUS_CORE_MARKET_SELECTORS.liquidateBorrowAllowed +
    encodeAddress(debtMarket) +
    encodeAddress(collateralMarket) +
    encodeAddress(LIQUIDATOR) +
    encodeAddress(borrower) +
    encodeUint(repayAmount);
  const words = decodeWords(await rpc("eth_call", [{ to: UNITROLLER, data }, blockTag]));
  return words[0];
}
async function readSeizeTokens(borrower, debtMarket, collateralMarket, repayAmount, blockTag) {
  // VToken.liquidateBorrowFresh passes borrower, address(this) (the debt vToken),
  // collateral vToken and actual repay amount to the borrower-aware seize calculator.
  const data = VENUS_CORE_MARKET_SELECTORS.liquidateCalculateSeizeTokensBorrower +
    encodeAddress(borrower) +
    encodeAddress(debtMarket) +
    encodeAddress(collateralMarket) +
    encodeUint(repayAmount);
  const words = decodeWords(await rpc("eth_call", [{ to: UNITROLLER, data }, blockTag]), 2);
  return { errorCode: words[0], seizeTokens: words[1] };
}
async function readFlashFee(market, repayAmount, blockTag) {
  const data = selector("calculateFlashLoanFee(uint256)") + encodeUint(repayAmount);
  const words = decodeWords(await rpc("eth_call", [{ to: market, data }, blockTag]), 2);
  return { totalFee: words[0], protocolFee: words[1] };
}
async function readForcedFlags(borrower, markets, blockTag) {
  const mappingSlot = (key, slot) => venusKeccak256Hex("0x" + key + encodeUint(slot));
  const userBase = mappingSlot(encodeAddress(borrower), 50n);
  const results = {};
  for (const market of markets) {
    const marketSlot = mappingSlot(encodeAddress(market), 45n);
    const userMarketSlot = venusKeccak256Hex("0x" + encodeAddress(market) + userBase.slice(2));
    const [marketWord, userWord] = await Promise.all([
      rpc("eth_getStorageAt", [UNITROLLER, marketSlot, blockTag]),
      rpc("eth_getStorageAt", [UNITROLLER, userMarketSlot, blockTag])
    ]);
    results[market.toLowerCase()] = {
      marketWide: (decodeWords(marketWord)[0] & 1n) === 1n,
      forUser: (decodeWords(userWord)[0] & 1n) === 1n
    };
  }
  return results;
}

const PANCAKE_V2_ROUTER = "0x10ed43c718714eb63d5aa57b78b54704e256024e";
const WBNB = "0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c";
const BTCB = "0x7130d2a12b9bcbfae4f2634d864a1ee1ce3ead9c";
function encodeGetAmountsOut(amountIn, path) {
  return "0xd06ca61f" + encodeUint(amountIn) + encodeUint(64) +
    encodeUint(path.length) + path.map(encodeAddress).join("");
}
const quoteTokenCodeCache = new Map();
async function requireQuoteTokenCode(token, blockTag) {
  const key = token.toLowerCase();
  if (!quoteTokenCodeCache.has(key)) {
    quoteTokenCodeCache.set(key, rpc("eth_getCode", [key, blockTag]).then(code => {
      if (code === "0x") throw new Error("DEX path token has no code at pinned block: " + key);
      return true;
    }));
  }
  return quoteTokenCodeCache.get(key);
}
async function readPancakeV2Quote(tokenIn, tokenOut, amountIn, blockTag) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(tokenIn || "") || !/^0x[0-9a-fA-F]{40}$/.test(tokenOut || "")) {
    throw new Error("Invalid DEX input or output token");
  }
  const input = tokenIn.toLowerCase(), output = tokenOut.toLowerCase();
  const amount = BigInt(amountIn);
  if (amount <= 0n) throw new Error("DEX input amount must be positive");
  if (input === output) {
    return {
      router: null, path: [input], amountInRaw: amount.toString(),
      quotedOutputRaw: amount.toString(), minOutputRawAt100Bps: amount.toString(),
      slippageBps: 0, feesIncludedInQuote: false, settlement: "same_asset_no_swap", blockTag
    };
  }
  const routerCode = await rpc("eth_getCode", [PANCAKE_V2_ROUTER, blockTag]);
  if (routerCode === "0x") throw new Error("PancakeSwap V2 router has no code at pinned block");
  const connectors = [WBNB, BTCB, "0x55d398326f99059ff775485246999027b3197955",
    "0x8ac76a51cc950d9822d68b83fe1ad97b32cd580d", "0xe9e7cea3dedca5984780bafc599bd69add087d56"];
  const paths = [[input, output], ...connectors.map(token => [input, token, output]),
    [input, WBNB, BTCB, output], [input, BTCB, WBNB, output]]
    .map(path => path.map(token => token.toLowerCase()))
    .filter((path, index, all) => path.every((token, i) => i === 0 || token !== path[i-1]) &&
      new Set(path).size === path.length && all.findIndex(other => other.join(":") === path.join(":")) === index);
  const failures = [];
  for (const path of paths) {
    try {
      await Promise.all(path.map(token => requireQuoteTokenCode(token, blockTag)));
      const raw = await rpc("eth_call", [{ to: PANCAKE_V2_ROUTER, data: encodeGetAmountsOut(amount, path) }, blockTag]);
      const words = decodeWords(raw, 4);
      const offsetWords = Number(words[0] / 32n);
      if (!Number.isSafeInteger(offsetWords) || offsetWords < 1 || offsetWords >= words.length) throw new Error("Malformed getAmountsOut offset");
      const length = Number(words[offsetWords]);
      if (length !== path.length || offsetWords + 1 + length > words.length) throw new Error("Unexpected route length");
      const amounts = words.slice(offsetWords + 1, offsetWords + 1 + length);
      if (amounts[0] !== amount || amounts.some(value => value <= 0n)) throw new Error("Zero or mismatched route amounts");
      const quotedOutput = amounts.at(-1);
      return {
        router: PANCAKE_V2_ROUTER, path,
        amountInRaw: amount.toString(),
        quotedOutputRaw: quotedOutput.toString(),
        minOutputRawAt100Bps: (quotedOutput * 9900n / 10000n).toString(),
        slippageBps: 100, feesIncludedInQuote: true, blockTag
      };
    } catch (error) {
      failures.push(path.join(" -> ") + ": " + String(error).slice(0, 120));
    }
  }
  throw new Error("No verified PancakeSwap V2 route; " + failures.join(" | ").slice(0, 1200));
}

const chainId = await rpc("eth_chainId", []);
if (chainId !== "0x38") throw new Error("Expected BNB Chain 56, received " + chainId);
const commonHead = await selectCommonRecentRpcEndpoints();
const confirmationOffset = 15n;
if (commonHead <= confirmationOffset) throw new Error("Insufficient common block height");
const blockTag = "0x" + (commonHead - confirmationOffset).toString(16);
const flashSourceDiscovery = await inspectVenusFlashLoanSources({ rpc, unitroller: UNITROLLER, blockTag });
const configuredLookback = Number(process.env.VENUS_EVENT_LOOKBACK_BLOCKS || 900);
if (!Number.isSafeInteger(configuredLookback) || configuredLookback < 100 || configuredLookback > 1000) {
  throw new Error("VENUS_EVENT_LOOKBACK_BLOCKS must be an integer between 100 and 1000");
}
const pinnedBlockNumber = Number(BigInt(blockTag));
const eventDiscoveryFromBlock = Math.max(1, pinnedBlockNumber - configuredLookback + 1);
const recentBorrowerDiscovery = await discoverRecentVenusBorrowers({
  rpc,
  markets: flashSourceDiscovery.sources.map(source => ({ market: source.market, symbol: source.symbol || "unknown" })),
  fromBlock: eventDiscoveryFromBlock,
  toBlock: pinnedBlockNumber,
  chunkBlocks: Math.min(1000, configuredLookback),
  // Keep the 51-market eth_getLogs sweep sequential on the single verified archive RPC.
  // This avoids burst throttling that previously caused repeated HTTP 429 failures.
  concurrency: 1
});
const maxEventBorrowers = Number(process.env.VENUS_MAX_EVENT_BORROWERS || 75);
if (!Number.isSafeInteger(maxEventBorrowers) || maxEventBorrowers < 1 || maxEventBorrowers > 500) {
  throw new Error("VENUS_MAX_EVENT_BORROWERS must be an integer between 1 and 500");
}
const prioritizedEventBorrowers = recentBorrowerDiscovery.borrowersByRecency
  .slice(0, maxEventBorrowers)
  .map(item => item.borrower);
const BORROWERS_TO_CHECK = [...new Set([...BORROWERS, ...prioritizedEventBorrowers])].sort();
console.log("Recent Venus debt-event discovery: " + recentBorrowerDiscovery.borrowerCount +
  " unique accounts from " + recentBorrowerDiscovery.marketCount + " markets across blocks " +
  recentBorrowerDiscovery.fromBlock + "-" + recentBorrowerDiscovery.toBlock +
  "; merged scan set: " + BORROWERS_TO_CHECK.length + " accounts.");
if (flashSourceDiscovery.discoveryComplete !== true) {
  const incomplete = (flashSourceDiscovery.sources || [])
    .filter(source => source.readComplete !== true)
    .map(source => ({
      market: source.market,
      underlyingError: source.error || null,
      enabledError: source.enabledError || null,
      feeError: source.feeMantissaError || null,
      protocolShareError: source.protocolShareMantissaError || null,
      cashError: source.cashRawError || null,
      underlying: source.underlying,
      listed: source.isListed,
      enabled: source.enabled
    }));
  throw new Error("Incomplete pinned-block flash-source discovery; refusing to score liquidation candidates. " +
    JSON.stringify(incomplete));
}
const [treasuryPercentMantissa, unitrollerCode, liquidatorCode] = await Promise.all([
  readTreasuryPercent(blockTag),
  rpc("eth_getCode", [UNITROLLER, blockTag]),
  rpc("eth_getCode", [LIQUIDATOR, blockTag])
]);
if (unitrollerCode === "0x" || liquidatorCode === "0x") throw new Error("Missing BNB Core protocol code");
if (treasuryPercentMantissa > WAD) throw new Error("Invalid treasury percentage");

const results = [];
for (const borrower of BORROWERS_TO_CHECK) {
  const base = await inspectVenusCoreMarkets({
    rpc, unitroller: UNITROLLER, marketAddresses: [VUSDT_ANCHOR], borrower, blockTag
  });
  const enteredMarkets = base.enteredMarkets || [];
  const currentForcedFlags = enteredMarkets.length
    ? await readForcedFlags(borrower, enteredMarkets, blockTag)
    : {};
  const healthKnown = base.accountLiquidity?.errorCode === "0";
  const currentlyShortfall = base.accountLiquidity?.shortfallDetected === true;
  const currentlyForced = Object.values(currentForcedFlags).some(flags => flags.marketWide || flags.forUser);
  const vaiDebt = await readVaiDebt(borrower, blockTag);
  const restricted = await readLiquidatorBorrowerRestriction(borrower, blockTag);

  if (healthKnown && !currentlyShortfall && !currentlyForced) {
    results.push({
      borrower,
      historicalShortfallBlock: SOURCE_BLOCK,
      currentBlock: BigInt(blockTag).toString(),
      status: "historical_shortfall_not_currently_detected",
      accountLiquidity: base.accountLiquidity,
      enteredMarkets,
      currentForcedFlags,
      vaiDebtRaw: vaiDebt.toString(),
      borrowerRestricted: restricted,
      detailedPairChecksSkipped: true,
      reason: "No current account shortfall and no market-wide or borrower-specific forced-liquidation flag on the entered markets."
    });
    continue;
  }

  const report = enteredMarkets.length
    ? await inspectVenusCoreMarkets({ rpc, unitroller: UNITROLLER, marketAddresses: enteredMarkets, borrower, blockTag })
    : base;
  const positions = [];
  const positionErrors = [];
  for (const market of enteredMarkets) {
    try {
      positions.push(await readPosition(market, borrower, blockTag));
    } catch (error) {
      positionErrors.push({ market, error: String(error).slice(0, 240) });
    }
  }
  const debts = positions.filter(position => BigInt(position.borrowRaw) > 0n);
  const collateral = positions.filter(position => BigInt(position.vTokenBalanceRaw) > 0n);
  const closeFactor = BigInt(report.closeFactorMantissa);
  const pairs = [];

  for (const debt of debts) {
    for (const asset of collateral) {
      if (debt.market === asset.market) continue;
      if (debt.nativeAsset || asset.nativeAsset) {
        pairs.push({
          debtMarket: debt.market,
          collateralMarket: asset.market,
          status: "unsupported_native_BNB",
          reason: "The current Executor deliberately excludes vBNB/native BNB."
        });
        continue;
      }

      const debtRaw = BigInt(debt.borrowRaw);
      const debtStoredRaw = BigInt(debt.borrowStoredRaw);
      const repayAmount = calculateConservativeRepayAmount({
        storedBorrowRaw: debtStoredRaw,
        accruedBorrowRaw: debtRaw,
        closeFactorMantissa: closeFactor
      });
      if (repayAmount === 0n) continue;

      const sameUnderlyingFlashSources = flashSourceDiscovery.sources
        .filter(source => source.underlying?.toLowerCase() === debt.underlying.toLowerCase() &&
          source.isListed === true && source.enabled === true &&
          typeof source.feeMantissa === "string" && /^\d+$/.test(source.feeMantissa) &&
          typeof source.cashRaw === "string" && /^\d+$/.test(source.cashRaw))
        .map(source => ({
          market: source.market,
          feeMantissa: source.feeMantissa,
          cashRaw: source.cashRaw,
          cashSufficient: BigInt(source.cashRaw) >= repayAmount,
          sameAsDebtMarket: source.market.toLowerCase() === debt.market.toLowerCase()
        }))
        .sort((a,b) => {
          const feeA=BigInt(a.feeMantissa), feeB=BigInt(b.feeMantissa);
          if(feeA!==feeB) return feeA<feeB?-1:1;
          const cashA=BigInt(a.cashRaw), cashB=BigInt(b.cashRaw);
          return cashA===cashB?0:cashA>cashB?-1:1;
        });
      const selectedFlashLoanSource = flashSourceDiscovery.flashLoanPaused === false
        // Until a deployed executor is verified against alternate-market callbacks,
        // only accept a flash source that is the exact debt market being repaid.
        ? sameUnderlyingFlashSources.find(source => source.cashSufficient && source.sameAsDebtMarket) || null
        : null;

      try {
        const [allowedResult, seizeResult, feeResult] = await Promise.all([
          readLiquidationAllowed(debt.market, asset.market, borrower, repayAmount, blockTag)
            .then(value => ({ value })).catch(error => ({ error: String(error).slice(0, 300) })),
          readSeizeTokens(borrower, debt.market, asset.market, repayAmount, blockTag)
            .then(value => ({ value })).catch(error => ({ error: String(error).slice(0, 300) })),
          selectedFlashLoanSource
            ? readFlashFee(selectedFlashLoanSource.market, repayAmount, blockTag)
                .then(value => ({ value })).catch(error => ({ error: String(error).slice(0, 300) }))
            : Promise.resolve({ value: null })
        ]);
        if (allowedResult.error || seizeResult.error || (selectedFlashLoanSource && feeResult.error)) {
          pairs.push({
            debtMarket: debt.market,
            collateralMarket: asset.market,
            status: "pair_read_error",
            liquidationAllowedError: allowedResult.error || null,
            seizeCalculationError: seizeResult.error || null,
            flashLoanFeeError: feeResult.error || null
          });
          continue;
        }
        const allowedCode = allowedResult.value;
        const seize = seizeResult.value;
        const fee = feeResult.value;
        const debtMarketConfig = report.marketConfigs[debt.market];
        const collateralMarketConfig = report.marketConfigs[asset.market];
        const debtFlash = report.flashLoanMarkets[debt.market];

        const collateralCash = report.flashLoanMarkets[asset.market]?.cashRaw;
        const incentiveRaw = report.effectiveLiquidationIncentives?.[asset.market];
        const seizeError = seize.errorCode;
        let callerSeize = 0n;
        let treasurySeize = 0n;
        let collateralUnderlyingOut = 0n;
        let totalSeizeUnderlying = 0n;
        if (seizeError === 0n && incentiveRaw) {
          const incentive = BigInt(incentiveRaw);
          if (incentive >= WAD) {
            const bonusAmount = (seize.seizeTokens * (incentive - WAD)) / incentive;
            treasurySeize = (bonusAmount * treasuryPercentMantissa) / WAD;
            callerSeize = seize.seizeTokens - treasurySeize;
            collateralUnderlyingOut = (callerSeize * BigInt(asset.exchangeRateMantissa)) / WAD;
            totalSeizeUnderlying = (seize.seizeTokens * BigInt(asset.exchangeRateMantissa)) / WAD;
          }
        }
        const debtCash = debtFlash && typeof debtFlash.cashRaw === "string" ? BigInt(debtFlash.cashRaw) : 0n;
        const selectedSourceState = selectedFlashLoanSource
          ? flashSourceDiscovery.sources.find(source => source.market.toLowerCase() === selectedFlashLoanSource.market.toLowerCase())
          : null;
        const flashSourceCash = selectedFlashLoanSource ? BigInt(selectedFlashLoanSource.cashRaw) : 0n;
        const collateralCashRaw = typeof collateralCash === "string" ? BigInt(collateralCash) : 0n;
        const debtFlashEnabled = selectedSourceState?.enabled === true;
        const flashCashSufficient = selectedFlashLoanSource !== null && flashSourceCash >= repayAmount;
        // Liquidator may redeem its treasury share before the executor redeems its share;
        // require enough cash for the full seizure to avoid assuming a queued treasury redemption.
        const redeemCashSufficient = collateralCashRaw >= totalSeizeUnderlying;
        const protocolEligible = allowedCode === 0n && seizeError === 0n;
        const pairSupported = !debt.nativeAsset && !asset.nativeAsset;
        const effectiveIncentiveAvailable = Boolean(incentiveRaw);
        const collateralSeizurePositive = callerSeize > 0n && collateralUnderlyingOut > 0n;
        const debtListed = debtMarketConfig?.isListed === true;
        const collateralListed = collateralMarketConfig?.isListed === true;
        const flashLoanNotPaused = report.flashLoan?.paused === false && flashSourceDiscovery.flashLoanPaused === false;
        const debtLiquidationNotPaused = report.liquidationPause?.[debt.market] === false;
        const collateralRedeemNotPaused = report.redeemPause?.[asset.market] === false;
        const executableChecks = {
          protocolNotPaused: report.protocolPaused === false,
          flashLoanNotPaused,
          debtMarketListed: debtListed,
          collateralMarketListed: collateralListed,
          liquidationPolicyAllowed: protocolEligible,
          debtLiquidationNotPaused,
          collateralRedeemNotPaused,
          effectiveIncentiveAvailable,
          collateralSeizurePositive,
          debtFlashLoanEnabled: debtFlashEnabled,
          flashLoanSourceAvailable: selectedFlashLoanSource !== null,
          flashLoanCashSufficient: flashCashSufficient,
          collateralRedeemCashSufficient: redeemCashSufficient,
          borrowerNotRestricted: !restricted,
          noVAIdebt: vaiDebt === 0n,
          standardErc20Markets: pairSupported
        };
        const protocolCandidate = Object.values(executableChecks).every(Boolean);
        const failedExecutableChecks = Object.entries(executableChecks)
          .filter(([, passed]) => !passed)
          .map(([check]) => check);
        let dexQuote = null;
        let grossProfitRaw = null;
        let minimumGrossProfitRaw = null;
        let dexQuoteError = null;
        if (protocolCandidate) {
          try {
            dexQuote = await readPancakeV2Quote(asset.underlying, debt.underlying, collateralUnderlyingOut, blockTag);
            grossProfitRaw = (BigInt(dexQuote.quotedOutputRaw) - repayAmount - fee.totalFee).toString();
            minimumGrossProfitRaw = (BigInt(dexQuote.minOutputRawAt100Bps) - repayAmount - fee.totalFee).toString();
          } catch (error) {
            dexQuoteError = String(error).slice(0, 300);
          }
        }
        pairs.push({
          debtMarket: debt.market,
          debtUnderlying: debt.underlying,
          repayAmountRaw: repayAmount.toString(),
          repayAmount: formatUnits(repayAmount, debt.underlyingDecimals),
          borrowBalanceStoredRaw: debtStoredRaw.toString(),
          borrowBalanceAccruedRaw: debtRaw.toString(),
          repayAmountBasis: "lower of stored/accrued debt × close factor; conservative for direct Comptroller policy read",
          debtUnderlyingDecimals: debt.underlyingDecimals,
          flashLoanFeeRaw: fee?.totalFee?.toString() || null,
          flashLoanProtocolFeeRaw: fee?.protocolFee?.toString() || null,
          debtFlashLoanEnabled: debtFlashEnabled,
          debtMarketCashRaw: debtCash.toString(),
          flashLoanSourceAvailable: selectedFlashLoanSource !== null,
          flashLoanCashRaw: flashSourceCash.toString(),
          flashLoanCashSufficient: flashCashSufficient,
          flashLoanSourceCandidates: sameUnderlyingFlashSources,
          selectedFlashLoanSource: selectedFlashLoanSource?.market || null,
          alternateFlashLoanSourceAvailable: Boolean(selectedFlashLoanSource && !selectedFlashLoanSource.sameAsDebtMarket),
          executorSourceCompatibility: selectedFlashLoanSource
            ? selectedFlashLoanSource.sameAsDebtMarket ? "same_market_candidate" : "alternate_source_requires_executor_compatibility_verification"
            : "no_verified_sufficient_source",
          collateralMarket: asset.market,
          collateralUnderlying: asset.underlying,
          liquidationAllowedErrorCode: allowedCode.toString(),
          seizeCalculationErrorCode: seizeError.toString(),
          totalSeizeVTokensRaw: seize.seizeTokens.toString(),
          treasurySeizeVTokensRaw: treasurySeize.toString(),
          executorSeizeVTokensRaw: callerSeize.toString(),
          collateralUnderlyingOutRaw: collateralUnderlyingOut.toString(),
          dexQuote,
          dexQuoteError,
          grossProfitBeforeGasRaw: grossProfitRaw,
          grossProfitBeforeGas: grossProfitRaw === null ? null : formatUnits(BigInt(grossProfitRaw), debt.underlyingDecimals),
          minimumGrossProfitBeforeGasRaw: minimumGrossProfitRaw,
          minimumGrossProfitBeforeGas: minimumGrossProfitRaw === null ? null : formatUnits(BigInt(minimumGrossProfitRaw), debt.underlyingDecimals),
          totalSeizeUnderlyingRaw: totalSeizeUnderlying.toString(),
          collateralCashRaw: collateralCashRaw.toString(),
          collateralRedeemCashSufficient: redeemCashSufficient,
          borrowerRestricted: restricted,
          vaiDebtRaw: vaiDebt.toString(),
          treasuryPercentMantissa: treasuryPercentMantissa.toString(),
          effectiveLiquidationIncentiveMantissa: incentiveRaw || null,
          protocolEligible,
          effectiveIncentiveAvailable,
          collateralSeizurePositive,
          executorAuthorization: "pending_custom_executor_not_deployed",
          executorOperatorAccess: "unknown_until_deployment_and_allowlist_check",
          tokenAllowlist: "pending_manual_owner_review",
          executableChecks,
          failedExecutableChecks,
          status: protocolCandidate
            ? "protocol_candidate_pre_gas_and_executor_authorization"
            : "blocked_or_unverified"
        });
      } catch (error) {
        pairs.push({
          debtMarket: debt.market,
          collateralMarket: asset.market,
          status: "pair_read_error",
          error: String(error).slice(0, 300)
        });
      }
    }
  }

  results.push({
    borrower,
    historicalShortfallBlock: SOURCE_BLOCK,
    currentBlock: BigInt(blockTag).toString(),
    status: "current_shortfall_or_forced_liquidation_recheck",
    accountLiquidity: report.accountLiquidity,
    enteredMarkets,
    currentForcedFlags,
    marketPauseStates: {
      liquidation: report.liquidationPause,
      seize: report.seizePause,
      redeem: report.redeemPause
    },
    marketFlashLoanStates: report.flashLoanMarkets,
    debtPositionCount: debts.length,
    collateralPositionCount: collateral.length,
    debtPositions: debts,
    collateralPositions: collateral,
    positionErrors,
    vaiDebtRaw: vaiDebt.toString(),
    borrowerRestricted: restricted,
    protocolPaused: report.protocolPaused,
    flashLoanPaused: report.flashLoan?.paused,
    closeFactorMantissa: report.closeFactorMantissa,
    forcedLiquidation: report.forcedLiquidation,
    pairs
  });
}

const summary = results.map(result => ({
  borrower: result.borrower,
  shortfallRaw: result.accountLiquidity?.shortfallRaw ?? null,
  shortfallDetected: result.accountLiquidity?.shortfallDetected ?? null,
  status: result.status,
  vaiDebtRaw: result.vaiDebtRaw,
  borrowerRestricted: result.borrowerRestricted,
  debtMarkets: result.debtPositionCount,
  collateralMarkets: result.collateralPositionCount,
  protocolCandidatePairs: (result.pairs || []).filter(pair => pair.status === "protocol_candidate_pre_gas_and_executor_authorization").length,
  dexQuotedPairs: (result.pairs || []).filter(pair => pair.dexQuote !== null && pair.dexQuote !== undefined).length,
  positiveGrossBeforeGasPairs: (result.pairs || []).filter(pair => typeof pair.grossProfitBeforeGasRaw === "string" && /^-?\d+$/.test(pair.grossProfitBeforeGasRaw) && BigInt(pair.grossProfitBeforeGasRaw) > 0n).length,
  alternateFlashSourcePairs: (result.pairs || []).filter(pair => pair.alternateFlashLoanSourceAvailable === true).length,
  selectedFlashLoanSources: [...new Set((result.pairs || []).map(pair => pair.selectedFlashLoanSource).filter(Boolean))],
  pairChecks: (result.pairs || []).length
}));
const positiveCandidatesByDebtToken = results
  .flatMap(result => (result.pairs || []).map(pair => ({ borrower: result.borrower, ...pair })))
  .filter(pair => typeof pair.grossProfitBeforeGasRaw === "string"
    && /^-?\d+$/.test(pair.grossProfitBeforeGasRaw)
    && BigInt(pair.grossProfitBeforeGasRaw) > 0n)
  .reduce((groups, pair) => {
    const key = pair.debtUnderlying || "unknown";
    (groups[key] ||= []).push(pair);
    return groups;
  }, {});
const rankedGrossPositiveByDebtToken = Object.entries(positiveCandidatesByDebtToken)
  .map(([debtUnderlying, candidates]) => ({
    debtUnderlying,
    decimals: candidates[0]?.debtUnderlyingDecimals ?? null,
    positiveCandidateCount: candidates.length,
    candidates: candidates
      .sort((a, b) => BigInt(a.grossProfitBeforeGasRaw) > BigInt(b.grossProfitBeforeGasRaw) ? -1
        : BigInt(a.grossProfitBeforeGasRaw) < BigInt(b.grossProfitBeforeGasRaw) ? 1 : 0)
      .slice(0, 10)
      .map(pair => ({
        borrower: pair.borrower,
        debtMarket: pair.debtMarket,
        collateralMarket: pair.collateralMarket,
        repayAmount: pair.repayAmount,
        grossProfitBeforeGas: pair.grossProfitBeforeGas,
        minimumGrossProfitBeforeGas: pair.minimumGrossProfitBeforeGas,
        flashLoanFeeRaw: pair.flashLoanFeeRaw,
        selectedFlashLoanSource: pair.selectedFlashLoanSource,
        dexPath: pair.dexQuote?.path ?? null,
        executorAuthorization: pair.executorAuthorization,
        status: pair.status
      }))
  }))
  .sort((a, b) => b.positiveCandidateCount - a.positiveCandidateCount);

const totals = summary.reduce((acc, item) => ({
  borrowers: acc.borrowers + 1,
  pairChecks: acc.pairChecks + item.pairChecks,
  protocolCandidatePairs: acc.protocolCandidatePairs + item.protocolCandidatePairs,
  dexQuotedPairs: acc.dexQuotedPairs + item.dexQuotedPairs,
  positiveGrossBeforeGasPairs: acc.positiveGrossBeforeGasPairs + item.positiveGrossBeforeGasPairs
}), { borrowers: 0, pairChecks: 0, protocolCandidatePairs: 0, dexQuotedPairs: 0, positiveGrossBeforeGasPairs: 0 });

console.log(JSON.stringify({
  status: "read_only_historical_shortfall_recheck",
  chainId: "56",
  latestBlock: commonHead.toString(),
  blockTag,
  confirmationOffset: confirmationOffset.toString(),
  sourceBlock: SOURCE_BLOCK,
  borrowerCount: BORROWERS_TO_CHECK.length,
  staticHistoricalBorrowerCount: BORROWERS.length,
  recentEventDiscovery: recentBorrowerDiscovery,
  eventBorrowerRecheckCap: maxEventBorrowers,
  eventBorrowersSelectedForRecheck: prioritizedEventBorrowers.length,
  treasuryPercentMantissa: treasuryPercentMantissa.toString(),
  flashSourceDiscovery,
  borrowAccounting: "borrowBalanceCurrent and borrowBalanceStored via eth_call at the same pinned block; repay uses the lower balance times close factor to avoid false TOO_MUCH_REPAY from a non-atomic policy read",
  customExecutorAuthorization: "not_deployed_and_not_checked",
  dexQuote: "PancakeSwap V2 multi-route quote across direct, WBNB, BTCB, USDT, USDC and BUSD paths for protocol candidates",
  gasEstimate: "not_checked",
  profitability: "gross_before_gas_only_when_quote_succeeds",
  totals,
  summary,
  rankedGrossPositiveByDebtToken,
  results,
  limitations: [
    "The static seed accounts are historical event participants with Shortfall at block " + SOURCE_BLOCK + "; this run also adds debt-event participants from the explicitly bounded recent event window.",
    "Recent Borrow and RepayBorrow events are scanned across every currently discovered Core market; up to " + maxEventBorrowers + " most recently active event-derived accounts are prioritized for current-state rechecks.",
    "Event discovery may identify more accounts than the per-run recheck cap; the full candidate count and per-account event activity are retained in recentBorrowerDiscovery output.",
    "The event-derived candidate window is limited to " + configuredLookback + " blocks; older active borrowers are not guaranteed to be discovered by this incremental scan.",
    "All state reads use eth_call or eth_getStorageAt at the same block; borrowBalanceCurrent interest accrual is simulated only and no state changes are persisted.",
    "The repay cap is conservative: it uses the lower of stored and accrued borrow balances because the separate Comptroller policy eth_call does not atomically accrue market interest first.",
    "A protocol liquidationAllowed error code of zero is a read-only eligibility signal, not proof the entire Liquidator call or transaction will succeed.",
    "The current Executor has not been deployed or authorized in Core; its borrower restriction allowlist entry cannot yet be checked.",
    "PancakeSwap V2 quotes are read-only fixed-block snapshots across direct, WBNB, BTCB, USDT, USDC and BUSD routes with a 1% minimum-output haircut; no transaction-specific gas estimate, exact calldata simulation, or net profitability is included.",
    "A flash-loan fee is queried only from a positively identified enabled and cash-sufficient source. No fee is fabricated by querying the debt market when no source is eligible.",
    "VAI debt, native BNB, paused states, collateral redemption cash and flash-loan liquidity are treated as hard gates where data is available.",
    "The draft PR #17 executor now separates flashLoanMarket from debtMarket and has mock-based coverage; it remains unmerged, undeployed and not authorized on-chain.",
    "No transaction is signed or submitted."
  ]
}, null, 2));