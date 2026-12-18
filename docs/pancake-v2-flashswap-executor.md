# PancakeSwap V2 Flash-Swap Liquidation Funding

## Scope

`PancakeV2FlashSwapExecutor` is an alternative ERC-20 funding adapter for the Venus Core liquidation flow. It borrows the debt underlying from a configured V2 pair, liquidates through the configured Venus Liquidator, redeems the seized collateral vTokens, swaps collateral back to the debt underlying, and repays the same pair.

This removes the Venus Core `executeFlashLoan` / `authorizedFlashLoan` dependency for this funding path. It does **not** bypass Venus Liquidator policy. If a borrower is restricted, Venus must explicitly allow this executor address for that borrower.

## V2 repayment

For a same-token flash swap with a 0.25% pair fee, the minimum repayment is:

```text
repayment = ceil(amountOut * 10000 / 9975)
```

The executor uses integer ceiling division. For 1,000 units borrowed, repayment is 1,003 units. This is the V2 same-token repayment invariant, not the ordinary 0.25% fee multiplication approximation.

## Callback and execution invariants

- Factory, router, tokens and operators must be owner-allowlisted.
- The pair must be the exact pair returned by the allowlisted factory and its factory getter must match.
- Callback caller, callback sender, token orientation, borrowed amount, original balance and active parameter hash are checked.
- Only one callback may be consumed for each liquidation.
- The Venus market addresses must be listed in the configured Comptroller.
- Borrower-aware seize quote must succeed and fit within the borrower's current vToken balance before requesting the pair swap.
- Venus Liquidator borrower restriction and per-borrower allowed-liquidator checks remain in force.
- Temporary ERC-20 approvals are reset to zero after use.
- Pair repayment and minimum debt-token profit must both be satisfied atomically; otherwise the complete transaction reverts.
- The configured `minProfit` is an on-chain debt-token floor. It does not include gas cost unless the operator converts and includes a gas reserve in that value.

## Unsupported assets

This adapter is ERC-20 only. Native BNB/vBNB are unsupported. Fee-on-transfer, taxed, rebasing, or otherwise non-standard tokens must not be allowlisted. Do not infer that arbitrary ERC-20 tokens are safe merely because they expose the standard ABI.

The pair's counter-token (for example WBNB) may also be an intermediate token in the collateral-to-debt swap route; it must be explicitly allowlisted like every other route token.

## Required verification before deployment

1. Run all Foundry unit and mocked integration tests.
2. Run a pinned-block BNB Chain fork simulation using the exact intended factory, pair, router, Venus markets and Liquidator.
3. Verify the executor address is accepted by the Venus Liquidator for the intended borrower(s).
4. Validate the pair fee and callback ABI against the exact production pair implementation.
5. Calculate net profit after flash-swap repayment, DEX fees, slippage, gas, and operational reserve at the same pinned block.
6. Independently review owner/operator/factory/router/token allowlists and contract deployment configuration.
7. Only after explicit approval, consider deployment. This PR itself does not deploy, configure production, or submit transactions.

## Current test coverage

The Foundry suite includes fee rounding and mocked end-to-end tests for successful liquidation, pair repayment, net minimum profit, insufficient profit rollback, callback caller validation, factory allowlisting, missing pair, restricted borrower policy, insufficient collateral, seize quote errors, router allowlisting, minimum output, route validation and allowance cleanup.

Mock-based tests are not a substitute for a production fork simulation or an independent security review.


## Scanner integration

The read-only candidate scanner supports an explicit opt-in funding mode:

- `OPPORTUNITY_FUNDING_MODE=pancake_v2_flashswap`
- `PANCAKE_V2_FACTORY=0xca143ce32fe78f1f7019d7d551a6402fc5350c73` (canonical PancakeSwap V2 BNB Chain factory; the scanner rejects other factories because its repayment model assumes the 0.25% fee)
- `PANCAKE_PAIR_TOKEN` must be a reviewed ERC-20 paired with each candidate debt underlying.

The scanner then verifies, at the same pinned block, executor code and Comptroller/Liquidator identity, owner/operator authorization, factory/router/token allowlists, factory-derived pair identity, pair token orientation, and debt-token reserve depth. It builds the exact Pancake executor ABI calldata only for fixed-block gas estimation; it never signs or submits it. Net screening cost includes the exact rounded pair fee and estimated gas reserve.

This mode is not active by default. It cannot produce a usable scan until an audited executor is deployed and its address, owner/operator, factory, router and token allowlists are configured. A deployed executor is also required to verify Venus per-borrower restrictions against the actual Liquidator caller address. The current Worker and D1 remain unchanged until separately approved deployment and isolated D1 preview configuration.
