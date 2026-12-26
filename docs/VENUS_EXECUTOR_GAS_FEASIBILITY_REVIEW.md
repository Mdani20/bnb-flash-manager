# Executor gas feasibility review — 2026-12-25

## Finding

The last full disposable-fork run for borrower `0xf37a8fad82771ee2c27b698163646cb99e228ca9`, vUSDT debt and vBUSD collateral measured a transaction gas upper bound of **2,339,420** at block `141376345`. The current read-only screen for the same pair at block `141384955` allows only **187,893** gas from its preliminary post-intrinsic-floor margin.

That is a gap of more than 12x. The current candidate is not economically viable at the measured execution cost.

## What the Executor transaction must do

The current path performs all of the following in one transaction:

1. Operator/reentrancy and configuration checks.
2. Venus market, token, router, borrower restriction and flash-loan checks.
3. Borrower debt accrual and balance checks.
4. Borrower-aware seizure calculation and collateral-balance preflight.
5. Existing Executor debt checks.
6. Venus flash-loan request and callback authentication.
7. Liquidator allowance, liquidation, allowance reset and post-liquidation debt checks.
8. Seized vToken balance-delta measurement and collateral redemption.
9. Collateral allowance, Pancake V2 swap, allowance reset and proceeds checks.
10. Flash-loan repayment approval and callback settlement.
11. Post-callback debt checks, profit calculation, event emission and profit transfer.

Most of the expensive work is protocol interaction and state-changing execution: Venus liquidation, vToken redemption, Pancake V2 swap, token transfers/allowances, and flash-loan settlement. Removing these operations or their validation would change the safety or correctness model, not constitute a safe gas optimization.

## Optimization decision

Do not remove:
- borrower-aware seizure and collateral-balance validation;
- actual caller/borrower restriction checks;
- flash-loan callback authentication and replay protection;
- liquidation debt-delta validation;
- seized-vToken balance-delta accounting;
- complete flash-loan debt settlement checks;
- final profit and recipient-balance invariants.

Do not infer that Solidity-level micro-optimizations can close a greater-than-12x gas gap. A meaningful reduction would require a separately reviewed architecture or a materially different route/protocol execution path, followed by a fresh exact fork measurement. Any code change must preserve the invariants above and pass the pinned full-fork simulation.

## Next decision gate

The current 23-account universe is a bounded, manually supplied candidate list. The latest run deeply screened only the top eight reconciled accounts ranked by total oracle-valued debt, not by verified net profitability. Increasing the deep-screen count alone may substantially increase RPC load without solving the economics.

Before spending more RPC/fork budget on these same small-margin accounts:
1. Improve candidate discovery beyond the current manually supplied 23-account list using the existing historical event/indexer pipeline.
2. Rank discovered accounts by conservative liquidation value and available collateral, applying the close-factor cap and protocol seizure/treasury math before DEX quotes.
3. Deep-screen only pairs whose preliminary surplus can plausibly cover the measured full Executor gas baseline plus reserve.
4. Require a complete pinned-block fork execution and positive net profit after all costs before any opportunity is called actionable.

This is an engineering analysis only. It makes no contract, authorization, configuration, deployment, transaction, Production Worker, or D1 changes.

## Pinned USDT/BUSD trace profile — block 141401792

The subsequent full fork run for the same borrower and pair completed technically at block **141401792**. The trace reports:

- Executor entrypoint `flashLiquidate`: **2,311,865 gas**.
- Calldata intrinsic allowance added by the test: **27,570 gas**.
- Measured upper bound: **2,339,435 gas**.
- Venus Liquidator `liquidateBorrow`: **1,357,864 gas** (about **58.0%** of the measured upper bound).
- Callback `executeOperation`: **1,698,893 gas inclusive of its nested liquidation, redeem and swap calls**.
- vBUSD `redeem`: **80,321 gas** (about **3.4%**).
- Pancake V2 `swapExactTokensForTokens`: **87,041 gas** (about **3.7%**).

The callback figure is a parent-call total and must not be added to its nested calls. The three stage values above are trace call costs, not independent transaction receipts; nested accounting overlaps. The largest identifiable single stage is the Venus Liquidator path, not the Pancake swap.

Economics at the same pinned block:
- Realized profit before gas: **0.0056285345 USDT**.
- Gas cost at the 0.05 gwei scenario: **0.0549005411 USDT**.
- 20% gas reserve: **0.0658806493 USDT**.
- Net after reserve: **0 USDT** (negative economics, represented as zero by the test's floor).
- Break-even gas price: about **0.005126 gwei**.

## What this profile changes

It narrows the optimization target: first inspect the Venus Liquidator / Comptroller / vToken internal trace for repeated oracle, market and policy work. The redeem and one-hop swap are comparatively small contributors, so replacing Pancake V2 or shaving a few thousand gas from Solidity checks cannot close the current gap.

No optimization is approved yet. Do not remove protocol checks, debt-delta verification, callback protections, collateral accounting, repayment checks or profit-transfer invariants. A candidate optimization must be isolated, compared against this same pinned fork, and rejected unless the full path remains correct and the net-profit gate passes.

This trace is from a disposable local fork. It does not represent a mainnet transaction, live gas receipt, deployed Executor, Venus authorization, or a realized payout.
