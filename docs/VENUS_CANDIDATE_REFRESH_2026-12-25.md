# Venus read-only candidate refresh — 2026-12-25

## Result

- Workflow: [run 51755122721](https://github.com/Mdani20/bnb-flash-manager/actions/runs/51755122721)
- Artifact: [venus-readonly-candidate-refresh](https://github.com/Mdani20/bnb-flash-manager/actions/runs/51755122721/artifacts/17836507358)
- Chain: BNB Chain (56)
- Latest block observed: 141376360
- Evaluation block: **141376345** (15-block confirmation offset)
- Input / unique candidates: 23 / 23
- Scanned: 23; scan errors: 0
- Reported shortfalls: 23
- Oracle/position reconciled: **19**
- Rejected as unreconciled: **4**
- RPC fallback events: 2,603 (Binance public RPC with PublicNode fallback)
- Deep screens: 3 borrowers

All reads were pinned to the evaluation block. No D1 writes, deployment, authorization, signing, transaction broadcast, or state-changing mainnet call occurred.

## Deep-screen results

| Borrower | Pair checks | DEX quote verified | Positive pre-gas / flash-fee margin | Interpretation |
|---|---:|---:|---:|---|
| 0x5d1124fb77c539ec92e3ef853053bbce1e98271b | 36 | 34 | 14 | Not actionable: the leading debt market reports `forcedLiquidationEnabled=false`. |
| 0xf37a8fad82771ee2c27b698163646cb99e228ca9 | 6 | 5 | 3 | Best follow-up candidate, but not execution-ready. |
| 0xb3fc535f715a163bfeb71f40082f5fc1c60e1667 | 1 | 1 | 0 | No positive pre-gas margin. |

### Candidate requiring further simulation: 0xf37a8fad82771ee2c27b698163646cb99e228ca9

At block 141376345, the leading USDT-debt / BUSD-collateral pair reported:

- Venus pair preflight: `eligibleForFurtherChecks=true`; `forcedLiquidationEnabled=true`.
- Close factor: 50%; reported executable repay: 0.229768078221989513 USDT.
- Liquidator incentive: 10%; treasury share: 50%.
- Flash-loan market enabled; reported flash-loan cash sufficient; flash-loan fee mantissa: 0.
- PancakeSwap-compatible router quote verified at the same block, BUSD → USDT; 1% slippage allowance included.
- Preliminary margin after flash fee: **0.008831932357167709 USD**.
- After an intrinsic-gas-floor-only deduction: **0.008339718061167709 USD**.
- Assumed gas price: 50,000,000 wei; maximum affordable gas ceiling: 376,808 units.

These are screening calculations, not a transaction simulation or a net-profit result. The report explicitly has no exact project Executor gas estimate. It also records `executorAddressConfigured=false` and `executorAuthorization=not_verified_without_project_executor_address`. The intrinsic-gas-floor deduction is not a substitute for the full execution gas cost.

### Why the other positive screen is rejected

For borrower `0x5d1124fb77c539ec92e3ef853053bbce1e98271b`, positive pre-gas pair margins do not override the protocol flag `forcedLiquidationEnabled=false` on the leading debt market. Treat it as blocked unless a fresh same-block check proves the applicable liquidation route is permitted.

## Decision

**NO-GO for execution.** The 0xf37 candidate is the only one of the three worth carrying into a stricter, disposable-fork simulation, and even it is not an executable opportunity yet. Before any deployment decision, the project needs an actual Executor address, verified Venus authorization for that exact address and caller path, a full pinned-block transaction simulation, exact gas, and strictly positive net profit after all gas, premium, swap, slippage, and safety-reserve costs.

This refresh does not change the existing deployment gate. PR remains Draft and unmerged. Do not deploy, authorize, configure, sign, broadcast, or modify Production Worker/D1 as part of this work.
