# Venus read-only candidate refresh — 2026-12-25

## Initial scan

- Workflow: [run 51755122721](https://github.com/Mdani20/bnb-flash-manager/actions/runs/51755122721)
- Artifact: [venus-readonly-candidate-refresh](https://github.com/Mdani20/bnb-flash-manager/actions/runs/51755122721/artifacts/17836507358)
- Chain: BNB Chain (56)
- Initial evaluation block: **141376345** (15-block confirmation offset)
- Input / unique candidates: 23 / 23
- Scanned: 23; scan errors: 0
- Reported shortfalls: 23
- Oracle/position reconciled: **19**
- Rejected as unreconciled: **4**
- RPC fallback events: 2,603

## Critical correction from the pinned fork trace

The initial pair-screen logic treated a true Venus forced-liquidation storage flag as permission to bypass the close-factor cap. That assumption was **not valid** for this borrower/market pair.

A disposable BNB fork at block **141376345** confirmed:

- Borrower: `0xF37A8fad82771Ee2C27b698163646cB99E228cA9`
- Debt market: vUSDT `0xfD5840Cd36d94D7229439859C0112a4185BC0255`
- Collateral market: vBUSD `0x95c78222B3D6e262426483D42CfA53685A67Ab9D`
- Accrued USDT debt: **229,768,078,221,989,513 raw units** (0.229768078221989513 USDT)
- Close factor: **50%**
- Forced-liquidation market flag: true
- Borrower-specific forced-liquidation flag: false
- Liquidator restriction: false
- Liquidation, seize and redeem pause checks: false
- Borrower vBUSD collateral balance: 1,498,372,125 vBUSD units.
- Borrower-aware seize quote for full debt succeeded, but the actual Liquidator -> VToken -> Comptroller policy rejected the full repay with VToken error 3 / Comptroller policy error **17 (TOO_MUCH_REPAY)**.
- The close-factor-capped repay was accepted by the Comptroller policy preflight (error 0).

**Therefore the valid conservative repay cap is 114,884,039,110,994,756 raw USDT (50% of accrued debt), not the full 0.229768 USDT.** The forced-liquidation flag is an eligibility/configuration signal; it must not be interpreted as proof that the live liquidation policy waives the close factor.

The original 0.008831932357167709 USD preliminary margin and 0.008339718061167709 USD after-intrinsic-floor estimate were based on the rejected full-debt repay and are withdrawn. They are not valid opportunity economics.

## Code correction and current validation

- Updated `calculateCoreLiquidationPair` to always apply the configured close-factor cap as a conservative bound, even when the forced-liquidation flag is true.
- Updated the unit test to prevent forced-liquidation flags from bypassing the cap without explicit same-block policy evidence.
- Added a pinned-fork test that checks both full-repay rejection and capped-repay acceptance, derives the net collateral amount after treasury share, obtains a same-block PancakeSwap quote, then attempts the complete Executor callback path on a disposable fork.
- The fork test overrides `authorizedFlashLoan` only in disposable local fork storage. This is not live authorization evidence.
- Exact transaction gas and net profit are not yet established. The capped candidate's economics must be recalculated from the successful full fork run; until then it remains **NO-GO**.

## Safety and scope

This work uses only public read-only BNB state plus local disposable-fork state overrides for protocol simulation. No mainnet state is changed. No D1 writes, deployment, authorization, signing, transaction broadcast, Production Worker/D1 mutation, or PR merge occurred.

PR #181 remains Draft and unmerged. A passing fork test would prove only the tested historical state and disposable-fork path, not current live authorization or future profitability.
