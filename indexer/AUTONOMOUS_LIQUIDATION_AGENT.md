# Autonomous Venus liquidation agent — staged design

## Objective
Continuously discover BNB Chain Venus Core Pool accounts, evaluate their current liquidation eligibility, rank executable opportunities by conservative net profit, and only then hand a fully verified candidate to an execution adapter.

## Current implementation in this branch
- Scheduled indexer cycle: index one bounded finalized block chunk, then health-check a rotating batch of event-derived accounts.
- Candidate addresses are sourced from actual VToken event participants; they are not assumed to be borrowers.
- Every health check pins Comptroller liquidity and accrued debt/collateral reads to one safe block.
- Health scan progress is stored separately in `indexer_state.health_scan_offset`; historical event and position records are retained.
- Execution is explicitly disabled. This stage performs read-only RPC calls and D1 snapshot writes only.

## Full autonomous pipeline
1. **Discovery:** subscribe/index VToken Borrow, RepayBorrow, Mint, Redeem, Transfer and liquidation-related events across every verified BNB Core market. Keep idempotent event keys and explicit historical coverage boundaries.
2. **State refresh:** rotate through discovered accounts; read `getAccountLiquidity`, `getAssetsIn`, accrued borrow balances and collateral balances at one finalized block. Recheck likely candidates at latest state immediately before simulation.
3. **Eligibility:** use current Core Pool liquidation threshold and per-market effective liquidation incentive, including E-Mode overrides. Reject protocol errors, zero debt/collateral, stale snapshots, paused/unlisted markets, restricted borrowers, force-VAI routing conflicts, and unsupported native-asset cases.
4. **Sizing:** compute repay cap from the live close factor and borrower debt; compute seized collateral using current protocol math and treasury split. Never infer from spot prices or stored approximate market totals.
5. **Execution quotes:** obtain exact-input/output quotes and route data from approved DEX routers at the same evaluation block. Account for pool fee, price impact, slippage, gas, flash-loan fee, redemption behavior, treasury share and repayment asset conversion.
6. **Simulation:** build the exact transaction calldata, run `eth_call`/transaction simulation and gas estimation against a fresh state. Require a configurable minimum net-profit buffer and bounded max gas, slippage and notional.
7. **Execution adapter:** a separately audited on-chain executor/flash-liquidity adapter must enforce allowlisted routers, tokens, pools, callback sender authentication, reentrancy protection, deadline, min-profit, max-loss and atomic repayment. Re-read live Venus Liquidator restrictions/config at execution block.
8. **Operations:** nonce manager, duplicate-opportunity lock, replacement policy, receipt/event verification, PnL ledger, circuit breaker, RPC failover and alerting. Never retry a reverted transaction blindly.

## Activation policy
- Default mode: `observe` (no signing, approvals or transaction submission).
- Next: `paper` (record simulated calldata, expected PnL and post-simulation state).
- Only after fork tests, testnet validation, independent contract review and explicit operator approval: `live`.
- Live mode must be impossible to activate by changing a public variable alone; require a private signer/relayer configuration, chain-id and contract-code verification, allowlisted assets/routers, per-trade and daily loss caps, and a kill switch.
- Never place private keys in GitHub files, source code, chat, or D1.

## Venus-specific correctness
Venus BNB Core now has E-Mode-aware liquidation thresholds and per-market liquidation incentives. A global liquidation incentive or collateral factor is not sufficient. Core Pool liquidations use the verified official Liquidator entry point; its proxy implementation, configuration, borrower restrictions and VAI rules must be read live. The BStockLiquidator/flash-loan path is a distinct integration and must not be assumed authorized or compatible without on-chain verification.

## Non-goals
Indicative Binance/CoinGecko/DefiLlama spot prices are not liquidation oracle prices or executable DEX quotes. Existing market rows with UNKNOWN symbols or implausible magnitudes are excluded from eligibility and PnL calculations.
