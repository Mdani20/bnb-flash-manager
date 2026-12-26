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


## 2026-12-25 source/runtime verification update

The previous statement that the Liquidator source/runtime equivalence was unproven is superseded by the immutable-linked verification below.

### Confirmed runtime/source artifacts

- **Liquidator implementation** `0xc8c6f55debb47f724761920b79dc3ab5399dbc62`: exact byte-for-byte match to the pinned Venus v10.4.0 artifact at source commit `d3de3bea5474df67d2d60eab29da0a08095857d4`, after linking the four compiler immutable variables using their live getter values. Successful read-only checks:
  - [run #51677058857](https://github.com/Mdani20/bnb-flash-manager/actions/runs/51677058857), block **141295314**;
  - [run #51677151796](https://github.com/Mdani20/bnb-flash-manager/actions/runs/51677151796), block **141295409**;
  - [run #51677187266](https://github.com/Mdani20/bnb-flash-manager/actions/runs/51677187266), block **141295448**.
  All three checks matched **12,296 bytes** and Keccak-256 `0x92091205e60f563f6e6d670e1a91307002d56e7f9895b41998f5f01b035244c8`.
- **FlashLoanFacet**: exact official v10.3.0 artifact/runtime match at the pinned snapshot previously recorded in this document's companion deployment report.
- **MarketFacet**: exact official v10.4.0 artifact/runtime match at BNB block **141293818**.
- **VBep20Delegate** `0xcdfea...`: exact official v10.3.0 artifact/runtime match at the recorded pinned snapshot.
- The Liquidator raw artifact comparator intentionally continues to return `artifact_runtime_immutable_linking_required`; the dedicated verifier performs the immutable linking and exact live comparison. Do not read the raw-only comparator status as a remaining Liquidator source mismatch.

### CI validation

- Indexer push workflow [#51677187266](https://github.com/Mdani20/bnb-flash-manager/actions/runs/51677187266): syntax checks passed, **212/212 unit tests passed**, artifact comparison passed, and the immutable-linked Liquidator live check passed.
- Contract workflow [#51677154884](https://github.com/Mdani20/bnb-flash-manager/actions/runs/51677154884): Foundry compile and mock-based Executor tests passed.
- PR #181 remains Draft and unmerged.

### Updated gate decision

The Liquidator source/runtime gate is now **PASS** for the pinned implementation and artifact. The broader live compatibility gate is only **PARTIALLY PASS**: FlashLoanFacet, MarketFacet, and one vToken delegate have exact artifact matches, but the other active delegate generations still require their own source/runtime and flash-loan accounting verification. The market configuration audit and runtime fingerprints were captured at different blocks; a selected liquidation must still refresh all relevant routes, implementation pointers, market settings, pause/authorization state, prices and balances at one common pinned block.

The project's custom Executor is still undeployed. Its actual Core `authorizedFlashLoan` status and borrower-specific Liquidator allowlist status cannot be checked without an exact deployed address. No deployment or authorization change is approved by these read-only checks. The historical fork candidate remains net-unprofitable after gas reserve; no profitable current-block transaction has been demonstrated.

**Current decision remains BLOCKED for live execution.** Continue with read-only, Draft-only work: resolve the remaining delegate source generations, prepare one-block compatibility snapshots, and obtain an exact current-block fork simulation with measured gas and strictly positive net profit after all fees. Do not deploy, authorize, configure signers, mutate Production Worker/D1, or broadcast a transaction without separate explicit user approval.


### 2026-12-25: legacy/newer vToken delegate generation `0xb25b...`

- The official Venus FlashLoan technical version map identifies `0xb25b57599ba969c4829699f7e4fc4076d14745e1` as a candidate `VBep20Delegate` deployed at block **87,124,541**, associated with source commit `46afc66b1dbd61a707d0a3492b3ec21bf90fc17a`. Venus explicitly cautions that the embedded `VToken.sol` contains the flash-loan transfer/fee/debt functions but differs from that source commit in later flash-loan interest-accrual and accounting changes.
- BscScan currently labels the address as verified `VBep20Delegate`, compiler Solidity `0.8.25+commit.b61c2a91`, optimizer 200, EVM Cancun. Its published ABI includes `flashLoanAmount`, `flashLoanFeeMantissa`, `flashLoanProtocolShareMantissa`, `flashLoanDebtPosition`, `internalCash`, `isFlashLoanEnabled`, `transferInUnderlyingFlashLoan`, and `transferOutUnderlyingFlashLoan`.
- This confirms the address is not the same source generation as the older v10.3.0 candidate artifact, and confirms the flash-loan interface surface. It does **not** yet establish a reproducible byte-for-byte source/runtime match for the current live implementation, nor does the historical candidate mapping establish current market routing.
- Do not use the generic `VBep20Delegate.json` artifact for `0xcdfea...` as a substitute for `0xb25b...`. This historical status is superseded by the exact official-artifact and live-runtime PASS recorded below; `0xb25b...` is no longer unverified for source/runtime equivalence.

Official Venus documentation: https://docs-v4.venus.io/technical-reference/reference-technical-articles/flashloan-core-pool (technical version map and required per-market checks). Explorer: https://bscscan.com/address/0xb25b57599ba969c4829699f7e4fc4076d14745e1.


### 2026-12-25: exact official deployment artifact located for vToken delegate `0xb25b...`

A repository-history lookup resolved the missing artifact provenance. Venus commit `c88b6e4065d8b7ff041b12410a730e7098c5598a` is titled **"chore(deploy): deploy VBep20Delegate to BSC mainnet"** and its `deployments/bscmainnet/VBep20Delegate.json` explicitly names implementation address `0xb25b57599ba969c4829699f7e4fc4076d14745e1`. The artifact includes the complete compiler metadata/source bundle, ABI, creation bytecode and deployed bytecode; compiler metadata identifies Solidity `0.8.25+commit.b61c2a91`. Its source bundle is therefore now reproducibly locatable from the official Venus repository, rather than needing to be reconstructed from BscScan alone.

This closes the **artifact provenance/source-bundle discovery** gap. The later live verification below also closes the **live runtime equivalence** gate by rebuilding this exact artifact and matching it byte-for-byte with `eth_getCode(0xb25b...)` at a pinned BNB block. The official artifact at this deployment commit must be used; do not substitute the later generic `VBep20Delegate.json` artifact for `0xcdfea...`.

Source artifact: https://github.com/VenusProtocol/venus-protocol/blob/c88b6e4065d8b7ff041b12410a730e7098c5598a/deployments/bscmainnet/VBep20Delegate.json
Deployment commit: https://github.com/VenusProtocol/venus-protocol/commit/c88b6e4065d8b7ff041b12410a730e7098c5598a


## 2026-12-25 — pinned vBep20Delegate 0xb25b runtime verifier added

- Located the exact official BNB deployment artifact for `0xb25b57599ba969c4829699f7e4fc4076d14745e1` in Venus Protocol source commit `c88b6e4065d8b7ff041b12410a730e7098c5598a` (`deployments/bscmainnet/VBep20Delegate.json`).
- Added `indexer/live-verify-venus-b25b-delegate-runtime.mjs`. It fetches that pinned artifact, rebuilds its literal metadata source bundle with Solidity 0.8.25, and compares compiler output, artifact deployed bytecode, and live BNB runtime at a confirmed block.
- Added the verifier to the indexer workflow. PR-triggered run #1274 passed syntax checks, unit tests, and artifact comparison; as designed, all live read-only steps were skipped on the pull_request event. Therefore the new 0xb25b live runtime comparison has **not yet run** and remains pending a workflow_dispatch run.
- No deployment, transaction, authorization change, Production Worker/D1 change, or PR merge was performed.


## 2026-12-25 — vBep20Delegate 0xb25b exact source/runtime match

- Read-only live verification completed successfully in GitHub Actions push run #1278 (run ID `51678866342`) at BNB block `141297092` (latest observed `141297107`, 15-block confirmation offset).
- Target: `0xb25b57599ba969c4829699f7e4fc4076d14745e1`.
- Pinned official Venus artifact: `deployments/bscmainnet/VBep20Delegate.json` at source commit `c88b6e4065d8b7ff041b12410a730e7098c5598a`; contract `VBep20Delegate` in `contracts/Tokens/VTokens/VBep20Delegate.sol`.
- Rebuilt literal source bundle with Solidity `0.8.25+commit.b61c2a91`, optimizer 200 runs, Cancun EVM, IPFS metadata and literal content.
- Compiler output, official artifact deployed bytecode, and live runtime all match exactly: 24,362 bytes; Keccak-256 `0xaab709363fa4e81c6e96677d479748d87a0b9237b0c7e99646b6527b83f36b56`. No immutable references or link references.
- Result: source/artifact/runtime identity gate **PASS for this implementation address at this block**. This does not prove which markets currently delegate to it, their current flash-loan settings, project Executor authorization, liquidation eligibility, exact transaction gas, or net profitability. Other delegate generations and a same-block candidate snapshot remain open; overall live execution remains BLOCKED.
- No deployment, transaction, authorization change, Production Worker/D1 change, or PR merge was performed.

## 2026-12-25 — completed read-only market and compatibility refresh (workflow #1284)

- Workflow [#51679390014](https://github.com/Mdani20/bnb-flash-manager/actions/runs/51679390014) completed successfully. Syntax, unit tests, deployment-artifact comparison, all configured read-only checks, and both dedicated runtime verifiers passed.
- Per-market flash-loan configuration audit at BNB block **141297684** (latest observed 141297699; 15-block confirmation offset): **55 markets discovered**; **42** returned verified flash-loan enabled; **9** returned verified disabled; **3** had unreadable configuration; **1 (vBNB)** is standalone and unsupported by VIP-567. The enabled set includes vUSDC, vUSDT, vBUSD, vSXP, and vXVS. The 3 unreadable markets remain hard-blocked; do not infer enabled status.
- The audit directly observed the `0xb25b...` implementation on vSXP, with `isFlashLoanEnabled=true`, fee mantissa 0, protocol share mantissa 0, and a readable cash value at that audit block. This establishes that at least one market used that implementation in this snapshot; it does not generalize to every market using other delegates.
- The same workflow independently confirmed the BNB Core `executeFlashLoan` selector route and borrower-aware liquidation selector route. The dedicated Liquidator verifier matched the official immutable-linked v10.4.0 runtime at block **141297709**. The dedicated `0xb25b...` verifier matched the exact official source/compiler/artifact/live runtime at block **141297721**.
- BStockLiquidator remains **not actionable** for this project: no configured project caller/operator and no router allowlist were supplied; its scope is bStock collateral only. It is not a replacement for the project's generic Executor.
- **Snapshot limitation:** these read-only scripts pin their own block tags (market reads, flash-loan configuration, runtime fingerprints and dedicated runtime verifiers are not all at one identical block). This is a refreshed compatibility inventory, not the required single-block execution snapshot.
- The project's custom Executor remains undeployed, so its live `authorizedFlashLoan` and Liquidator borrower allowlist cannot be checked. No borrower eligibility, exact transaction gas, current swap route, or strictly positive net profit was established. Live execution remains **BLOCKED**.
- No transaction was built, signed or submitted; no deployment, authorization change, Production Worker/D1 mutation or PR merge occurred.

## 2026-12-25 — legacy vToken delegate interface classification

- The completed workflow #1288 refreshed the 55-market delegate map at BNB block **141297986** (runtime inventory) and the per-market flash-loan configuration at block **141297967**. The map includes three older implementation families in addition to the already verified `0xcdfea...`, `0xb25b...`, and `0x33d17...` families.
- **vCAN** (`0xebd0070237a0713e8d94fef1b728d3d993d290ef`) delegates to `0xf9f48874050264664bf3d383c7289a0a5bd98896` (20,804 bytes; runtime hash `0x076364b87cc0a9a7908dbf9e4fcf9ee6889ccd97f4ddd329b5b8d751db802761`). BscScan identifies the verified implementation as `VBep20Delegate`, Solidity `0.5.17`, and its published ABI does not expose the VIP-567 flash-loan configuration getters. Keep vCAN excluded from flash-loan candidates; runtime-to-source byte-for-byte reproduction remains outstanding. Evidence: https://bscscan.com/address/0xf9f48874050264664bf3d383c7289a0a5bd98896
- **vUST** (`0x78366446547d062f45b4c0f320cdaa6d710d87bb`) and **vLUNA** (`0xb91a659e88b51474767cd97ef3196a3e7cedd2c8`) both delegate to `0xa43845cc2c0f74dace13f4adebdcc178eba49980` (19,409 bytes; runtime hash `0x100986056b5e9d70e2552188adaf4c7b95cdef716c899c84296bc047de858d28`). Venus deployment artifacts at commit `d4c882e3f717f80f0abc9e31b4f91f26dcf47f70` expose the legacy VToken ABI but not the VIP-567 flash-loan configuration getters. Keep both markets excluded; do not treat unreadable configuration as enabled. Evidence: https://github.com/VenusProtocol/venus-protocol/blob/d4c882e3f717f80f0abc9e31b4f91f26dcf47f70/deployments/bscmainnet/vUST.json and https://github.com/VenusProtocol/venus-protocol/blob/d4c882e3f717f80f0abc9e31b4f91f26dcf47f70/deployments/bscmainnet/vLUNA.json
- The three unreadable getter results in the flash-loan audit correspond to vCAN, vUST and vLUNA; the implementation inventory explains the common cause as legacy interfaces without the VIP-567 getters. They remain fail-closed and are not included among the 42 verified-enabled markets.
- This is interface-level incompatibility classification, not a byte-for-byte source/compiler/runtime match for the legacy implementations. Keep exact source/runtime reproduction as a separate audit item; do not upgrade these markets' status on this evidence alone.

## 2026-12-25 — repeat read-only verification (workflow #1288)

- The follow-up live workflow [#51679645742](https://github.com/Mdani20/bnb-flash-manager/actions/runs/51679645742) completed successfully on commit `9dc6b0e`.
- Per-market flash-loan audit at BNB block **141297967** again discovered **55** markets: **42 enabled**, **9 disabled**, **3 unreadable**, and **1 standalone vBNB unsupported by VIP-567**. The classification is unchanged from workflow #1284.
- Same-run runtime inventory at block **141297986** again resolved the active BNB Core flash-loan selector `0x5544ed9c` to `0xac54a4d148690b7fda22b1d29c4439acbf668fb2` and the borrower-aware liquidation selector `0x0ef332ca` to `0x935905a58e91a406eead60cd9aabc7a64edae264`. Runtime fingerprints again showed `0xcdfea...`, `0xb25b...`, `0xf9f...`, `0xa438...`, and `0x33d17...` as the five delegate generations currently observed.
- Dedicated Liquidator immutable-linked runtime verification and dedicated `0xb25b...` source/compiler/artifact/live-runtime verification both passed again. This repeat reduces the risk of relying on a stale single snapshot but still does not make all component observations a single-block execution snapshot.
- No candidate was promoted to executable: custom Executor deployment and Venus authorization remain unverified; no exact custom-Executor transaction gas/simulation or positive net profit was established.


## 2026-12-25 — latest repeat verification (workflow #1292)

- Push workflow [#51679913308](https://github.com/Mdani20/bnb-flash-manager/actions/runs/51679913308) completed successfully on commit `d580c4d07fb718f0e7ee01b1b724ae66c06499bc`.
- Syntax checks passed; **212/212** Indexer tests passed; pinned artifact comparison passed; all configured live read-only BNB checks passed; the dedicated Liquidator immutable-linked verifier and `0xb25b...` official-source/compiler/live-runtime verifier both passed.
- The `0xb25b...` verifier independently rebuilt the pinned Venus source artifact and matched compiler output, official deployed bytecode, and live runtime at block **141298187** (latest observed 141298202; 15-block confirmation offset): **24,362 bytes**, Keccak-256 `0xaab709363fa4e81c6e96677d479748d87a0b9237b0c7e99646b6527b83f36b56`; no immutable or link references.
- This confirms exact source/runtime equivalence for that delegate at the recorded block. It does not establish a selected market's same-block configuration, custom Executor authorization, exact execution gas, or positive net profit. Overall live execution remains **BLOCKED**.
- No deployment, transaction, authorization change, Production Worker/D1 change, or PR merge was performed.


## 2026-12-25 — latest retry-enabled live verification (workflow #1296)

- Push workflow [#1296 / 51731985256](https://github.com/Mdani20/bnb-flash-manager/actions/runs/51731985256) completed successfully on commit `85bbb3dea5eeb8d993ef90dca2683253cef076bd`. The transient official-artifact HTTP 503 retry fix is now validated.
- Syntax checks, unit tests, pinned deployment-artifact comparison, all configured read-only BNB checks, dedicated Liquidator immutable-linked runtime verification, and the `0xb25b...` official-source/compiler/live-runtime verifier all passed.
- Latest per-market flash-loan audit in that run: 55 markets at block **141352554** (latest observed block **141352569**, 15-block confirmation offset): **42** verified enabled, **9** verified disabled, **3** configuration-unreadable, and **1** standalone vBNB unsupported by VIP-567. The three unreadable markets remain fail-closed; do not infer availability.
- Dedicated Liquidator immutable-linked runtime verifier matched the pinned official artifact and live runtime at block **141352565** (latest observed **141352580**). The `0xb25b...` delegate verifier matched pinned source/compiler/artifact/live runtime at block **141352574** (latest observed **141352589**).
- The workflow's runtime inventory explicitly states that its fingerprints do not prove source verification, project Executor authorization, liquidation eligibility, exact transaction gas, or profitability. The market audit and runtime verifiers still use separate pinned blocks; this is not yet a unified same-block execution snapshot.
- PR-triggered checks on the same head commit also passed: Venus indexer workflow #1297 / run `51731991145` and Venus Core executor contract workflow #180 / run `51731991168`.
- Overall execution gate remains **BLOCKED**: project Executor is undeployed; its Venus `authorizedFlashLoan` status and borrower-specific Liquidator allowlist remain unverified; no exact custom-Executor fork transaction, gas estimate, or strictly positive net profit after all costs is established.
- No deployment, transaction signing/broadcast, authorization change, Production Worker/D1 mutation, or PR merge occurred. PR #181 remains Draft and unmerged.


## 2026-12-25 — full live read-only retry run #1298

- Workflow [#1298 / 51732441794](https://github.com/Mdani20/bnb-flash-manager/actions/runs/51732441794) completed successfully on commit `dbbd3b65577efcb867fc76228dee0ca9f2ddc6f5`. All 14 substantive steps passed: syntax, unit tests, pinned artifact comparison, Unitroller, Liquidator, market/oracle reads, per-market flash-loan audit, BStock compatibility, runtime fingerprints, immutable-linked Liquidator verification and the `0xb25b...` delegate verifier.
- Per-market audit pinned at block **141353068**, latest observed block **141353083** (15-block confirmation offset), 55 markets: **42 enabled**, **9 disabled**, **3 unreadable**, **1 vBNB unsupported**. This repeats the earlier counts; it does not identify a borrower or prove a project Executor can use those markets.
- Unitroller route, Liquidator configuration and market/oracle checks were successful, but their logs show separate block tags (routes block 141353029, Liquidator block 141353030, market reads block 141353031, market audit block 141353068). These are not a common-block candidate snapshot.
- The BStock check still confirms authorization only for Venus's own BStockLiquidator address `0x5974badab6911a78ba15229045514c2c1bd42343`; operator probe remains not configured. This is not authorization for the project's Executor.
- The dedicated Liquidator linked-runtime check passed at block **141353085** (latest **141353100**); the `0xb25b...` verifier also passed later in the same workflow.
- **Next-stage blocker:** the current code's `screenBnbCoreCandidate` deliberately requires a concrete deployed project `executor`, an actual `executorCaller` that is verified as owner/enabled operator, and exact transaction calldata targeting that Executor. The repo still has no configured/deployed project Executor. Substituting the user's wallet, Venus Liquidator, or BStockLiquidator would be incorrect and unsafe. Therefore no exact candidate transaction, borrower-specific policy authorization for the project Executor, gas estimate, or net-profit result can honestly be produced yet.
- Safe next work is limited to pre-deployment borrower/market diagnostics and test hardening; the complete executable screen must remain fail-closed until a separately reviewed Executor is deployed and its address/authorization is explicitly verified. No deployment, transaction signing/broadcast, Production Worker/D1 mutation, or merge occurred. PR #181 remains Draft.
