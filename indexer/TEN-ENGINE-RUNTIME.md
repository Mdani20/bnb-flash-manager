# Ten-engine runtime integration

The authenticated `POST /ten-engine-preview?limit=25` endpoint runs the coordinator against the Preview Worker environment only when invoked there. It requires the existing `ADMIN_TOKEN` authorization header.

## Wired read-only stages

1. Historical discovery reads the existing D1 cursor, start block, account count and market count.
2. Multi-source RPC monitor verifies chain ID 56 and pins one finalized (or bounded-confirmation) block.
3. Account health rechecks a bounded set of event-derived accounts with `getAccountLiquidity` and accrued debt/collateral reads at that same block.
4. Liquidation policy invokes the existing autonomous candidate scanner only when its required executor, router, fee and economic configuration is present.
5. Oracle/DEX pricing and 6. DEX routing summarize only candidate evaluations that returned pinned-block pricing, gas and route evidence.

The runtime adapter performs no D1 writes. It does not call `runScheduledScanCycle`, advance the historical cursor, send alerts, sign, or submit transactions.

## Deliberately blocked stages

The scanner's positive result is a screening estimate, not fork proof. Therefore the net-profit gate is always returned as `verified: false`, even when the estimate is positive. Exact fork simulation, `fork_positive` ranking and deduplicated alert delivery remain unconfigured and cannot run from this endpoint. A full pipeline result is expected to remain `incomplete` until a separately reviewed fork adapter and alert adapter are implemented.

## Safety

- Use this endpoint on the Preview Worker only.
- It is authenticated and read-only with respect to D1.
- Missing RPC/configuration is reported as `not_configured`; errors do not become healthy or profitable results.
- Execution is always disabled and `transactionSubmitted` remains false.
