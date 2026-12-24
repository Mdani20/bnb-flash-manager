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

The latest read-only Venus API discovery in the same project workflow lists three bStock Core markets among the 51 Core markets: `vNVDAB`, `vSPCXB`, and `vTSLAB`. Therefore the deployed backstop may be relevant to those collateral markets if its live owner/operator and router settings permit use. It is not a substitute for the generic ERC-20 collateral executor needed across the remaining markets. The current workflow must still establish its live implementation and Core flash-loan authorization; it does not yet establish this project's operator access.

It has a valuable on-chain loss floor: in FLASH mode, proceeds from the swap itself must cover principal plus premium; existing token inventory cannot silently backfill a loss. But that does not make the contract available to this project or prove a profitable liquidation.

**Decision:** do not integrate this Venus-owned contract as the project's general executor. It is bStock-specific in its documented purpose, operator-gated, and controlled by Venus. The project still needs its own separately reviewed executor for ordinary ERC-20 Core collateral markets, unless a live verified deployment and explicit authorization path proves otherwise.

A read-only compatibility verifier was added:
- `indexer/bstock-liquidator-verifier.js`
- `indexer/live-verify-bstock-liquidator.mjs`
- `indexer/bstock-liquidator-verifier.test.mjs`

It resolves the live EIP-1967 implementation, records proxy/implementation code hashes, reads owner and Core immutable configuration, checks the Core flash-loan authorization mapping, and reports whether the live implementation matches the documentation's candidate address. It does not infer operator access, router allowlisting, source equivalence, or profitability.

Official reference: https://docs-v4.venus.io/technical-reference/reference-core-pool/bstock-liquidator

## Current decision

Do not write or deploy the Executor contract yet. First add a live compatibility verifier that records the active facet address/code hash, source verification result, vToken implementation/code hashes, and the 51-versus-50 market discrepancy. Only then implement against the proven ABI. All current screening and Telegram outputs remain non-verified and non-alertable.


## 2026-12-24 draft executor implementation and validation update

A draft implementation now exists in:
- `contracts/VenusCoreFlashExecutor.sol`
- `contracts/PancakeV2FlashSwapExecutor.sol`

The current draft includes owner-configured profit recipients, incremental realized-profit transfer events, borrower collateral checks, caller/borrower restrictions, exact route endpoints, flash repayment checks, and residual-debt rejection on both the liquidation debt market and a distinct flash-loan source market. These are implementation changes, not deployment approval.

### Automated validation observed on PR #175
- Foundry executor unit/integration workflow passed: **31 tests passed, 0 failed** (12 Venus executor, 15 Pancake V2 integration, 4 Pancake repayment math).
- Pinned BNB fork workflow passed: **2 tests passed, 0 failed** at block **139,735,702**.
- The fork test deliberately writes the executor's `authorizedFlashLoan` mapping slot only inside the disposable local fork. This is a test fixture, **not evidence that a deployed executor is authorized on BNB mainnet**.
- The historical Venus candidate did execute on the disposable fork and transfer incremental CAKE profit to the test recipient, but failed the net-profit gate:
  - gross realized profit: **5,361,475,780,018,207 CAKE base units**;
  - estimated gas cost: **239,747,242,452,845,413 CAKE base units**;
  - 120% gas reserve: **287,696,690,943,414,496 CAKE base units**;
  - net profit after reserve: **0**;
  - simulated gas price: **100,000,000 wei**; calculated break-even gas price: **2,236,303 wei**.
- The fork test asserts that this candidate remains rejected as not net-profitable. The second fork test verifies the Pancake V2 CAKE/WBNB pair and fee formula; it does not execute a full Pancake flash-swap liquidation on the fork.

### Remaining hard gates
1. Verify the exact live Venus Unitroller selector route, active FlashLoanFacet runtime/source, vToken implementations, Liquidator implementation, market configuration and treasury split at one common current block.
2. Deploying a custom executor and verifying its actual on-chain `authorizedFlashLoan` entry (Venus path), or its deployed owner/operator, factory, router and token allowlists (Pancake path), remain uncompleted.
3. Run a current-block fork simulation of the exact selected opportunity, including fresh slippage bounds, actual gas, pair/flash fees, and a strictly positive net-profit threshold. The historical candidate above is explicitly unprofitable.
4. The live Preview indexer is not yet running scheduled cycles and lacks executor/caller/router/risk-limit configuration. Its D1 historical cursor is far behind the current watcher block; simply enabling its 10-block Cron would not provide timely coverage.
5. The contributor settlement component currently writes a verified-profit ledger only; it does not send contributor payouts. The executor's configured profit recipient receives trade profit directly only after a real contract deployment and a successful on-chain trade.

**Decision:** keep both executor paths and all live execution disabled. A passing mock suite and a local-fork simulation do not establish mainnet readiness or a profitable trade. Do not deploy, authorize, wire secrets, enable a signer, or broadcast until all gates above are independently passed and the user explicitly approves the live stage.


## 2026-12-24 Preview infrastructure audit

Read-only Cloudflare inspection at approximately 14:55 UTC:

### Continuous watcher
- Preview Worker `bnb-liquidation-watcher-preview` is deployed at 100% with Cron `*/2 * * * *` and KV-only state.
- Latest KV snapshot: 153 runs, 5,878 event logs, 906 borrower addresses observed, 951 shortfall checks, 178 currently tracked addresses, 0 pending, 0 current shortfall candidates, and no last error.
- This is event-driven account discovery plus rotating Comptroller shortfall checks. It does not read all account positions, calculate executable repay/seize routes, quote DEX trades, estimate net profit, or submit transactions.
- The watcher uses zero D1 reads/writes. Its latest candidate count of zero does not invalidate older D1 health rows; those rows need a fresh same-block recheck.

### Preview indexer and D1
- The deployed `bnb-flash-manager-readonly-preview` has **no Cron schedule**. Its observed architecture currently exposes the Preview D1 binding but not the newer KV/DO bindings in the draft branch.
- Preview D1 contains 55 markets, 2,191 event-derived accounts, 36,964 events, 282 health rows (259 healthy and 23 shortfall), 189 position snapshots, and **0 opportunity-check rows**.
- The 23 shortfall rows with matching debt/collateral snapshots are historical, with latest health snapshot block **141,017,879** and last health scan **2026-12-23 11:36 UTC**. They are not current trade candidates until refreshed at one common recent block.
- The indexer cursor is **3,123,824**, while the live watcher had reached **141,236,097**: a gap of **138,112,273 blocks**. With the current 10-block chunk setting, simply attaching a frequent Cron would be inefficient and would increase D1 usage without catching up in a useful time.
- The deployed Preview settings do not include `EXECUTOR_ADDRESS`, `EXECUTOR_CALLER_ADDRESS`, `DEX_ROUTER_ALLOWLIST_JSON`, `MAX_FEE_PER_GAS_WEI`, `MAX_GAS_LIMIT`, `MAX_REPAY_USD_WAD`, or `MINIMUM_PROFIT_USD_WAD`. They also do not include the Pancake factory/pair-token configuration required for that funding mode.
- Therefore the autonomous opportunity scanner is not configured and has not produced any persisted opportunity checks. Do not infer it is running from the fact that the base watcher is running.

### Settlement and payout
- The deployed Preview contributor coordinator integration is not yet active in the observed Worker architecture. The draft coordinator's settlement result is a verified accounting ledger, not a transfer.
- Trade profit can reach the user's configured public recipient only through the executor contract after it is actually deployed, configured by its owner, authorized where required by Venus, and used in a successful on-chain transaction.
- No executor deployment, live authorization, real trade, realized profit, or wallet deposit has been observed.

**Operational decision:** keep the existing two-minute read-only watcher running; do not turn on the stale D1 indexer Cron. First build/enable a bounded, fresh-block opportunity scan over the watcher's active borrower set, refresh the 23 historical shortfall rows, and require a positive current-block net-profit result plus a pinned-fork simulation before any live-execution review.


## Gas measurement update — 2026-12-24

A new mock-only benchmark was added at `test/PancakeExecutorGasBenchmark.t.sol`. It compiles and passes in the Foundry workflow; Foundry reports **7,690,575 gas** for the test function, including only the measured executor call in its internal `gasleft()` event, while the test-runner summary includes test overhead. Because all Venus, pair, token and router dependencies are mocks, this number is **not** a mainnet estimate and must not be used to fund a wallet.

The existing pinned BNB fork simulation at block **139,735,702** provides a more relevant historical estimate for the Venus Core route:
- `gasUsedUpperBound`: **3,039,066**
- simulated gas price: **100,000,000 wei = 0.1 Gwei**
- execution gas cost: **0.0003039066 BNB**
- 120% gas reserve: **0.00036468792 BNB**

This is a historical fork estimate for one Venus candidate, not a current transaction quote. The candidate was rejected because its gross realized profit did not cover estimated gas and reserve; net profit after reserve was zero. Gas cost scales linearly with gas price (before any chain-specific fee adjustments). The Pancake V2 liquidation path has not yet been measured in a full pinned BNB fork execution.

**Funding decision:** do not ask the user to deposit BNB yet. First obtain a fresh candidate and re-run `eth_estimateGas`/fork simulation against the current block and actual calldata, then calculate the exact gas reserve at the live gas price. Contract deployment and owner configuration are separate transactions and are not included in the execution estimate above.
