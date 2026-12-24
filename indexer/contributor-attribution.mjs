const ADDRESS = /^0x[0-9a-f]{40}$/i;
const DEVICE_ID = /^[a-zA-Z0-9_-]{8,80}$/;
const UINT = /^(0|[1-9][0-9]*)$/;

/**
 * Canonical identity for one liquidation opportunity episode.
 * episodeId must be assigned by the trusted scanner when an account transitions
 * into a new shortfall episode; block height is deliberately not part of identity.
 */
export function buildOpportunityKey({ chainId, borrower, debtMarket, collateralMarket, episodeId }) {
  if (Number(chainId) !== 56) throw new Error("Only BNB Chain 56 opportunities are supported");
  for (const [name, value] of Object.entries({ borrower, debtMarket, collateralMarket })) {
    if (!ADDRESS.test(String(value || ""))) throw new Error(name + " must be a valid EVM address");
  }
  if (!DEVICE_ID.test(String(episodeId || ""))) throw new Error("A trusted liquidation episodeId is required");
  if (debtMarket.toLowerCase() === collateralMarket.toLowerCase()) {
    throw new Error("Debt and collateral markets must be different");
  }
  return ["56", borrower.toLowerCase(), debtMarket.toLowerCase(),
    collateralMarket.toLowerCase(), episodeId].join(":");
}

/**
 * Validate a device-originated discovery record. This does not prove that the
 * device was first in wall-clock time; the coordinator's atomic insert order does.
 */
export function validateDeviceDiscovery(input) {
  if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("Discovery payload is required");
  if (!DEVICE_ID.test(String(input.deviceId || ""))) throw new Error("Invalid deviceId");
  if (!DEVICE_ID.test(String(input.accountId || ""))) throw new Error("Invalid accountId");
  const blockNumber = Number(input.blockNumber);
  if (!Number.isSafeInteger(blockNumber) || blockNumber < 1) throw new Error("A pinned positive blockNumber is required");
  if (input.source !== "device") throw new Error("Only device-originated discoveries can earn contributor attribution");
  const opportunityKey = buildOpportunityKey(input);
  return Object.freeze({
    opportunityKey,
    deviceId: input.deviceId,
    accountId: input.accountId,
    blockNumber,
    blockHash: typeof input.blockHash === "string" && /^0x[0-9a-f]{64}$/i.test(input.blockHash)
      ? input.blockHash.toLowerCase() : null,
    submittedAt: null // Set by the trusted coordinator, never by the client.
  });
}

/**
 * Calculate a provisional contributor ledger entry from realized net profit.
 * Amounts are integer base units of profitToken; all gas, flash fees, DEX fees,
 * slippage and relayer charges must already have been deducted upstream.
 */
export function calculateContributorSettlement({
  tradeId, opportunityKey, deviceId, accountId, profitToken,
  netProfitRaw, contributorShareBps, tradeStatus
}) {
  if (tradeStatus !== "confirmed") throw new Error("Contributor share requires a confirmed completed trade");
  if (!DEVICE_ID.test(String(tradeId || ""))) throw new Error("Invalid tradeId");
  if (typeof opportunityKey !== "string" || opportunityKey.length < 20) throw new Error("Invalid opportunityKey");
  if (!DEVICE_ID.test(String(deviceId || "")) || !DEVICE_ID.test(String(accountId || ""))) {
    throw new Error("Valid device and account attribution are required");
  }
  if (!ADDRESS.test(String(profitToken || ""))) throw new Error("Invalid profitToken");
  if (!UINT.test(String(netProfitRaw || "")) || BigInt(netProfitRaw) <= 0n) {
    throw new Error("Realized net profit must be a positive integer token amount");
  }
  const bps = Number(contributorShareBps);
  if (!Number.isInteger(bps) || bps < 1 || bps > 5000) {
    throw new Error("Contributor share must be between 1 and 5000 basis points");
  }
  const net = BigInt(netProfitRaw);
  const contributorAmount = net * BigInt(bps) / 10000n;
  if (contributorAmount <= 0n) throw new Error("Realized profit is too small to produce a contributor share");
  return Object.freeze({
    tradeId,
    opportunityKey,
    deviceId,
    accountId,
    profitToken: profitToken.toLowerCase(),
    netProfitRaw: net.toString(),
    contributorShareBps: bps,
    contributorAmountRaw: contributorAmount.toString(),
    platformAmountRaw: (net - contributorAmount).toString(),
    status: "payable_ledger_only",
    payoutSubmitted: false
  });
}
