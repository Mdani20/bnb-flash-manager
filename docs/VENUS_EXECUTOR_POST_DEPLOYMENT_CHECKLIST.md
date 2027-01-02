# Venus Executor post-deployment verification checklist

**Status: BLOCKED — preparation only.** This document defines checks for a future, separately approved deployment. It does not authorize deployment, Venus authorization changes, configuration transactions, or execution.

## Safety boundary

- [ ] PD-00 — Confirm a separate, explicit user approval exists for the exact deployment action. A request to prepare this checklist is not deployment approval.
- [ ] PD-01 — Confirm this checklist is being run against BNB Chain ID 56 and a recorded, immutable deployment transaction receipt.
- [ ] PD-02 — Confirm no Production Worker/D1, secrets, cron, alerting, signer, or live-execution settings were changed as part of verification.
- [ ] PD-03 — Do not call any write method, request a signature, broadcast a transaction, or configure authorization during this verification phase. Use read-only RPC calls and local fork simulation only.

## Deployment identity and bytecode

- [ ] PD-04 — Record deployment transaction hash, block number, block hash, deployer, Executor address, constructor arguments, and receipt status.
- [ ] PD-05 — Verify chain ID, transaction sender, receipt status, contract creation address, and deployed runtime code at the recorded block.
- [ ] PD-06 — Compare runtime bytecode and Keccak-256 against the exact locally built artifact, accounting for compiler version, optimizer, EVM version, metadata, libraries, and immutable references.
- [ ] PD-07 — Verify Executor owner, Unitroller, Liquidator, and all constructor-bound addresses against independently reviewed expected values.
- [ ] PD-08 — Verify the deployed ABI and selectors against the reviewed source revision; reject unknown or unexpected runtime/ABI differences.

## Venus authorization and protocol state

- [ ] PD-09 — At one common pinned BNB block, verify the live Unitroller selector route and FlashLoanFacet runtime/source identity.
- [ ] PD-10 — At that same block, verify global flash-loan pause state and the exact `authorizedFlashLoan[Executor]` value for the deployed Executor address.
- [ ] PD-11 — Verify the actual callback initiator/caller requirements; do not substitute the owner wallet, receiver, Liquidator proxy, or Venus BStockLiquidator address for the Executor.
- [ ] PD-12 — Verify borrower-specific Liquidator restrictions and allowlisting for each candidate borrower, with the Executor as the actual caller.
- [ ] PD-13 — Verify each selected vToken's implementation/runtime, market listing, flash-loan enablement, fee, protocol share, cash, pause state, and supported interface at that same block. Unreadable or unsupported markets remain rejected.
- [ ] PD-14 — Verify liquidation close factor, repay cap, seize calculation, treasury split, rounding, collateral redemption return code, and actual underlying balance received.

## Transaction-level simulation (no broadcast)

- [ ] PD-15 — Build the exact candidate calldata locally and run the exact deployed runtime on a pinned current-block fork; record the fork block and state overrides, if any.
- [ ] PD-16 — Verify callback caller, initiator, onBehalf, asset ordering, amounts, premiums, and returned repayment amounts.
- [ ] PD-17 — Prove full principal-plus-premium repayment for every borrowed asset; explicitly reject partial repayment or conversion of unpaid amounts into borrower debt.
- [ ] PD-18 — Verify router and token allowlists, route endpoints, min-output bounds, slippage, swap fees, and post-swap balances.
- [ ] PD-19 — Estimate gas for the exact transaction on the pinned fork and include gas cost, flash premium, DEX fees, slippage, and safety reserve in the same valuation currency.
- [ ] PD-20 — Require strictly positive net profit above the configured minimum after every cost and reserve. Gross profit or on-chain `minProfit` alone is insufficient because it does not subtract gas.
- [ ] PD-21 — Exercise negative tests: unauthorized Executor, unauthorized initiator, restricted borrower, paused protocol/market, disabled or unreadable market, insufficient cash, stale state, bad route, slippage breach, fee rounding, insufficient repayment, partial repayment, reentrancy, and unexpected token/native-asset behavior.

## Configuration and operational review

- [ ] PD-22 — Independently verify profit recipient, owner, enabled operators, router allowlist, token allowlist, per-transaction limits, fee/gas caps, and emergency-stop behavior.
- [ ] PD-23 — Confirm no operator or automation path can bypass the same authorization, borrower, repayment, and net-profit invariants.
- [ ] PD-24 — Obtain independent review of deployment identity, source/runtime match, protocol authorization, fork evidence, and profit accounting.

## Release decision

- [ ] PD-25 — Mark every applicable item PASS with evidence links and exact block references; otherwise retain BLOCKED.
- [ ] PD-26 — Keep execution disabled until a separate, explicit user approval covers the exact authorization/configuration and live-execution actions. Passing this checklist does not itself grant that approval.

## Evidence record template

| Field | Value |
| --- | --- |
| Chain ID | Pending |
| Deployment tx / block / block hash | Pending |
| Executor address / runtime hash | Pending |
| Artifact and compiler settings | Pending |
| Common pinned verification block | Pending |
| FlashLoanFacet route / runtime hash | Pending |
| Executor authorization result | Not checked — no deployed Executor |
| Borrower restriction results | Pending |
| Market and vToken configuration | Pending |
| Fork simulation tx / gas estimate | Pending |
| Gross profit / all costs / net profit | Pending |
| Independent reviewer / decision | Pending |

**Current interpretation:** all post-deployment items remain unchecked because no project Executor is deployed. This checklist must be used only after a separately approved deployment; it must never trigger or automate that deployment.
