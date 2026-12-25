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

## Full pinned-fork simulation — completed

The complete Executor path succeeded on a disposable fork at block **141376345**, using the close-factor-capped repay. The run is [#51761964153](https://github.com/Mdani20/bnb-flash-manager/actions/runs/51761964153).

- Full-debt policy check: error **17 (TOO_MUCH_REPAY)**.
- Close-factor-capped policy check: error **0**.
- Accrued debt: 0.229768078221989513 USDT.
- Repay executed in the fork: **0.114884039110994756 USDT**.
- Forced-liquidation market flag: true; borrower-specific forced flag: false.
- Liquidator borrower restriction: false.
- Liquidation, seize and redeem pause checks: false.
- Flash-loan premium observed: 0.
- vBUSD seized: **540,482,129 vToken units**.
- BUSD underlying redeemed: **0.120556649311304263 BUSD**.
- PancakeSwap output: **0.120507715285797372 USDT**.
- Actual incremental token profit before gas: **0.005623676174802616 USDT**.
- Gas used upper bound, including calldata intrinsic gas: **2,339,420**.
- Assumed gas price: **50,000,000 wei** (0.05 gwei).
- Same-block WBNB → USDT quote: **466.791253908558392221 USDT per BNB**.
- Estimated gas cost: **0.054601039760937984 USDT**.
- 20% gas reserve: **0.065521247713125581 USDT**.
- Net profit after reserve: **0 USDT** (loss exceeds available token profit).
- Break-even gas price: approximately **5,149,788 wei** (0.00515 gwei).

Gas cost was approximately **9.71×** the pre-gas token profit. The transaction path works in this historical fork scenario, but the economics fail decisively at the tested gas-price scenario. This is **not an actionable liquidation**.

The fork test overrides the Unitroller `authorizedFlashLoan` mapping only in disposable local fork storage so that the custom test Executor can reach the callback. That override is not evidence of mainnet authorization for any deployed project address. No live project Executor exists.

## Code correction and validation

- Updated `calculateCoreLiquidationPair` to always apply the configured close-factor cap as a conservative bound, even when the forced-liquidation flag is true.
- Updated its unit test to ensure the forced-liquidation flag does not bypass the close-factor cap absent explicit same-block policy evidence.
- Added the pinned-fork test covering full-debt rejection, capped-repay acceptance, treasury-adjusted seized collateral, same-block PancakeSwap quote, complete Executor callback, repayment and gas valuation.
- Indexer unit tests passed after the correction; the latest contract build and mock-based tests also passed.
- Overall deployment/execution gate remains **NO-GO** because the project Executor is undeployed, its live Venus authorization is unverified, and this candidate's net economics are negative.

## Subsequent read-only refresh after the close-factor correction

The corrected scanner completed another live read-only run at block **141383486** ([run #51761979604](https://github.com/Mdani20/bnb-flash-manager/actions/runs/51761979604), [artifact](https://github.com/Mdani20/bnb-flash-manager/actions/runs/51761979604/artifacts/17838718977)):

- 23/23 accounts scanned, zero scan errors.
- 19 accounts reconciled; 4 failed reconciliation and remain rejected.
- 1,228 RPC fallback events.
- For `0xf37a...`, the capped USDT/BUSD screen now reports repay **0.114884527930430438 USDT**, preliminary margin after flash fee **0.004424267413258011 USD**, after the intrinsic-gas floor **0.003931160108841525 USD**, and maximum affordable gas **188,416 units**.
- Flash-loan cash was sufficient at that pinned block.
- The previous exact full-fork simulation measured **2,339,420 gas units** for the same Executor route at a nearby historical block. This is over 12× the screen's maximum affordable gas ceiling, so the refreshed screen remains economically non-actionable.
- Other top-three candidates also have very small or negative margins; none is promoted as executable.

A follow-up read-only workflow is expanding the deep-screen limit from 3 to **8 reconciled candidates** to look for better economics. This does not change any deployment or execution permission.

## Safety and scope

This work uses only public read-only BNB state plus local disposable-fork state overrides for protocol simulation. No mainnet state is changed. No D1 writes, deployment, authorization, signing, transaction broadcast, Production Worker/D1 mutation, or PR merge occurred.

PR #181 remains Draft and unmerged. A passing fork test would prove only the tested historical state and disposable-fork path, not current live authorization or future profitability.
