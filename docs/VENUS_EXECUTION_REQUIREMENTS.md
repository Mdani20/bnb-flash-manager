# Venus Core Pool execution requirements

This document is a design gate for a future liquidation executor. It is not an instruction to deploy or send transactions.

## Protocol facts that the executor must respect

- Target pool: BNB Chain Core Pool only.
- Core Comptroller/Unitroller proxy: `0xfD36E2c2a6789Db23113685031d7F16329158384`.
- Flash-loan entry point: `executeFlashLoan(address payable onBehalf,address payable receiver,VToken[] vTokens,uint256[] underlyingAmounts,bytes param)`, called through the Unitroller.
- The flash-loan initiator is permissioned. The caller must be authorized by the Core Comptroller's flash-loan whitelist. If the caller differs from `onBehalf`, delegate approval is also required.
- The receiver callback is `executeOperation(vTokens, amounts, premiums, initiator, onBehalf, param)`. It must authenticate the Unitroller callback and validate all arguments.
- The callback returns numeric repayment amounts and must approve each corresponding vToken to pull repayment.
- Venus supports partial settlement that may create ordinary debt for `onBehalf`. This project must never use that behavior: require repayment of principal plus the exact on-chain fee for every asset, otherwise revert the entire transaction.
- ERC-20 vToken methods can return a nonzero error code without reverting. The executor must decode and reject every nonzero return code.
- vBNB uses native BNB entry points and must not be treated as an ERC-20 underlying market.

## Required preflight checks

At one pinned block, verify:

1. The Unitroller routes the `executeFlashLoan` selector to the expected live facet and the call is not system-paused.
2. The executor address is currently whitelisted as an initiator; verify any delegate permission separately.
3. Every vToken is listed, enabled for flash loans, not paused for the intended action, and has sufficient cash.
4. Read the fee from each selected vToken on-chain; never hardcode a global fee.
5. The borrower has positive current shortfall and the liquidation is allowed under current close-factor, collateral, price-oracle, minimum-collateral and market-pause rules.
6. The chosen debt and collateral markets, underlying token addresses, token decimals, and swap route are verified.
7. A fork simulation of the exact transaction succeeds and leaves the executor with at least the configured minimum net profit after principal, Venus fee, swap fees, slippage and gas.

## Receiver invariants

- Only the configured Core Comptroller may call `executeOperation`.
- Only the expected initiator and an explicitly allowed strategy payload are accepted.
- Arrays must have equal lengths; no zero amounts, duplicate markets, unsupported tokens, or unexpected callback parameters.
- The receiver must not expose arbitrary external-call execution.
- For each asset, return exactly `amount + premium` as the repayment amount; if this cannot be funded, revert.
- Approvals are limited to the exact vToken and exact repayment amount, and residual approvals are cleared where safe.
- After settlement, verify that the contract's balance increase is at least the configured minimum profit. Otherwise revert.
- No private key, seed phrase, or user wallet custody is part of the Worker or receiver.

## Hard blocker to resolve before implementation

Venus Core flash loans are not permissionless. A newly deployed executor may be unable to initiate a Venus flash loan until the protocol authorizes its address. The live whitelist, selector routing, pause state, and market-level enablement must be checked on-chain before choosing this funding source.

If the executor cannot be authorized, do not bypass the restriction. Evaluate an independently permissionless flash-liquidity source on BNB Chain and compare its fees, liquidity, supported assets, callback rules, and security assumptions. The liquidation executor should be modular so its funding adapter can be changed without weakening the full-repayment and minimum-profit invariants.

## Release gates

1. Data quality and borrower indexer pass historical reconciliation.
2. Candidate account state is re-read at a single recent block before simulation.
3. Liquidation math and swap quote are independently tested.
4. Flash-loan authorization is confirmed, or an alternative funding source is selected.
5. Solidity unit, fork, fuzz and invariant tests pass.
6. Independent security review is completed before any mainnet deployment.
7. Mainnet execution begins with strict caps and explicit operator approval; no profit is promised or assumed.
