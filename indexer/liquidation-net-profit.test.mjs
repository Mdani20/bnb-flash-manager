import test from "node:test";
import assert from "node:assert/strict";
import {
  calculateGasCostInDebtTokenRaw,
  evaluateLiquidationNetProfit,
} from "./liquidation-net-profit.mjs";

const USDT = 10n ** 18n;
const BNB_PRICE_USDT_RAW = 600n * USDT;

function candidate(overrides = {}) {
  return {
    chainId: 56,
    simulationSuccess: true,
    simulationBlock: 139717023,
    priceBlock: 139717023,
    grossProfitRaw: 44_273_220_597_604_290n,
    gasUsed: 300_000n,
    effectiveGasPriceWei: 100_000_000n,
    debtTokenRawPerBnb: BNB_PRICE_USDT_RAW,
    safetyBufferBps: 2_000,
    minNetProfitRaw: 1_000_000_000_000_000n,
    ...overrides,
  };
}

test("converts gas into debt-token raw units with upward rounding", () => {
  assert.equal(
    calculateGasCostInDebtTokenRaw({
      gasUsed: 300_000n,
      effectiveGasPriceWei: 100_000_000n,
      debtTokenRawPerBnb: BNB_PRICE_USDT_RAW,
    }),
    18_000_000_000_000_000n,
  );
});

test("marks a candidate net-profitable only after gas reserve", () => {
  const result = evaluateLiquidationNetProfit(candidate());
  assert.equal(result.status, "net_profitable");
  assert.equal(result.gasCostRaw, "18000000000000000");
  assert.equal(result.gasReserveRaw, "21600000000000000");
  assert.equal(result.netProfitRaw, "22673220597604290");
});

test("rejects a candidate whose gas consumes the gross edge", () => {
  const result = evaluateLiquidationNetProfit(candidate({
    gasUsed: 800_000n,
    effectiveGasPriceWei: 200_000_000n,
  }));
  assert.equal(result.status, "not_net_profitable");
  assert.equal(result.netProfitRaw, "0");
});

test("fails closed when simulation did not succeed", () => {
  assert.throws(
    () => evaluateLiquidationNetProfit(candidate({ simulationSuccess: false })),
    /simulation_not_successful/,
  );
});

test("fails closed when gas quote and simulation use different blocks", () => {
  assert.throws(
    () => evaluateLiquidationNetProfit(candidate({ priceBlock: 139717024 })),
    /block_mismatch/,
  );
});

test("fails closed on a non-BNB chain", () => {
  assert.throws(
    () => evaluateLiquidationNetProfit(candidate({ chainId: 1 })),
    /wrong_chain/,
  );
});

test("uses integer arithmetic and rejects missing or invalid gas quotes", () => {
  assert.throws(
    () => evaluateLiquidationNetProfit(candidate({ debtTokenRawPerBnb: 0n })),
    /greater than zero/,
  );
  assert.throws(
    () => evaluateLiquidationNetProfit(candidate({ gasUsed: -1n })),
    /gasUsed/,
  );
});

test("includes extra costs and enforces the minimum net-profit threshold", () => {
  const result = evaluateLiquidationNetProfit(candidate({
    extraCostsRaw: 30_000_000_000_000_000n,
    minNetProfitRaw: 20_000_000_000_000_000n,
  }));
  assert.equal(result.status, "not_net_profitable");
  assert.equal(result.netProfitRaw, "0");
});
