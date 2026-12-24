# Venus Executor pinned compatibility gate

Status: **offline test coverage added; live deployment compatibility remains unverified**.

## What is covered

The existing Venus market-inspector tests are preserved. Additional mocked-JSON-RPC tests exercise the custom executor gates at one explicit BNB block:

- BNB Chain ID 56 and deployed executor bytecode are mandatory.
- The Unitroller `executeFlashLoan` selector must resolve to a live facet.
- The custom executor's own `authorizedFlashLoan` mapping entry is checked; the Venus Liquidator proxy's authorization is not substituted.
- A paused flash-loan facility blocks actionability.
- The transaction sender must be the executor owner or an enabled operator.

The existing `.github/workflows/venus-indexer-tests.yml` already runs `node --test indexer/*.test.mjs` on indexer pull-request changes, so this test file is included in that established CI workflow.

## What this does not prove

These are offline unit tests. They do **not** query BNB Chain, establish that a custom executor is deployed, prove deployed runtime bytecode matches reviewed source, validate the full deployed ABI/storage layout, or grant Venus authorization. They do not estimate exact transaction gas, simulate a liquidation, prove positive net profit, sign, or submit a transaction.

## Remaining release gates

1. Pin active Venus Unitroller implementation, selector facet, Liquidator implementation, and relevant vToken implementations at one recent block.
2. Compare deployed runtime hashes and exact ABI against reviewed source.
3. Deploy the custom executor only after explicit user approval; verify runtime code and constructor immutables.
4. Verify `authorizedFlashLoan[executor]`, pause state, borrower Liquidator restrictions, and caller owner/operator status at one block.
5. Configure and verify recipient, operator, router, and token allowlists.
6. Reconcile close factor, borrower-specific incentive, treasury share, collateral redemption, cash, pauses, and full principal-plus-premium repayment.
7. Estimate gas for the exact encoded executor transaction and run a pinned current-block fork simulation. Require positive net profit after gas, flash-loan fee, swap fees, and slippage.
8. Keep execution disabled unless every gate passes and deployment/transaction actions are separately approved.

No production Worker, D1 database, or on-chain contract is changed by this test suite.
