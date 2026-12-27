# Venus Liquidation Bot Architecture — Evidence-Based Design

This document records reusable architecture patterns from Venus documentation and public liquidation-bot implementations. It is a design reference, not evidence that any third-party bot is audited, profitable, or safe to deploy.

## 1. Borrower discovery: event-sourced index, not API polling

Venus recommends maintaining an off-chain account/position index from vToken events, including `Mint`, `Redeem`, `Borrow`, and `RepayBorrow`. It also notes that the Venus API does not expose account positions and that the subgraphs are deprecated. Candidate discovery should therefore be based on a persistent event-derived borrower set, with checkpointed incremental updates.

For current balances and prices, use VenusLens/PoolLens batch methods such as `vTokenBalancesAll` and `vTokenUnderlyingPriceAll`, then reconcile those results against the aggregate Comptroller health signal at one pinned block.

Reference: https://docs-v4.venus.io/guides/liquidation

## 2. Stratified monitoring: hot, warm, and cold sweeps

Aave liquidation-bot implementations describe a useful operational pattern:
- **Hot tier:** a small set of recently risky or recently changed accounts, checked at high frequency.
- **Warm tier:** a broader watchlist and near-threshold positions, refreshed periodically.
- **Cold tier:** a bounded full sweep of the persisted borrower index, run less frequently and used to rebuild/repair the index.

This avoids rescanning every borrower at the most expensive frequency. Batch reads should be bounded and streamed; one slow account or provider error must not block unrelated accounts. Keep per-chain workers isolated so a slow historical sweep cannot stall live monitoring.

Reference implementation (architecture description): https://github.com/cobibean/aave-liquidator-bot

## 3. Separate screening from execution eligibility

A shortfall or health-factor result is only a screening signal. For every candidate, the system must separately establish:
1. Same-block borrower debt and collateral balances.
2. The correct pool liquidation entrypoint.
3. Liquidator-specific borrower restrictions/allowlisting.
4. Exact liquidation policy acceptance for the chosen repay amount.
5. Close-factor or forced-liquidation semantics for the exact market and block.
6. Collateral seizure and protocol-share deductions.
7. Flash-loan enablement, fee, pause state, and available cash.
8. A quote for the exact seized amount, route, router, and block.

For Venus Core, use the official Liquidator interface rather than calling a vToken liquidation method directly. Venus also documents the special VAI-first sequence and the different Core/Isolated liquidation entrypoints; unsupported pool types must fail closed.

References:
- https://docs-v4.venus.io/guides/liquidation
- https://docs-v4.venus.io/technical-reference/reference-core-pool/liquidator

## 4. Simulation and gas-aware profitability

Public Aave liquidation implementations use off-chain filtering and a static-call/simulation precheck before spending gas. The more mature examples also combine route selection, flash-loan funding, and an on-chain minimum-profit invariant.

Adapt those patterns with stricter BNB/Venus requirements:
- Build the exact Executor calldata from a block-pinned manifest.
- Fork the exact evaluated block and re-run all Venus policy and balance checks.
- Run `eth_estimateGas` for the exact `from`, `to`, `data`, and value.
- Execute only on disposable local Anvil for receipt-based validation.
- Convert gas into the debt asset using same-block prices/routes and use a conservative gas-price percentile plus an explicit reserve.
- Deduct flash premium, DEX fees, slippage, protocol share, gas, and all other costs.
- Require strictly positive conservative net profit. The Executor's on-chain `minProfit` is denominated in the debt token and does not itself subtract network gas.

A quote, gross margin, intrinsic-gas floor, or historical fork success is not a net-profit proof.

Reference implementation (design/features): https://github.com/cobibean/aave-liquidator-bot

## 5. Atomic contract invariants

A public Venus BNB implementation demonstrates useful callback-hardening patterns: derive the expected pool from the factory rather than trusting caller-supplied pool addresses, and verify callback callers. The current project Executor should retain its own stricter model:
- Only the configured Comptroller may invoke the flash-loan callback.
- Verify initiator, on-behalf address, exact borrowed market/amount, and a hash of the active parameters.
- Verify the liquidator/router/token allowlists and exact swap path endpoints.
- Measure newly seized collateral by balance delta; never redeem pre-existing inventory.
- Verify the flash-loan debt and borrower debt are fully settled.
- Transfer only incremental profit, preserving pre-existing balances.
- Enforce reentrancy protection, deadlines, minimum output, and a nonzero profit floor.

Reference implementation (unreviewed public example; patterns only): https://github.com/pplmaverick/venus-bsc-bot

## 6. What not to copy blindly

- Third-party README profit figures are not independently verified evidence.
- Aave health-factor and liquidation rules are not Venus rules.
- A Venus-owned BStockLiquidator is a specialized, operator-gated contract; its authorization does not authorize this project's Executor.
- A working local fork with impersonation does not establish mainnet authorization.
- Private relays, mempool strategies, or automatic transaction submission must not be enabled until exact transaction safety, signer controls, risk limits, and kill-switch behavior have passed independent review.

## 7. Project implementation order

1. Preserve and finish event-derived historical coverage with resumable checkpoints.
2. Run independent hot/warm/cold live sweeps against the persisted borrower set.
3. Reconcile balances and liquidation permission at a single confirmed block.
4. Generate a bounded, block-pinned candidate manifest.
5. Simulate only candidates supported by the exact harness; broaden support only with dynamic inputs and matching tests.
6. Measure exact transaction gas and conservative net profit.
7. Send alerts only for fully verified candidates; keep execution disabled until the separate deployment/authorization gates are approved.

All research and code changes remain on the existing Draft PR branch. No merge, deployment, authorization, signing, or broadcast is implied by this document.
