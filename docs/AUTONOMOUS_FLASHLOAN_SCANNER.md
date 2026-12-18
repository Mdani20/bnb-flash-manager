# Autonomous Venus flash-loan opportunity scanner

## Objective and scope

This implementation targets **Venus BNB Core liquidation opportunities funded by Venus Core flash loans**. It is not a general-purpose cross-DEX triangular-arbitrage bot. The scanner searches event-derived Venus accounts, checks live account state, enumerates debt/collateral market pairs, tests approved V2 swap routes, and ranks candidates by a conservative same-block net-profit estimate.

## Integrated pipeline

1. **Market universe:** discover BNB Core markets directly from the Comptroller `getAllMarkets()` call at a pinned finalized block; read/cache VToken symbols at that same block. The Worker and historical deployment-boundary workflow no longer depend on the Venus HTTP markets API.
2. **Account discovery:** index finalized VToken Borrow, RepayBorrow, Mint, Redeem and Transfer events. Both Transfer participants are tracked. Event participation is only a candidate source, never proof of debt.
3. **Account refresh:** rotate through candidate addresses and read Comptroller shortfall plus accrued entered-market positions at one pinned safe block.
4. **Pair enumeration:** for each account, build all distinct positive-debt / positive-collateral ERC-20 market pairs. Native BNB collateral/debt and VAI are excluded from this first execution path.
5. **Route enumeration:** try the direct collateral-to-debt path and one-hop paths through configured bridge tokens on each explicitly allowlisted Uniswap-V2-compatible router. The search is bounded by `MAX_OPPORTUNITY_CHECKS`.
6. **Protocol checks:** read current BNB Core market listing, pause and forced-liquidation flags, borrower-specific liquidation restrictions, VAI debt, close factor, effective liquidation incentive, treasury share, flash-loan enablement/cash and the custom executor's live authorization at the same block.
7. **Sizing and quote:** use Venus' borrower-aware seize calculator, cap seizure by actual borrower collateral, subtract the protocol treasury share, quote the exact redeemable collateral amount through the configured router, and apply the configured slippage haircut.
8. **Gas and economics:** build the exact `flashLiquidate(LiquidationParams)` calldata, estimate gas for the configured operator and executor at the pinned block, and calculate net USD-WAD using the Venus oracle prices, flash-loan premium, max gas fee and configured positive minimum-profit threshold.
9. **Persistence:** store every evaluated route in the additive `indexed_opportunity_checks` table. `GET /opportunities` exposes recent results. The scheduled cycle uses a D1 lease to avoid overlapping runs.

## Result semantics

- `screened_profitable`: conservative fixed-block screen is positive after the supplied gas cap and DEX minimum-output haircut. It is **not** transaction-verified or permission to trade.
- `screened_not_profitable`: the candidate does not pass the configured minimum net-profit threshold.
- `rejected`: required protocol, authorization, route, quote, gas or identity evidence is missing or failed.
- `not_configured`: required executor, caller, router, fee-cap or minimum-profit settings are absent/invalid.

Every result remains `verified: false` and `alertEligible: false`. Execution is hard-disabled in the Worker: no wallet signing, approval, transaction submission, or automatic trade occurs.

## Required configuration before enabling the schedule

- Bind the **existing** D1 database `bnb-venus-index`; do not create a replacement.
- Apply the additive `indexer/schema.sql` to that database only after inspecting existing `indexer_*` table definitions. This adds `indexed_opportunity_checks`; it does not delete or rebuild history.
- Configure `BSC_RPC_URL` or `BSC_RPC_URLS` as Worker secrets. Use an archive-capable endpoint for historical `eth_getLogs`; multiple endpoints enable bounded failover. URLs and credentials must never be logged.
- Set a verified historical `START_BLOCK`, the RPC chain must report 56, and the first small chunk must be inspected before scheduling.
- Deploy the reviewed executor separately and configure its exact address in `EXECUTOR_ADDRESS`. The executor must be authorized by Venus Core for `executeFlashLoan`; a local fork storage override is not mainnet authorization.
- Set `EXECUTOR_CALLER_ADDRESS` to an actual owner/operator of that deployed executor.
- Populate `DEX_ROUTER_ALLOWLIST_JSON` only with independently reviewed V2-compatible router addresses. Router code presence alone is not source verification.
- Configure bridge tokens, a positive `MINIMUM_PROFIT_USD_WAD`, `MAX_FEE_PER_GAS_WEI`, `MAX_GAS_LIMIT`, `MAX_REPAY_USD_WAD`, slippage and batch limits. The scanner rejects a route whose estimated gas or repay notional exceeds these caps. Do not use a zero profit threshold or an unbounded gas/notional cap.
- Confirm the deployed executor ABI matches the encoder in `autonomous-opportunity-scan.js`.

The example Cron trigger is not approval to deploy or activate the Worker. Keep the production Worker and D1 unchanged until the schema, RPC, start block, executor, authorization, router allowlist and first-run output are independently verified.


## Flash-liquidity provider blocker

The current executor path uses Venus Core `executeFlashLoan`. Venus checks the `authorizedFlashLoan` mapping for the **custom executor contract itself**; authorization of the official Liquidator proxy is not sufficient. The historic fork test sets that mapping with a local `vm.store` override, so it does not prove mainnet authorization.

The deployed BNB BStockLiquidator is not a general-purpose substitute: its documented access model is owner/allowlisted-operator gated and its collateral scope is bStock-specific. A successful read-only inspection does not grant this project operator access.

Therefore, no production flash-liquidity source is currently proven usable by this project. Before live execution, either obtain and verify Venus Core authorization for the deployed executor, or implement and fork-test a separate permissionless DEX flash-swap provider (for example, a verified Pancake V2 pair callback) with its own fee/invariant and callback-authentication checks. The scanner must keep returning non-executable results until one provider passes live-block verification.

## Known boundaries

- Only standard ERC-20 Venus Core markets and V2-compatible routers are supported. vBNB/native-asset liquidation, VAI liquidation, RFQ assets and V3-specific routers are not modeled.
- Route search is direct or one bridge hop; it is not an exhaustive graph search across every BNB DEX pool.
- The scanner uses the debt market as its flash-loan source. It does not yet search alternate same-underlying flash-loan sources.
- Event-derived account coverage is bounded by the configured historical start block. Accounts with no indexed event in that range may be undiscovered.
- `eth_estimateGas` is pinned and transaction-specific, but a separate fork simulation of the exact current transaction, state revalidation immediately before submission, and independent contract security review remain required.
- The historic CAKE/USDC fork test demonstrated that the atomic route can execute locally but returned zero net profit after gas. That test explicitly used a local `vm.store` override to simulate Venus flash-loan authorization and set `amountOutMin=1` / `minProfit=1` only to measure gross proceeds. It therefore proves neither live governance authorization nor safe live slippage/profit bounds. It is a negative profitability control, not a live opportunity.
- Telegram delivery and live execution are deliberately disconnected from this scanner.

## Manual endpoints

- `GET /opportunities?limit=25`: recent persisted route evaluations.
- `POST /run-cycle`: run one complete read-only cycle; requires the existing admin bearer token.
- `POST /run-once`: index one bounded finalized event chunk.
- `POST /scan-health`: manually refresh a bounded candidate batch.

No production deployment, migration application, contract deployment or transaction broadcast is included in this branch.
