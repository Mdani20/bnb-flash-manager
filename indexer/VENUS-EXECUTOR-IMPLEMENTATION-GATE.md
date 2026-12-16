# Venus Core flash-loan executor implementation gate

Status: **BLOCKED — source/ABI compatibility and executor authorization are not yet proven.**

This note records the read-only evidence collected before implementing a custom Solidity receiver/executor. It deliberately does not add executable contract code.

## Live BNB Core observations

GitHub Actions run `49629517288` completed successfully on 2026-12-15. Its read-only market check pinned state at block tag `0x851503f` (decimal block 139,546,687) and reported latest block 139,546,699. The separate Liquidator check pinned block 139,546,685. These are close, but not a single common block; a transaction candidate must be re-read at one exact common block.

Observed Unitroller:
- Unitroller: `0xfd36e2c2a6789db23113685031d7f16329158384`
- `executeFlashLoan(address,address,address[],uint256[],bytes)` selector `0x5544ed9c` was routed at the check to facet `0xac54a4d148690b7fda22b1d29c4439acbf668fb2`.
- Liquidator proxy configured in Comptroller: `0x0870793286aada55d39ce7f82fb2766e8004cf43`.
- Liquidator implementation resolved at the separate check: `0xc8c6f55debb47f724761920b79dc3ab5399dbc62`.
- Liquidator configuration included treasury share `0.5e18` (50%), ProtocolShareReserve `0xca01d5a9a248a830e9d93231e791b1affed7c446`, and `forceVAILiquidate=false`.
- System flash-loan pause was false.
- The Liquidator proxy itself was not authorized in `authorizedFlashLoan`. This does **not** answer whether a future custom executor will be authorized; that executor must be checked independently after deployment.
- 50 market flash-loan records were returned: 41 enabled and 9 disabled. The 50 returned fee and protocol-share mantissas were zero in this snapshot. These values must be re-verified against the active vToken implementations and their source/ABI before relying on them. A zero fee must not be hard-coded.
- The read-only market check confirmed 51 discovered Core markets were listed on-chain, but the flash-loan detail map returned 50 market records. The missing record must be explained before asserting full market coverage.

The live BNB Core Diamond does not route the `closeFactorMantissa()` or `liquidatorContract()` public getter selectors; the inspector reads their storage slots (5 and 37) off-chain. A deployed Executor must not assume these getters are callable. The custom Executor draft therefore relies on the VToken-to-Comptroller `liquidateBorrowAllowed` call to enforce the live close factor and liquidator proxy policy, and checks the Liquidator proxy's own `comptroller()` getter for pool identity.

These checks establish selector routing and selected state reads at their respective blocks. They do **not** establish runtime-bytecode/source equivalence, a custom executor's authorization, or transaction profitability.

## Critical callback ABI correction

The older executor sketch in project notes is not safe to implement as-is.

The current Venus technical reference documents the receiver callback as:

```solidity
function executeOperation(
    VToken[] calldata vTokens,
    uint256[] calldata amounts,
    uint256[] calldata premiums,
    address initiator,
    address onBehalf,
    bytes calldata param
) external returns (bool success, uint256[] memory repayAmounts);
```

The callback returns numeric repayment amounts, one per asset, and must approve the corresponding vToken to pull each amount. The current reference also documents that a short repayment can be converted into ordinary debt for `onBehalf`; therefore a liquidation executor must reject partial repayment and require full principal-plus-premium repayment for every asset. It must not rely on transaction atomicity as a substitute for checking the final settlement.

Official reference: https://docs-v4.venus.io/technical-reference/reference-technical-articles/flashloan-core-pool

The reference warns that its deployment artifacts are candidate evidence, not proof of current routing or configuration. At transaction time, resolve the Unitroller selector route, active facet code, active vToken implementation/delegate code, market listing, flash-loan enablement, fee/share values, cash and pause state. Verify initiator authorization and delegation at the same block.

## Liquidator integration constraints

The Core Liquidator interface is `liquidateBorrow(vToken, borrower, repayAmount, vTokenCollateral)`. The contract checks borrower-specific restrictions against the actual external caller (`msg.sender`), so the custom Executor address—not the Liquidator proxy—must be checked against the borrower's allowlist.

The Liquidator splits seized collateral between:
- the liquidator caller, which receives the caller's vToken share; and
- the ProtocolShareReserve, which receives the treasury share (or a pending redemption if immediate redemption cannot complete).

With the currently observed treasury share of 50% of the liquidation bonus, the executor cannot model all seized vTokens as its proceeds. It must redeem only the vTokens actually transferred to it and must use the exact same-block configured split. It must also check redemption cash/pause behavior and token balances after redemption.

Official reference: https://github.com/VenusProtocol/venus-protocol-documentation/blob/main/technical-reference/reference-core-pool/liquidator.md


### Live BStockLiquidator verification — successful read-only run #340

At BNB Core block `139549117` (hex `0x85159bd`), the focused live verifier returned:
- Proxy code: 2,739 bytes; code hash `0xe5e3693157141608a301682c8c228c0277eac7efc0b98b57f874ca49752b5fd8`.
- Active implementation: `0x122e8f16a6cab6549075fa0b102c01e1b2dd63b6`, matching the documented implementation address; runtime code 14,067 bytes; code hash `0x64937b6cae1f299a7970ec09238efb3139657ae3ab22455a084ab0151621e4d5`.
- Owner: `0x83f426233b358a36953f6951161e76fb7c866a7a`.
- Core Unitroller, vBNB, vWBNB and WBNB getters matched the expected BNB Core addresses.
- PoolRegistry: `0x372d0ee44993b5c6eb641364bab939311e8e5b4c` (configured).
- Its own Core `authorizedFlashLoan` entry: true; system flash-loan pause: false; `executeFlashLoan` selector route: available.

This confirms the Venus BStockLiquidator itself is currently authorized for Core flash loans. It does **not** confirm that this project, its wallet, or a future custom executor is an owner/allowlisted operator. No project operator address was queried, and no operator access is inferred. The implementation address matching the documentation is not a bytecode-to-source equivalence proof; the recorded code hashes are identity evidence only.

The same successful workflow discovered 51 listed Core markets, including the three bStock markets `vNVDAB`, `vSPCXB`, and `vTSLAB`. The Venus backstop is therefore relevant to this limited collateral subset, but remains unsuitable as the general executor for the other Core ERC-20 markets.

## Implementation gates — all required

1. **Pin source and deployed runtime:** obtain the exact active FlashLoanFacet, vToken delegate/implementation and Liquidator implementation source versions; match runtime bytecode (or independently verified compiler artifacts) at one fixed block. The routed facet address alone is insufficient.
2. **Confirm callback and settlement ABI:** compile against the exact deployed interface; test callback caller, initiator, onBehalf, token ordering, amounts, premiums, numeric repayAmounts and actual received repayment.
3. **Confirm authorization:** verify the custom Executor's `authorizedFlashLoan` entry and each borrower's Liquidator allowlist/restriction state at the same block. Do not infer Executor authorization from the Liquidator proxy.
4. **Liquidation math:** fork-test close factor, actual repay amount, borrower-specific effective incentive, treasury split, vToken seizure rounding, and Liquidator transfer behavior.
5. **Collateral realization:** fork-test vToken redemption, cash limits, pause flags, redemption return codes, and actual underlying balance received.
6. **Swap:** use only a reviewed router and explicit path; enforce min output on-chain; reject unsupported/native paths until their exact flow is implemented and tested.
7. **Full repayment:** require balance and allowance for principal plus premium; require actual repayment received by vToken to cover the full principal and premium; explicitly prevent the optional debt-conversion path.
8. **Profit invariant:** after settlement, require the executor's ending debt-token balance to exceed its starting balance by the configured minimum profit, after all flash-loan fees, DEX fees/slippage and gas. Use transaction-time checks, not only off-chain estimates.
9. **Fork tests:** test success and revert cases against a fork at a pinned block, including stale state, unauthorized executor, restricted borrower, paused markets, insufficient cash, VAI debt, bad router, slippage, fee rounding, partial repayment, and reentrancy.
10. **Deployment gate:** no mainnet deployment, authorization request, secret wiring, Worker/Cron/Telegram connection, D1 mutation or transaction submission until tests and explicit user approval are complete.


## Newly discovered Venus BStockLiquidator — not a general replacement

The current Venus technical reference documents a deployed BNB Chain `BStockLiquidator`:
- Proxy: `0x5974Badab6911a78Ba15229045514C2C1bD42343`
- Documented implementation: `0x122E8f16a6cab6549075fa0b102c01E1b2dD63B6`
- Documented deployment read block: `130265265`

The contract is explicitly described by Venus as a backstop liquidator for bStock collateral (tokenized stocks such as vTSLAB, vNVDAB and vSPCXB), not as a permissionless public liquidation service. Its `liquidate` and `flashLiquidate` entry points are restricted to the owner or allowlisted operators. Flash mode also requires the contract itself to be authorized in Core `authorizedFlashLoan`, and the configured router(s) must be allowlisted. The documented BNB owner is the Hub Operator multisig, which can sweep assets and change operators/routes.

The latest read-only Venus API discovery in the same project workflow lists three bStock Core markets among the 51 Core markets: `vNVDAB`, `vSPCXB`, and `vTSLAB`. Therefore the deployed backstop may be relevant to those collateral markets if its live owner/operator and router settings permit use. It is not a substitute for the generic ERC-20 collateral executor needed across the remaining markets. The live check has established its implementation address and Core flash-loan authorization, but it does not establish this project's operator access.

It has a valuable on-chain loss floor: in FLASH mode, proceeds from the swap itself must cover principal plus premium; existing token inventory cannot silently backfill a loss. But that does not make the contract available to this project or prove a profitable liquidation.

**Decision:** do not integrate this Venus-owned contract as the project's general executor. It is bStock-specific in its documented purpose, operator-gated, and controlled by Venus. The project still needs its own separately reviewed executor for ordinary ERC-20 Core collateral markets, unless a live verified deployment and explicit authorization path proves otherwise.

A read-only compatibility verifier was added:
- `indexer/bstock-liquidator-verifier.js`
- `indexer/live-verify-bstock-liquidator.mjs`
- `indexer/bstock-liquidator-verifier.test.mjs`

It resolves the live EIP-1967 implementation, records proxy/implementation code hashes, reads owner and Core immutable configuration, checks the Core flash-loan authorization mapping, and reports whether the live implementation matches the documentation's candidate address. It does not infer operator access, router allowlisting, source equivalence, or profitability.

Official reference: https://docs-v4.venus.io/technical-reference/reference-core-pool/bstock-liquidator

## Current decision

The live BStockLiquidator compatibility verifier is implemented and passed on BNB Core. A separate generic ERC-20 Executor draft now exists in PR #17, with nine passing local mock-based Foundry tests. The draft includes the exact Venus callback ABI, actual-executor borrower restriction checks, owner-managed token/router allowlists, exact borrower debt-reduction checks, measured collateral redemption, swap-proceeds-only repayment protection, and post-settlement zero-debt verification.

**Do not deploy or authorize it yet.** The nine tests are not a substitute for a pinned BNB fork simulation against a currently eligible borrower and an exact live DEX route. Source/runtime equivalence for all active Venus implementations is also still pending. The current recheck of six historical Shortfall accounts is being added as a separate read-only workflow; until its results and a fork simulation are complete, no opportunity can be called verified or profitable. No Worker deployment, D1 mutation, Telegram alert, signing, or transaction submission has been performed.
