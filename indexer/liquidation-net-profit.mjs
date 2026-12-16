const WEI_PER_BNB = 10n ** 18n;
const BPS = 10_000n;

function asBigInt(value, name) {
  try {
    const parsed = typeof value === "bigint" ? value : BigInt(value);
    if (parsed < 0n) throw new Error("negative");
    return parsed;
  } catch {
    throw new TypeError(`${name} must be a non-negative integer`);
  }
}

function ceilDiv(numerator, denominator) {
  return numerator === 0n ? 0n : (numerator + denominator - 1n) / denominator;
}

/**
 * Converts execution gas into raw debt-token units.
 * debtTokenRawPerBnb is the debt-token raw-unit quote for exactly 1e18 wei of BNB,
 * captured from a trusted on-chain route at priceBlock.
 */
export function calculateGasCostInDebtTokenRaw({
  gasUsed,
  effectiveGasPriceWei,
  debtTokenRawPerBnb,
}) {
  const used = asBigInt(gasUsed, "gasUsed");
  const price = asBigInt(effectiveGasPriceWei, "effectiveGasPriceWei");
  const quote = asBigInt(debtTokenRawPerBnb, "debtTokenRawPerBnb");
  if (quote === 0n) throw new RangeError("debtTokenRawPerBnb must be greater than zero");
  return ceilDiv(used * price * quote, WEI_PER_BNB);
}

/**
 * Fail-closed net-profit gate. This function does not send transactions.
 * All token amounts are raw units; gas and BNB/debt quote must refer to the
 * same BNB Chain block used for the successful transaction simulation.
 */
export function evaluateLiquidationNetProfit(input) {
  if (!input || typeof input !== "object") throw new TypeError("input is required");
  if (input.chainId !== 56 && input.chainId !== "56") {
    throw new Error("wrong_chain");
  }
  if (input.simulationSuccess !== true) throw new Error("simulation_not_successful");
  const simulationBlock = asBigInt(input.simulationBlock, "simulationBlock");
  const priceBlock = asBigInt(input.priceBlock, "priceBlock");
  if (simulationBlock !== priceBlock) throw new Error("block_mismatch");

  const gross = asBigInt(input.grossProfitRaw, "grossProfitRaw");
  const gasCost = calculateGasCostInDebtTokenRaw(input);
  const extraCosts = asBigInt(input.extraCostsRaw ?? 0n, "extraCostsRaw");
  const safetyBufferBps = asBigInt(input.safetyBufferBps ?? 2_000n, "safetyBufferBps");
  const minNetProfit = asBigInt(input.minNetProfitRaw ?? 1n, "minNetProfitRaw");
  if (safetyBufferBps > 10_000n) throw new RangeError("safetyBufferBps cannot exceed 10000");

  const gasReserve = ceilDiv(gasCost * (BPS + safetyBufferBps), BPS);
  const totalCosts = gasReserve + extraCosts;
  const netProfit = gross > totalCosts ? gross - totalCosts : 0n;
  const profitable = netProfit > 0n && netProfit >= minNetProfit;

  return Object.freeze({
    status: profitable ? "net_profitable" : "not_net_profitable",
    chainId: 56,
    simulationBlock: simulationBlock.toString(),
    priceBlock: priceBlock.toString(),
    grossProfitRaw: gross.toString(),
    gasCostRaw: gasCost.toString(),
    gasReserveRaw: gasReserve.toString(),
    extraCostsRaw: extraCosts.toString(),
    netProfitRaw: netProfit.toString(),
    minNetProfitRaw: minNetProfit.toString(),
    safetyBufferBps: safetyBufferBps.toString(),
  });
}
