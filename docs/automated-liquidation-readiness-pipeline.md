# Automated Venus liquidation readiness pipeline

## Objective
Continuously discover candidates, validate protocol permissions, calculate conservative executable economics, and run exact-transaction fork simulations. The pipeline may promote a candidate to `READY_FOR_REVIEW`; it must never submit a mainnet transaction.

## State machine
`DISCOVERED -> SHORTFALL_CONFIRMED -> PROTOCOL_ALLOWED -> ROUTE_QUOTED -> ECONOMICS_POSITIVE -> FORK_SIMULATED -> READY_FOR_REVIEW`

Any failed, stale, incomplete, or unavailable check transitions to `BLOCKED` with a machine-readable reason. A new block hash invalidates block-pinned evidence and requires revalidation.

## Gate 1 — live candidate and position
- Read watcher candidate list and pin all Venus reads to one safe BNB block.
- Recheck account liquidity/shortfall, accrued debt, market listing/pause state, close factor, repay cap, seize amount, and nonzero collateral.
- Reject stale candidates and partial RPC results. Do not treat missing data as healthy.
- Candidate discovery remains bounded and D1-free; use the isolated Preview watcher/KV.

## Gate 2 — protocol and executor authorization
- Verify chain ID, Comptroller/Liquidator addresses and runtime bytecode.
- Verify liquidation policy for the exact borrower/debt/collateral pair.
- Verify Core flash-loan authorization for the exact executor.
- Verify executor caller/owner/operator access and router allowlist/spender bytecode where applicable.
- Missing executor address, router, allowlist result, or bytecode is a hard block. Never infer permission or grant it automatically.

## Gate 3 — conservative net-profit calculation
At the same pinned block, obtain executable DEX quotes for the exact repay/seize path and include:
- actual repay cap and seized collateral;
- flash-loan fee and available liquidity;
- DEX fees, slippage haircut and price impact;
- gas estimate for the exact call path, plus configurable gas reserve;
- any protocol-specific costs.
Compute `netProfit = realizedOutput - repay - flashLoanFee - dexFees - gasCost - safetyReserve`.
Require net profit above a configurable minimum in the chosen settlement asset. Missing quote, gas estimate, fee, or price is a hard block. Gross profit is never sufficient.

## Gate 4 — exact fork simulation
- Fork BNB at the same pinned block.
- Execute the exact encoded transaction against the configured executor, Liquidator, flash-loan callback and DEX route.
- Do not use storage overrides to claim mainnet authorization. Any local override must be separately labeled and cannot satisfy the authorization gate.
- Require successful receipt, expected debt reduction/collateral seizure, realized output, measured gas and positive net profit after reserve.
- Record transaction calldata hash, block hash, code hashes, route, amounts and simulation result. Expire evidence when the block/quote/config changes.

## Automation and controls
- Run discovery on the existing watcher cadence; only invoke expensive route/fork checks when a fresh candidate passes earlier gates.
- Deduplicate by chain, borrower, debt market, collateral market and block hash.
- Apply bounded concurrency, RPC retry/failover and a daily simulation budget.
- Keep telemetry in Preview/KV or workflow artifacts; do not poll or write Cloudflare D1.
- Expose states and block reasons to the mobile/tablet/desktop dashboard.
- Add a hard kill switch. Default state is `execution=disabled`.

## Safety boundary
This pipeline is automated validation and simulation only. It must not hold a private key, request wallet signatures, approve spenders, broadcast transactions, deploy contracts, or change Production resources. `READY_FOR_REVIEW` is not authorization to trade. Mainnet execution requires a separately reviewed executor, explicit user-controlled signing and a separately authorized deployment/activation step.

## Acceptance criteria
1. Every gate has positive, negative, stale-evidence and missing-configuration tests.
2. A candidate cannot skip a gate or reuse evidence from another block.
3. Any upstream error fails closed and records a reason.
4. Fork success is required before `READY_FOR_REVIEW`.
5. No workflow path can call a transaction-broadcast method.
6. CI verifies the safety invariants and produces a machine-readable gate report.
