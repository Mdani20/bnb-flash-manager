# Venus Executor pinned compatibility gate

Status: **test coverage added; live deployment compatibility remains unverified**.

## What this check covers

The offline Node test suite exercises the existing read-only verifier in
`indexer/venus-market-inspector.js` using a deterministic mocked JSON-RPC
transport. It checks:

- BNB Chain ID 56 is mandatory.
- The configured executor must have bytecode at the inspected block.
- The Unitroller `executeFlashLoan` selector must resolve to a live facet.
- The executor's own `authorizedFlashLoan` mapping entry is read at the same
  explicit block tag; authorization of the Venus Liquidator proxy is not reused.
- A paused flash-loan facility blocks actionability even if the executor is
  authorized.
- The transaction sender must be the executor owner or an enabled operator.

## What this check does not prove

These are offline unit tests. They do **not** query BNB Chain, establish that a
custom executor has been deployed, prove the live executor's runtime bytecode
matches the reviewed source, validate the full deployed ABI/storage layout, or
grant Venus authorization. They do not estimate transaction gas, simulate a
liquidation, prove a positive net profit, sign, or submit a transaction.

The existing Solidity executor constructor requires chain ID 56 and live
Unitroller/Liquidator code. Its owner/operator, router, token and profit-recipient
configuration still require independent review after a deployment has been
explicitly approved.

## Release gates still required

1. Pin active Venus Unitroller implementation, selector facet, Liquidator
   implementation, and relevant vToken implementations at one recent block.
2. Compare deployed runtime hashes and exact ABI against the reviewed source.
3. Deploy the custom executor only after explicit user approval; verify its
   runtime code and constructor immutables.
4. Verify `authorizedFlashLoan[executor]`, flash-loan pause state, borrower
   Liquidator restrictions, and caller owner/operator status at one block.
5. Configure and verify recipient, operator, router, and token allowlists.
6. Reconcile close factor, borrower-specific incentive, treasury share,
   collateral redemption, cash, pauses, and full principal-plus-premium repayment.
7. Estimate gas for the exact encoded executor transaction and run a pinned
   current-block fork simulation. Require positive net profit after gas,
   flash-loan fee, swap fees, and slippage.
8. Keep execution disabled unless every gate passes and deployment/transaction
   actions are separately approved.

No production Worker, D1 database, or on-chain contract is changed by this test
workflow. The workflow performs no deployment and submits no transactions.
