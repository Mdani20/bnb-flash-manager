// Read-only Venus Core position and liquidation math helpers.
// All RPC reads must use the same pinned blockTag supplied by the caller.
// No signing, approvals, database writes, or transaction submission occur here.
import { venusLiquidatorSelector as selector } from "./venus-liquidator-verifier.js";
import { multicall3 } from "./multicall3.js";

const WAD = 10n ** 18n;
const SELECTORS = {
  getAssetsIn: "0xabfceffc",
  getAccountSnapshot: "0xc37f68e2",
  underlying: "0x6f307dc3",
  decimals: "0x313ce567",
  getAccountLiquidity: "0x5ec88c79"
};

function word(hex, index) {
  if (typeof hex !== "string" || !/^0x[0-9a-fA-F]*$/.test(hex)) throw new Error("Invalid ABI hex");
  const body = hex.slice(2);
  const start = index * 64;
  const value = body.slice(start, start + 64);
  if (value.length !== 64) throw new Error("ABI response is truncated");
  return BigInt("0x" + value);
}
function addressWord(hex, index) {
  return "0x" + word(hex, index).toString(16).padStart(40, "0").slice(-40);
}
function encodeAddress(address) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) throw new Error("Invalid address");
  return address.slice(2).toLowerCase().padStart(64, "0");
}
function decodeAddressArray(hex) {
  const offset = Number(word(hex, 0) / 32n);
  const length = Number(word(hex, offset));
  if (!Number.isSafeInteger(length) || length > 256) throw new Error("Assets array length is invalid");
  const values = [];
  for (let i = 0; i < length; i++) values.push(addressWord(hex, offset + 1 + i).toLowerCase());
  return values;
}
async function ethCall(rpc, to, data, blockTag) {
  const result = await rpc("eth_call", [{ to, data }, blockTag]);
  if (typeof result !== "string" || !/^0x[0-9a-fA-F]+$/.test(result)) throw new Error("Malformed eth_call result");
  return result;
}

async function readContractCalls({ rpc, multicall, calls, blockTag }) {
  const results = multicall
    ? await multicall(calls, blockTag)
    : await Promise.all(calls.map(call => ethCall(rpc, call.to, call.data, blockTag)));
  if (!Array.isArray(results) || results.length !== calls.length) {
    throw new Error("Contract batch returned an unexpected result count");
  }
  for (const result of results) {
    if (typeof result !== "string" || !/^0x[0-9a-fA-F]+$/.test(result)) {
      throw new Error("Malformed contract batch result");
    }
  }
  return results;
}
function safeDecimals(raw) {
  const n = Number(word(raw, 0));
  if (!Number.isInteger(n) || n < 0 || n > 36) throw new Error("Token decimals out of supported range");
  return n;
}
function formatUnits(raw, decimals) {
  const n = BigInt(raw);
  const base = 10n ** BigInt(decimals);
  const whole = n / base;
  const fraction = (n % base).toString().padStart(decimals, "0").replace(/0+$/, "");
  return fraction ? whole.toString() + "." + fraction : whole.toString();
}

// marketAddresses are obtained from the account's getAssetsIn result.
// A failed market read rejects the entire snapshot: missing data is never treated as zero.
export async function readAccountPositions({ rpc, multicall, comptroller, account, blockTag, nativeMarkets = {} }) {
  if (!/^0x[0-9a-fA-F]{40}$/.test(comptroller) || !/^0x[0-9a-fA-F]{40}$/.test(account)) {
    throw new Error("Invalid Comptroller/account address");
  }
  const assetsHex = await ethCall(rpc, comptroller, SELECTORS.getAssetsIn + encodeAddress(account), blockTag);
  const markets = decodeAddressArray(assetsHex);
  const calls = [];
  const callGroups = markets.map(market => {
    const group = { snapshotIndex: calls.length, decimalsIndex: calls.length + 1, underlyingIndex: null };
    calls.push(
      { to: market, data: SELECTORS.getAccountSnapshot + encodeAddress(account) },
      { to: market, data: SELECTORS.decimals }
    );
    if (nativeMarkets[market.toLowerCase()] === undefined) {
      group.underlyingIndex = calls.length;
      calls.push({ to: market, data: SELECTORS.underlying });
    }
    return group;
  });
  const marketResults = await readContractCalls({ rpc, multicall, calls, blockTag });
  const positions = [];
  const underlyingDecimalCalls = [];
  const underlyingDecimalIndexes = [];
  for (let i = 0; i < markets.length; i++) {
    const market = markets[i];
    const nativeDecimals = nativeMarkets[market.toLowerCase()];
    const group = callGroups[i];
    const snapshot = marketResults[group.snapshotIndex];
    const vDecimalsHex = marketResults[group.decimalsIndex];
    const underlyingHex = group.underlyingIndex === null ? null : marketResults[group.underlyingIndex];
    if (snapshot.length < 2 + 64 * 4) throw new Error("Account snapshot response is incomplete for " + market);
    const errorCode = word(snapshot, 0);
    if (errorCode !== 0n) throw new Error("getAccountSnapshot returned error for " + market);
    const vTokenBalanceRaw = word(snapshot, 1);
    const borrowBalanceRaw = word(snapshot, 2);
    const exchangeRateMantissa = word(snapshot, 3);
    const underlying = nativeDecimals === undefined ? addressWord(underlyingHex, 0) : "native";
    let underlyingDecimals;
    if (nativeDecimals !== undefined) {
      underlyingDecimals = Number(nativeDecimals);
      if (!Number.isInteger(underlyingDecimals) || underlyingDecimals < 0 || underlyingDecimals > 36) {
        throw new Error("Invalid configured native underlying decimals for " + market);
      }
    } else {
      if (underlying === "0x0000000000000000000000000000000000000000") {
        throw new Error("Zero underlying address requires explicit native market metadata: " + market);
      }
      underlyingDecimalIndexes.push(i);
      underlyingDecimalCalls.push({ to: underlying, data: SELECTORS.decimals });
    }
    const vTokenDecimals = safeDecimals(vDecimalsHex);
    const underlyingBalanceRaw = vTokenBalanceRaw * exchangeRateMantissa / WAD;
    positions.push({
      market, underlying, underlyingDecimals, vTokenDecimals,
      vTokenBalanceRaw: vTokenBalanceRaw.toString(),
      borrowBalanceRaw: borrowBalanceRaw.toString(),
      exchangeRateMantissa: exchangeRateMantissa.toString(),
      underlyingBalanceRaw: underlyingBalanceRaw.toString(),
      suppliedUnderlying: underlyingDecimals === undefined ? null : formatUnits(underlyingBalanceRaw, underlyingDecimals),
      borrowedUnderlying: underlyingDecimals === undefined ? null : formatUnits(borrowBalanceRaw, underlyingDecimals)
    });
  }
  if (underlyingDecimalCalls.length) {
    const decimalsResults = await readContractCalls({ rpc, multicall, calls: underlyingDecimalCalls, blockTag });
    for (let j = 0; j < decimalsResults.length; j++) {
      const index = underlyingDecimalIndexes[j];
      const position = positions[index];
      const underlyingDecimals = safeDecimals(decimalsResults[j]);
      position.underlyingDecimals = underlyingDecimals;
      position.suppliedUnderlying = formatUnits(BigInt(position.underlyingBalanceRaw), underlyingDecimals);
      position.borrowedUnderlying = formatUnits(BigInt(position.borrowBalanceRaw), underlyingDecimals);
    }
  }
  return { account: account.toLowerCase(), comptroller: comptroller.toLowerCase(), blockTag, marketCount: positions.length, positions };
}

// Reads accrued borrow debt and exchange rate through pinned-block eth_call.
// Supplying a Multicall3 callback batches market reads without changing chain state.
export async function readAccruedAccountPositions(args) {
  const snapshot = await readAccountPositions(args);
  const { rpc, multicall, account, blockTag } = args;
  const borrowBalanceCurrentSelector = selector("borrowBalanceCurrent(address)");
  const exchangeRateCurrentSelector = selector("exchangeRateCurrent()");
  const calls = [];
  for (const position of snapshot.positions) {
    calls.push(
      { to: position.market, data: borrowBalanceCurrentSelector + encodeAddress(account) },
      { to: position.market, data: exchangeRateCurrentSelector }
    );
  }
  const results = await readContractCalls({ rpc, multicall, calls, blockTag });
  const accruedPositions = snapshot.positions.map((position, index) => {
    const accruedBorrowRaw = word(results[index * 2], 0);
    const accruedExchangeRate = word(results[index * 2 + 1], 0);
    if (accruedExchangeRate === 0n) throw new Error("Accrued exchange rate is zero for " + position.market);
    const currentSupplyRaw = BigInt(position.vTokenBalanceRaw) * accruedExchangeRate / WAD;
    return {
      ...position,
      borrowBalanceRaw: accruedBorrowRaw.toString(),
      exchangeRateMantissa: accruedExchangeRate.toString(),
      underlyingBalanceRaw: currentSupplyRaw.toString(),
      suppliedUnderlying: formatUnits(currentSupplyRaw, position.underlyingDecimals),
      borrowedUnderlying: formatUnits(accruedBorrowRaw, position.underlyingDecimals),
      accountingMode: "accrued via pinned-block eth_call"
    };
  });
  return {
    ...snapshot,
    accountingMode: "accrued via pinned-block eth_call; no state changes persisted",
    positions: accruedPositions
  };
}

// Uses on-chain protocol math for seized vTokens. The caller must supply values
// read from the same block and the verified deployed ABI selector.
export async function calculateLiquidationPair({
  rpc, comptroller, borrowedMarket, collateralMarket, debtRaw,
  closeFactorMantissa, collateralVTokenBalanceRaw,
  seizeTokensSelector, blockTag
}) {
  for (const a of [comptroller, borrowedMarket, collateralMarket]) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(a)) throw new Error("Invalid market/comptroller address");
  }
  if (!/^0x[0-9a-fA-F]{8}$/.test(seizeTokensSelector || "")) {
    throw new Error("A verified liquidateCalculateSeizeTokens selector is required");
  }
  const debt = BigInt(debtRaw);
  const closeFactor = BigInt(closeFactorMantissa);
  const collateralBalance = BigInt(collateralVTokenBalanceRaw);
  if (debt <= 0n || closeFactor <= 0n || closeFactor > WAD) {
    throw new Error("Debt or close factor is invalid");
  }
  const maxRepayRaw = debt * closeFactor / WAD;
  if (maxRepayRaw === 0n) throw new Error("Close-factor repay amount rounds to zero");
  const encodeSeizeCall = repayRaw =>
    seizeTokensSelector + encodeAddress(borrowedMarket) +
    encodeAddress(collateralMarket) + repayRaw.toString(16).padStart(64, "0");
  const readSeize = async repayRaw => {
    const result = await ethCall(rpc, comptroller, encodeSeizeCall(repayRaw), blockTag);
    const errorCode = word(result, 0);
    if (errorCode !== 0n) throw new Error("Comptroller rejected seize calculation: " + errorCode);
    return word(result, 1);
  };

  // Seize output is monotonic in repay amount for a fixed block/market pair.
  // Find the largest repay whose gross seizure fits the account's collateral.
  let low = 1n;
  let high = maxRepayRaw;
  let executableRepayRaw = 0n;
  let grossSeizeTokensRaw = 0n;
  let iterations = 0;
  while (low <= high && iterations < 256) {
    iterations++;
    const mid = (low + high) / 2n;
    const seize = await readSeize(mid);
    if (seize <= collateralBalance) {
      executableRepayRaw = mid;
      grossSeizeTokensRaw = seize;
      low = mid + 1n;
    } else {
      high = mid - 1n;
    }
  }
  if (low <= high) throw new Error("Collateral repay search exceeded its iteration bound");
  const collateralLimited = executableRepayRaw < maxRepayRaw;
  return {
    blockTag,
    borrowedMarket: borrowedMarket.toLowerCase(),
    collateralMarket: collateralMarket.toLowerCase(),
    debtRaw: debt.toString(),
    closeFactorMantissa: closeFactor.toString(),
    maxRepayRaw: maxRepayRaw.toString(),
    executableRepayRaw: executableRepayRaw.toString(),
    grossSeizeTokensRaw: grossSeizeTokensRaw.toString(),
    collateralAvailableRaw: collateralBalance.toString(),
    collateralLimited,
    eligibleForFurtherChecks: executableRepayRaw > 0n
  };
}

// All monetary inputs are integer base units. Gas is gasLimit * maxFeePerGas.
// Output remains integer base units of the chosen numeraire; no float arithmetic.
export function simulateNetProfit({
  grossRevenueRaw, repayValueRaw, flashFeeRaw, gasLimit,
  maxFeePerGasRaw, swapFeeRaw = "0", slippageRaw = "0",
  minimumProfitRaw = "0"
}) {
  const values = [grossRevenueRaw, repayValueRaw, flashFeeRaw, gasLimit,
    maxFeePerGasRaw, swapFeeRaw, slippageRaw, minimumProfitRaw].map(BigInt);
  if (values.some(v => v < 0n)) throw new Error("Simulation inputs cannot be negative");
  const [revenue, repay, flashFee, gas, maxFee, swapFee, slippage, minimum] = values;
  const gasCost = gas * maxFee;
  const net = revenue - repay - flashFee - gasCost - swapFee - slippage;
  return {
    grossRevenueRaw: revenue.toString(),
    repayValueRaw: repay.toString(),
    flashFeeRaw: flashFee.toString(),
    gasCostRaw: gasCost.toString(),
    swapFeeRaw: swapFee.toString(),
    slippageRaw: slippage.toString(),
    netProfitRaw: net.toString(),
    minimumProfitRaw: minimum.toString(),
    eligible: net > 0n && net >= minimum
  };
}

export const ABI_SELECTORS = Object.freeze({ ...SELECTORS });


// BNB Core v10.4+ borrower-aware seize calculation.
// This matches MarketFacet.liquidateCalculateSeizeTokens(address borrower,address vTokenBorrowed,
// address vTokenCollateral,uint256 actualRepayAmount), not the older 3-argument overload.
export async function calculateCoreLiquidationPair({
  rpc, comptroller, borrower, borrowedMarket, collateralMarket, debtRaw,
  closeFactorMantissa, collateralVTokenBalanceRaw,
  effectiveLiquidationIncentiveMantissa, treasuryPercentMantissa,
  forcedLiquidationEnabled = false, blockTag
}) {
  for (const a of [comptroller, borrower, borrowedMarket, collateralMarket]) {
    if (!/^0x[0-9a-fA-F]{40}$/.test(a || "")) throw new Error("Invalid BNB Core liquidation address");
  }
  if (typeof rpc !== "function") throw new Error("RPC function is required");
  if (!/^0x[0-9a-fA-F]+$/.test(blockTag || "")) throw new Error("A fixed blockTag is required");
  const debt = BigInt(debtRaw);
  const closeFactor = BigInt(closeFactorMantissa);
  const collateralBalance = BigInt(collateralVTokenBalanceRaw);
  const incentive = BigInt(effectiveLiquidationIncentiveMantissa);
  const treasuryPercent = BigInt(treasuryPercentMantissa);
  if (debt <= 0n || collateralBalance < 0n) throw new Error("Debt or collateral balance is invalid");
  if (!forcedLiquidationEnabled && (closeFactor <= 0n || closeFactor > WAD)) {
    throw new Error("Close factor must be in (0,1e18] when forced liquidation is disabled");
  }
  if (incentive < WAD || treasuryPercent < 0n || treasuryPercent > WAD) {
    throw new Error("Effective liquidation incentive or treasury percentage is invalid");
  }
  const maxRepayRaw = forcedLiquidationEnabled ? debt : debt * closeFactor / WAD;
  if (maxRepayRaw === 0n) throw new Error("Maximum repay amount rounds to zero");

  const seizeSelector = selector("liquidateCalculateSeizeTokens(address,address,address,uint256)");
  const encodeSeizeCall = repayRaw =>
    seizeSelector + encodeAddress(borrower) + encodeAddress(borrowedMarket) +
    encodeAddress(collateralMarket) + repayRaw.toString(16).padStart(64,"0");
  const readGrossSeize = async repayRaw => {
    const result = await ethCall(rpc,comptroller,encodeSeizeCall(repayRaw),blockTag);
    const errorCode = word(result,0);
    if (errorCode !== 0n) throw new Error("BNB Core borrower-aware seize calculation failed with error "+errorCode);
    return word(result,1);
  };

  let low=1n, high=maxRepayRaw, executableRepayRaw=0n, grossSeizeTokensRaw=0n, iterations=0;
  while(low<=high && iterations<256) {
    iterations++;
    const mid=(low+high)/2n;
    const seized=await readGrossSeize(mid);
    if(seized<=collateralBalance) {
      executableRepayRaw=mid;
      grossSeizeTokensRaw=seized;
      low=mid+1n;
    } else {
      high=mid-1n;
    }
  }
  if(low<=high) throw new Error("BNB Core collateral sizing exceeded its iteration bound");

  // Venus Liquidator v10.3+ sends treasury share from the bonus portion only.
  // bonus = seized * (effective incentive - 1e18) / effective incentive.
  const bonusAmountRaw = grossSeizeTokensRaw * (incentive-WAD) / incentive;
  const protocolSeizeTokensRaw = bonusAmountRaw * treasuryPercent / WAD;
  const liquidatorSeizeTokensRaw = grossSeizeTokensRaw - protocolSeizeTokensRaw;
  const collateralLimited = executableRepayRaw < maxRepayRaw;
  return {
    blockTag,
    borrower: borrower.toLowerCase(),
    borrowedMarket: borrowedMarket.toLowerCase(),
    collateralMarket: collateralMarket.toLowerCase(),
    debtRaw: debt.toString(),
    forcedLiquidationEnabled: Boolean(forcedLiquidationEnabled),
    closeFactorMantissa: closeFactor.toString(),
    maxRepayRaw: maxRepayRaw.toString(),
    executableRepayRaw: executableRepayRaw.toString(),
    grossSeizeTokensRaw: grossSeizeTokensRaw.toString(),
    protocolSeizeTokensRaw: protocolSeizeTokensRaw.toString(),
    liquidatorSeizeTokensRaw: liquidatorSeizeTokensRaw.toString(),
    collateralAvailableRaw: collateralBalance.toString(),
    effectiveLiquidationIncentiveMantissa: incentive.toString(),
    treasuryPercentMantissa: treasuryPercent.toString(),
    collateralLimited,
    eligibleForFurtherChecks: executableRepayRaw > 0n
  };
}

export async function readCoreMarketPrices({ rpc, comptroller, markets, blockTag }) {
  if (typeof rpc !== "function" || !/^0x[0-9a-fA-F]{40}$/.test(comptroller || "")) {
    throw new Error("RPC and a valid Core Comptroller address are required");
  }
  if (!/^0x[0-9a-fA-F]+$/.test(blockTag || "")) throw new Error("A fixed blockTag is required");
  if (!Array.isArray(markets) || markets.length === 0) throw new Error("At least one vToken market is required");
  const oracleHex = await ethCall(rpc, comptroller, selector("oracle()"), blockTag);
  const oracle = addressWord(oracleHex, 0).toLowerCase();
  if (oracle === "0x0000000000000000000000000000000000000000") {
    throw new Error("Core Comptroller returned a zero oracle address");
  }
  const unique = [...new Set(markets.map(market => {
    if (!/^0x[0-9a-fA-F]{40}$/.test(market || "")) throw new Error("Invalid vToken market address");
    return market.toLowerCase();
  }))];
  const prices = {};
  for (const market of unique) {
    const data = selector("getUnderlyingPrice(address)") + encodeAddress(market);
    const price = word(await ethCall(rpc, oracle, data, blockTag), 0);
    if (price <= 0n) throw new Error("Oracle returned zero price for " + market);
    prices[market] = price.toString();
  }
  return {
    chainId: 56,
    comptroller: comptroller.toLowerCase(),
    oracle,
    blockTag,
    priceScale: "USD mantissa scaled to 36-underlying-decimal precision",
    prices
  };
}


// Distinguishes event-derived accounts from accounts with actual accrued positions.
export function summarizeAccruedPositions(positions) {
  if (!Array.isArray(positions)) throw new Error("Accrued positions must be an array");
  let debtMarketCount = 0;
  let collateralMarketCount = 0;
  for (const position of positions) {
    let debt, collateral;
    try {
      debt = BigInt(position?.borrowBalanceRaw);
      collateral = BigInt(position?.underlyingBalanceRaw);
    } catch {
      throw new Error("Position contains missing or invalid raw balances");
    }
    if (debt < 0n || collateral < 0n) throw new Error("Position balances cannot be negative");
    if (debt > 0n) debtMarketCount++;
    if (collateral > 0n) collateralMarketCount++;
  }
  return {
    debtMarketCount,
    collateralMarketCount,
    hasDebt: debtMarketCount > 0,
    hasCollateral: collateralMarketCount > 0,
    hasDebtAndCollateral: debtMarketCount > 0 && collateralMarketCount > 0
  };
}

// Converts a same-block, borrower-aware liquidation pair into USD-WAD economics.
// Oracle prices use Venus' 36-underlying-decimal scaling; amountRaw * price / 1e18
// therefore yields USD in 1e18 units. Costs must already be quoted in USD-WAD.
export function calculateOpportunityEconomics({
  blockTag, pairBlockTag, priceBlockTag, exchangeRateBlockTag,
  repayAmountRaw, liquidatorSeizeTokensRaw,
  borrowedPriceMantissa, collateralPriceMantissa,
  collateralExchangeRateMantissa,
  flashFeeUsdWad, gasCostUsdWad, swapFeeUsdWad,
  slippageUsdWad, minimumProfitUsdWad = "0"
}) {
  if (typeof blockTag !== "string" || !/^0x[0-9a-f]+$/i.test(blockTag) ||
      pairBlockTag !== blockTag || priceBlockTag !== blockTag || exchangeRateBlockTag !== blockTag) {
    throw new Error("Liquidation pair, oracle prices and exchange rate must share one pinned block");
  }
  // Never silently treat unknown execution costs as zero: that would create
  // false-positive profitability screens. A measured zero must be passed explicitly.
  const requiredCosts = { flashFeeUsdWad, gasCostUsdWad, swapFeeUsdWad, slippageUsdWad };
  if (Object.values(requiredCosts).some(value =>
      value === undefined || value === null || value === "")) {
    throw new Error("Flash fee, gas, swap fee and slippage estimates must all be supplied explicitly");
  }
  const inputs = {
    repay: BigInt(repayAmountRaw),
    seized: BigInt(liquidatorSeizeTokensRaw),
    borrowedPrice: BigInt(borrowedPriceMantissa),
    collateralPrice: BigInt(collateralPriceMantissa),
    exchangeRate: BigInt(collateralExchangeRateMantissa),
    flashFee: BigInt(flashFeeUsdWad),
    gasCost: BigInt(gasCostUsdWad),
    swapFee: BigInt(swapFeeUsdWad),
    slippage: BigInt(slippageUsdWad),
    minimum: BigInt(minimumProfitUsdWad)
  };
  if (Object.values(inputs).some(value => value < 0n) ||
      inputs.repay === 0n || inputs.borrowedPrice === 0n ||
      inputs.collateralPrice === 0n || inputs.exchangeRate === 0n) {
    throw new Error("Repay, prices and exchange rate must be positive; costs cannot be negative");
  }
  const collateralUnderlyingRaw = inputs.seized * inputs.exchangeRate / WAD;
  const grossRevenueUsdWad = collateralUnderlyingRaw * inputs.collateralPrice / WAD;
  const repayValueUsdWad = inputs.repay * inputs.borrowedPrice / WAD;
  const netProfitUsdWad = grossRevenueUsdWad - repayValueUsdWad -
    inputs.flashFee - inputs.gasCost - inputs.swapFee - inputs.slippage;
  return {
    blockTag,
    collateralUnderlyingRaw: collateralUnderlyingRaw.toString(),
    grossRevenueUsdWad: grossRevenueUsdWad.toString(),
    repayValueUsdWad: repayValueUsdWad.toString(),
    flashFeeUsdWad: inputs.flashFee.toString(),
    gasCostUsdWad: inputs.gasCost.toString(),
    swapFeeUsdWad: inputs.swapFee.toString(),
    slippageUsdWad: inputs.slippage.toString(),
    netProfitUsdWad: netProfitUsdWad.toString(),
    minimumProfitUsdWad: inputs.minimum.toString(),
    eligibleForFurtherChecks: netProfitUsdWad > 0n && netProfitUsdWad >= inputs.minimum,
    limitations: [
      "All market reads and the liquidation pair must be from the same pinned block.",
      "Flash fee, gas, swap fee and slippage are externally supplied USD-WAD estimates; this function does not fetch quotes or execute a transaction.",
      "The result is a screening estimate, not proof of transaction-level profitability or liquidation authorization."
    ]
  };
}


// Reads the live Core oracle address and all requested vToken prices at one block.
// Venus oracle prices are USD mantissas scaled to 36-underlying-decimal precision.

export async function readCoreMarketPrices({ rpc, comptroller, markets, blockTag }) {
  if (typeof rpc !== "function" || !/^0x[0-9a-fA-F]{40}$/.test(comptroller || "")) {
    throw new Error("RPC and a valid Core Comptroller address are required");
  }
  if (!/^0x[0-9a-fA-F]+$/.test(blockTag || "")) throw new Error("A fixed blockTag is required");
  if (!Array.isArray(markets) || markets.length === 0) throw new Error("At least one vToken market is required");
  const oracleHex = await ethCall(rpc, comptroller, selector("oracle()"), blockTag);
  const oracle = addressWord(oracleHex, 0).toLowerCase();
  if (oracle === "0x0000000000000000000000000000000000000000") {
    throw new Error("Core Comptroller returned a zero oracle address");
  }
  const unique = [...new Set(markets.map(market => {
    if (!/^0x[0-9a-fA-F]{40}$/.test(market || "")) throw new Error("Invalid vToken market address");
    return market.toLowerCase();
  }))];
  const prices = {};
  for (const market of unique) {
    const data = selector("getUnderlyingPrice(address)") + encodeAddress(market);
    const price = word(await ethCall(rpc, oracle, data, blockTag), 0);
    if (price <= 0n) throw new Error("Oracle returned zero price for " + market);
    prices[market] = price.toString();
  }
  return {
    chainId: 56,
    comptroller: comptroller.toLowerCase(),
    oracle,
    blockTag,
    priceScale: "USD mantissa scaled to 36-underlying-decimal precision",
    prices
  };
}


// Distinguishes event-derived accounts from accounts with actual accrued positions.
export function summarizeAccruedPositions(positions) {
  if (!Array.isArray(positions)) throw new Error("Accrued positions must be an array");
  let debtMarketCount = 0;
  let collateralMarketCount = 0;
  for (const position of positions) {
    let debt, collateral;
    try {
      debt = BigInt(position?.borrowBalanceRaw);
      collateral = BigInt(position?.underlyingBalanceRaw);
    } catch {
      throw new Error("Position contains missing or invalid raw balances");
    }
    if (debt < 0n || collateral < 0n) throw new Error("Position balances cannot be negative");
    if (debt > 0n) debtMarketCount++;
    if (collateral > 0n) collateralMarketCount++;
  }
  return {
    debtMarketCount,
    collateralMarketCount,
    hasDebt: debtMarketCount > 0,
    hasCollateral: collateralMarketCount > 0,
    hasDebtAndCollateral: debtMarketCount > 0 && collateralMarketCount > 0
  };
}
