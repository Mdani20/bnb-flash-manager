# 2026-12-25 BNB eight-candidate refresh — economic gate

## Scope and provenance

- Workflow run: [51762487364](https://github.com/Mdani20/bnb-flash-manager/actions/runs/51762487364)
- Artifact: `venus-readonly-candidate-refresh` (ID `17839663339`)
- Branch/PR: `feat/guarded-venus-executor-deploy-script`, PR #181 (Draft)
- Head commit: `e62ed0b59b98871cba2b95626b62cd8cbf73b4f0`
- Chain ID: 56 (BNB Chain)
- Confirmed evaluation block: `141384955`; latest observed block: `141384970`
- Input/unique/scanned accounts: 23 / 23 / 23
- Scan errors: 0
- Shortfall accounts: 23
- Oracle-reconciled shortfalls: 19; 4 were not reconciled
- Deep candidate screens: 8
- RPC fallback events: 3,875

This was a read-only scan. It did not deploy contracts, alter Venus authorization, sign or broadcast transactions, or write to Production/D1.

## Best screened pairs

The values below are the evaluator's preliminary USD margin after its intrinsic-gas floor, not a measured transaction profit. The "maximum affordable gas" is derived from that preliminary margin and is not an Executor gas estimate.

| Borrower | Debt market | Collateral market | Preliminary margin after intrinsic-gas floor | Maximum affordable gas |
|---|---|---|---:|---:|
| `0xf37a8fad82771ee2c27b698163646cb99e228ca9` | vUSDT `0xfd5840cd36d94d7229439859c0112a4185bc0255` | vBUSD `0x95c78222b3d6e262426483d42cfa53685a67ab9d` | $0.0039191401 | 187,893 |
| same | vUSDT | vBTCB `0x151b1e2635a717bcdc836ecd6fbb62b674fe3e1d` | $0.0023976555 | 123,102 |
| `0x5d1124fb77c539ec92e3ef853053bbce1e98271b` | `0x9a0af7fdb2065ce470d72664de73cae409da28ec` | `0x86ac3974e2bd0d60825230fa6f355ff11409df5c` | $0.0014649356 | 83,383 |
| same | same | vUSDT `0xfd5840cd36d94d7229439859c0112a4185bc0255` | $0.0013856615 | 80,007 |
| same | same | `0x151b1e2635a717bcdc836ecd6fbb62b674fe3e1d` | $0.0013834098 | 79,911 |

For the first vUSDT/vBUSD pair, the scan's capped repay was 0.114884628537418314 USDT. It quoted 0.120504709192072915 USDT output for the estimated seized collateral after the configured 1% slippage bound. This remains a router quote at a fixed block, not a successful liquidation transaction.

## Decision

**NO-GO — do not promote either account to an actionable opportunity.**

Reasons:

1. No project Executor address is deployed/configured, so its live Venus flash-loan authorization and exact transaction gas are unavailable.
2. The closest completed full fork simulation for the same borrower and vUSDT/vBUSD route, at block `141376345`, measured a gas upper bound of 2,339,420 units. The new scan's maximum affordable gas is only 187,893 units for that pair. The prior measured gas is over 12 times the current screen budget.
3. The second account's best screen allows only 83,383 gas units; this is also far below the prior full Executor transaction's measured gas upper bound.
4. 3,875 RPC fallback events warrant caution even though the scan completed with zero account-scan errors.
5. The full same-block fork simulation, exact Executor authorization, and positive net profit after all costs have not been established for this refreshed block.

## Next technical gate

If further work is justified, first reduce Executor transaction gas materially and improve RPC stability. Then rerun the exact transaction simulation at a newly confirmed block, including Venus policy, close factor, actual collateral redemption, router execution, repayment, calldata intrinsic gas, gas cost, and a reserve. Keep the evaluator fail-closed; do not infer profitability from the scan margin.

PR #181 remains Draft and unmerged. No contract deployment, Venus authorization/configuration, Production Worker change, or Production/Preview D1 write is authorized by this report.
