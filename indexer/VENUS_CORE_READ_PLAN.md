# BNB Core live-state reader: verified ABI map and implementation plan

This note records the ABI-level findings for the BNB Chain Core Pool. It is a read-only engineering reference, not proof that every listed implementation or selector is active at the block where a scan runs.

## Canonical addresses from Venus deployment references

- Core Unitroller: `0xfD36E2c2a6789Db23113685031d7F16329158384`
- Liquidator proxy: `0x0870793286aada55d39ce7f82fb2766e8004cf43`
- Venus Chainlink Oracle deployment artifact: `0x7FabdD617200C9CB4dcf3dd2C41273e60552068A`
- ProtocolShareReserve documented address: `0xCa01D5A9A248a830E9D93231e791B1afFed7c446`
- Example vBNB market: `0xA07c5b74C9B40447a954e1466938b865b6BBea36`
- Example vUSDT market: `0xfD5840Cd36d94D7229439859C0112a4185BC0255`

The official deployment artifacts also identify the current source-family addresses for MarketFacet, PolicyFacet, FlashLoanFacet and VBep20Delegate. Do not hardcode facet addresses in runtime logic: resolve every required selector through the Unitroller Diamond loupe at the pinned block. For each vToken proxy, resolve its current implementation before interpreting implementation-specific methods.

## Required Unitroller / Diamond reads

Read all values at one explicit block tag:

- `closeFactorMantissa()`
- `liquidationIncentiveMantissa()`
- `oracle()`
- `liquidatorContract()`
- `getAllMarkets()`
- `getAssetsIn(account)`
- `getAccountLiquidity(account)`
- `markets(vToken)` — current BNB Core ABI returns seven values: listed, collateral factor, Venus reward flag, liquidation threshold, liquidation incentive, pool ID and borrow-allowed flag.
- `actionPaused(vToken, action)`
- `isForcedLiquidationEnabled(vToken)`
- `isForcedLiquidationEnabledForUser(account, vToken)`
- `getEffectiveLiquidationIncentive(account, collateralVToken)`
- `liquidateCalculateSeizeTokens(account, borrowedVToken, collateralVToken, repayAmount)` — borrower-aware overload; verify its live selector route before use.
- `authorizedFlashLoan(receiver)`
- `flashLoanPaused()`
- `executeFlashLoan(...)` route through the live Diamond map before any future integration.

A positive shortfall from `getAccountLiquidity` is a screening signal, not a complete liquidation decision. Forced-liquidation settings can change the normal health/close-factor interpretation; check both market-level and borrower-level forced-liquidation flags.

## Oracle reads

Resolve the oracle address from `Unitroller.oracle()` at the same block. Read `getUnderlyingPrice(vToken)` for every entered collateral/debt market. Where supported, also read `assetPrices(underlying)` and oracle staleness/configuration data. Reject zero, malformed, stale or inconsistent prices. Venus API price fields are discovery/display data only and must not be substituted for the on-chain oracle in transaction sizing.

## Liquidation gate and protocol share

The BNB Core path includes the separate Venus Liquidator contract. Read its live proxy implementation and verify its runtime code before trusting the source ABI. Read:

- `treasuryPercentMantissa()`
- `protocolShareReserve()`
- `liquidationRestricted(borrower)`
- `allowedLiquidatorsByAccount(borrower, proposedLiquidator)`
- `forceVAILiquidate()`
- `minLiquidatableVAI()`

Use the Liquidator path and its checks; do not assume that a direct vToken liquidation call is equivalent. The current source family splits the gross seized collateral using the borrower's effective liquidation incentive. In integer terms:

```
bonus = floor(grossSeize * (effectiveIncentive - 1e18) / effectiveIncentive)
protocolShare = floor(bonus * treasuryPercentMantissa / 1e18)
liquidatorShare = grossSeize - protocolShare
```

This formula must be confirmed against the live Liquidator implementation/version at the scan block. The protocol share may be redeemed/transferred to ProtocolShareReserve as underlying; it is not necessarily retained as vTokens.

## Per-market balance and flash-loan reads

For each entered vToken, resolve its implementation and inspect the matching ABI. The current VBep20Delegate artifact exposes:

- `borrowBalanceStored(account)`
- `borrowBalanceCurrent(account)`
- `exchangeRateStored()`
- `exchangeRateCurrent()`
- `isFlashLoanEnabled()`
- `flashLoanFeeMantissa()`
- `flashLoanProtocolShareMantissa()`
- `calculateFlashLoanFee(amount)` — returns total fee and protocol fee.
- `protocolShareReserve()`

The `Current` methods are non-view in the ABI but can be invoked through `eth_call` at a fixed block to simulate accrual without persisting state. Treat `getAccountSnapshot` and `borrowBalanceStored` as stored-state screening reads, not accrued execution balances.

The native vBNB market is a special case and its deployment ABI does not expose the ERC-20 flash-loan methods above. Do not treat vBNB as an ordinary flash source; verify the correct WBNB source and native repayment path separately.

Flash-loan eligibility requires more than a fee quote: verify receiver whitelist status, system pause state, source-market listing, source-market flash-loan enablement, available cash and the exact live `executeFlashLoan` route. Use the per-market fee calculation rather than a hard-coded global premium.

## Implementation sequence

1. Extend the read-only verifier to prove the live routes for the exact ABI selectors required above, including MarketFacet, PolicyFacet and FlashLoanFacet methods.
2. Add a pinned-block Core configuration reader for close factor, liquidation incentive, oracle, Liquidator gate and flash-loan pause/whitelist.
3. Add per-market readers for listing/pauses, oracle prices, accrued borrow balance, exchange rate, flash-loan availability and fee.
4. Add borrower-aware liquidation sizing and protocol-share splitting with integer-only unit tests.
5. Add fork simulation of the exact liquidation + swap + flash repayment call. Until this exists, net-profit output remains a calculator only.

## Safety boundary

- No signing, approvals, transaction submission or deployment in this milestone.
- Do not merge PR #6 or deploy the indexer/Worker as part of this note.
- Do not refresh or overwrite existing D1 market records while market metadata quality remains under review.
- Every read used together in a candidate report must share the same pinned block number and record that block number in the output.
- Missing or unverifiable ABI routes, implementation addresses, market state, oracle prices, accrued balances, fees or swap quotes must fail closed.
