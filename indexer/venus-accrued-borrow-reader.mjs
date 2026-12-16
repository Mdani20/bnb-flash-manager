const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const BLOCK_TAG = /^0x[0-9a-fA-F]+$/;

/**
 * Read an interest-accrued Venus VToken borrow balance with eth_call.
 * The contract method is non-view because it checkpoints interest, but eth_call
 * executes that state transition only in the RPC simulation; no chain state is persisted.
 */
export async function readAccruedBorrowBalance({ rpc, market, borrower, blockTag, selector }) {
  if (typeof rpc !== "function" || typeof selector !== "function") throw new Error("RPC and ABI selector are required");
  if (!ADDRESS.test(market || "") || !ADDRESS.test(borrower || "")) throw new Error("Invalid VToken market or borrower address");
  if (!BLOCK_TAG.test(blockTag || "")) throw new Error("A fixed blockTag is required");
  const callData = selector("borrowBalanceCurrent(address)") + borrower.slice(2).toLowerCase().padStart(64, "0");
  const result = await rpc("eth_call", [{ to: market.toLowerCase(), data: callData }, blockTag]);
  if (typeof result !== "string" || !/^0x[0-9a-fA-F]{64}$/.test(result)) {
    throw new Error("Malformed borrowBalanceCurrent ABI response");
  }
  return BigInt(result);
}

const WAD = 10n ** 18n;

/**
 * Use the lower of the stored and eth_call-accrued balances for a conservative
 * close-factor repay. The Comptroller policy hook reads stored debt at its
 * own call boundary; using the accrued value directly can falsely trip
 * TOO_MUCH_REPAY unless market accrual and the hook are simulated atomically.
 */
export function calculateConservativeRepayAmount({ storedBorrowRaw, accruedBorrowRaw, closeFactorMantissa }) {
  let stored, accrued, closeFactor;
  try {
    stored = BigInt(storedBorrowRaw);
    accrued = BigInt(accruedBorrowRaw);
    closeFactor = BigInt(closeFactorMantissa);
  } catch {
    throw new Error("Stored debt, accrued debt and close factor must be integers");
  }
  if (stored < 0n || accrued < 0n || closeFactor < 0n || closeFactor > WAD) {
    throw new Error("Debt values or close factor are outside valid bounds");
  }
  const conservativeDebt = stored < accrued ? stored : accrued;
  return conservativeDebt * closeFactor / WAD;
}
