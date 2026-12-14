const MAX_MARKET_DISPLAY_AMOUNT = 1e15;
const MARKET_ADDRESS = /^0x[a-f0-9]{40}$/i;

export function classifyMarketRow(row) {
  const address = String(row?.address || row?.market_address || "");
  if (!MARKET_ADDRESS.test(address)) {
    return { status: "invalid", reason: "invalid market address" };
  }

  const metrics = {
    totalBorrows: Number(row?.totalBorrows ?? row?.total_borrows),
    totalSupplyUnderlying: Number(row?.totalSupplyUnderlying ?? row?.total_supply),
    liquidity: Number(row?.liquidity)
  };
  const invalid = Object.entries(metrics).filter(([, value]) =>
    !Number.isFinite(value) || value < 0 || value > MAX_MARKET_DISPLAY_AMOUNT
  );
  if (invalid.length) {
    return {
      status: "invalid",
      reason: "out-of-range market metrics: " + invalid.map(([name]) => name).join(", ")
    };
  }

  const borrowerCount = Number(row?.borrowerCount ?? row?.borrower_count);
  if (!Number.isSafeInteger(borrowerCount) || borrowerCount < 0) {
    return { status: "invalid", reason: "invalid borrower count" };
  }

  const symbol = String(row?.symbol || "").trim().toUpperCase();
  const allZero = Object.values(metrics).every(value => value === 0);
  if (symbol === "" || symbol === "UNKNOWN" || allZero) {
    return {
      status: "unverified",
      reason: symbol === "UNKNOWN" || symbol === ""
        ? "market symbol has not been resolved"
        : "market metrics are all zero and have not been verified"
    };
  }

  return {
    status: "legacy_unverified",
    reason: "plausible legacy snapshot; not yet reconciled at a pinned block"
  };
}

export function sanitizeMarketRow(row) {
  const quality = classifyMarketRow(row);
  const hideMetrics = quality.status === "invalid" || quality.status === "unverified";
  return {
    ...row,
    totalBorrows: hideMetrics ? null : Number(row.totalBorrows),
    totalSupplyUnderlying: hideMetrics ? null : Number(row.totalSupplyUnderlying),
    liquidity: hideMetrics ? null : Number(row.liquidity),
    dataQuality: quality.status,
    dataQualityReason: quality.reason
  };
}
