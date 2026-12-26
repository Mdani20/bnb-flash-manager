# Guarded Venus Core Executor deployment entrypoint

This is a deployment mechanism only, not a deployment approval or a declaration that the executor is safe to use.

## Current status
- No Executor address is deployed or configured by this change.
- No transaction is submitted by CI; the script has not been run.
- The script does not call Venus authorization functions or configure profit recipient, operators, routers, or token allowlists.
- It is gated by BNB Chain ID `56` and `CONFIRM_DEPLOY_VENUS_EXECUTOR=true`; a broadcast additionally requires Foundry's explicit `--broadcast` flag.

## Mandatory pre-deployment gates
Do not broadcast until all are independently evidenced at one pinned BNB block:
1. Verify active Unitroller implementation and selector routing, FlashLoanFacet runtime hash and exact callback ABI.
2. Verify vToken and Liquidator implementations/runtime, including borrower-specific liquidation restrictions.
3. Review deployer ownership and an ownership-transfer plan.
4. Establish the exact Venus `authorizedFlashLoan` path. This must be checked for the deployed address before any execution.
5. Run exact deployed bytecode on a pinned current-block fork, including callback, liquidation, redemption, swap, premium repayment, residual-debt checks and transaction gas.
6. Require strictly positive net profit after gas, flash premium, swap fees, slippage and safety reserve. On-chain `minProfit` does not subtract gas.
7. Review profit recipient and every operator/router/token allowlist entry.

## Required environment variables
Set only in a controlled local environment; never commit values:
- `VENUS_UNITROLLER`: independently verified BNB Core Unitroller.
- `VENUS_LIQUIDATOR`: independently verified Liquidator whose `comptroller()` equals the Unitroller.
- `VENUS_EXECUTOR_DEPLOYER`: expected public address of the Foundry broadcast signer.
- `CONFIRM_DEPLOY_VENUS_EXECUTOR`: must be `true`.

The script reads no private key. Foundry's configured signer/keystore handles signing only if a broadcast is explicitly requested.

## Compile-only validation
```sh
forge build
forge test --no-match-path test/VenusCoreFlashExecutorFork.t.sol -vvv
```

## Broadcast syntax — DO NOT RUN until all gates pass and the user explicitly approves live deployment
```sh
CONFIRM_DEPLOY_VENUS_EXECUTOR=true forge script script/DeployVenusCoreFlashExecutor.s.sol:DeployVenusCoreFlashExecutor --rpc-url "$BSC_RPC_URL" --broadcast
```

After deployment, independently verify receipt and runtime bytecode. Venus authorization and restrictive configuration are separate reviewed operations; this script does not perform them.

## Latest read-only BNB verification — 2026-12-24

GitHub Actions workflow-dispatch run [51653693495](https://github.com/Mdani20/bnb-flash-manager/actions/runs/51653693495) completed successfully on this branch. All four live verification steps, syntax check, and unit tests passed. No transaction was built, signed, or submitted.

Observed evidence (the individual checks pinned nearby but not identical blocks):

- Unitroller route check: block `141273328`; `getAssetsIn` selector `0xabfceffc` routed to `0x935905a58e91a406eead60cd9aabc7a64edae264`.
- Liquidator check: block `141273330`; live proxy implementation resolved to `0xc8c6f55debb47f724761920b79dc3ab5399dbc62`; configured treasury share was `0.5e18` (50%).
- Market/oracle check: block `141273333`; 55 markets discovered, 51 listed and 4 unlisted. `executeFlashLoan` selector `0x5544ed9c` was routed to `0xac54a4d148690b7fda22b1d29c4439acbf668fb2`. This proves selector routing only, not source/runtime or callback ABI equivalence.
- BStockLiquidator check: block `141273432`; proxy implementation matched the documented address; Venus Core `authorizedFlashLoan` was true for the Venus BStockLiquidator proxy and the global flash-loan pause was false. The actual caller/operator probe was not configured and no router was supplied, so its project access remained **not actionable**.

These observations do **not** establish authorization for this project's custom Executor. No custom Executor address exists yet, and its own `authorizedFlashLoan` mapping entry cannot be verified until a deployed address is available. The BStockLiquidator authorization is specific to the Venus-owned BStockLiquidator and must not be transferred by inference to this project.

The next gates remain unchanged: match active deployed facet/vToken/Liquidator runtime and exact source/ABI; deploy only after independent review and explicit approval; then verify the exact custom Executor address authorization, caller/operator policy, borrower allowlist, and a pinned-fork transaction with exact gas and strictly positive net profit.


## Source-level ABI compatibility review — corrected version map, 2026-12-24

The Venus Protocol documentation's BNB Core version map distinguishes the installed FlashLoanFacet baseline from the later MarketFacet baseline. The source review is therefore split by component rather than attributing every interface to v10.4.0.

- **FlashLoanFacet and callback:** Venus documents the BNB Core FlashLoanFacet as using the `venus-protocol` source commit `46afc66b1dbd61a707d0a3492b3ec21bf90fc17a` (v10.3.0 baseline). At that commit, `executeFlashLoan(address payable,address payable,VToken[],uint256[],bytes)` matches the Executor's Unitroller call, and `IFlashLoanReceiver.executeOperation(VToken[],uint256[],uint256[],address,address,bytes)` matches its callback parameter order and `(bool,uint256[])` return shape. The facet checks `authorizedFlashLoan[msg.sender]`; because the Executor calls the Unitroller itself, the project Executor—not its owner wallet or receiver address—must be authorized.
- **Borrower-aware seize quote:** Venus v10.4.0 MarketFacet exposes `liquidateCalculateSeizeTokens(address borrower,address vTokenBorrowed,address vTokenCollateral,uint256 actualRepayAmount)`, matching the Executor's four-argument preflight interface. This is the later MarketFacet baseline installed by VIP-672.
- **Liquidator:** Venus v10.4.0 source exposes `liquidateBorrow(address,address,uint256,IVToken)`; its borrower restriction check uses the actual caller. The Executor's restriction/allowlist precheck matches the documented `liquidationRestricted` and `allowedLiquidatorsByAccount` behavior at source level.

Source references: Venus Protocol commit `46afc66b1dbd61a707d0a3492b3ec21bf90fc17a` for `FlashLoanFacet.sol` and `IFlashLoanReceiver.sol`; Venus Protocol `v10.4.0` for `MarketFacet.sol` and `Liquidator.sol`. Venus documentation explicitly warns that its published candidate FlashLoanFacet artifact is not proof of current routing/runtime and that the vToken delegate source has later accounting differences.

**Result: reviewed source-level ABI shapes are compatible. Runtime compatibility is still UNVERIFIED.** The live check at block 141273333 found selector `0x5544ed9c` routed to `0xac54a4d148690b7fda22b1d29c4439acbf668fb2`, but no runtime bytecode hash was captured for that facet, active vToken delegate(s), or Liquidator and compared to reproducible builds from the exact deployed source revision. The Venus documentation also warns that the candidate FlashLoanFacet address `0x7F00af2f30a55e79311392C98fBBfA629D19b3A5` is candidate-build evidence, not proof of current routing. The prior live checks were at nearby but different blocks, not one common pinned block. No project Executor address exists, so its `authorizedFlashLoan` entry remains untestable before deployment. Do not deploy or broadcast on the strength of this source-level review alone.


## Latest pinned-block runtime fingerprint capture — workflow run #1210, 2026-12-25

GitHub Actions workflow-dispatch run [#1210 / 51672389271](https://github.com/Mdani20/bnb-flash-manager/actions/runs/51672389271) completed successfully on commit `541cca5773fead9137d56aa0894ae7f703bf668f`. All ten steps passed: syntax, unit tests, four prior read-only Venus checks, and the new runtime fingerprint check. No transaction was built, signed, broadcast, or submitted.

The runtime fingerprint step selected block **141290840** (latest observed 141290855, 15-block offset). It captured:

- Unitroller proxy, current Diamond implementation and runtime fingerprints.
- Current `executeFlashLoan` route to FlashLoanFacet `0xac54a4d148690b7fda22b1d29c4439acbf668fb2`; runtime: **6,752 bytes**, Keccak-256 recorded by the workflow.
- Liquidator proxy and EIP-1967 implementation fingerprints.
- Five unique active VBep20 delegate implementation fingerprints, plus standalone VBNB (19,906 bytes; hash `0xb1eaf7409bc426bbf3ef1b3fdd13f4da5f7206b8242872d908c58b9934f38b5f`).

Five delegate runtime fingerprints captured at the same block:

| Runtime address | Bytes | Keccak-256 |
| --- | ---: | --- |
| `0xcdfea50f7ceccb24fe804657db8e6c93b689941e` | 24,250 | `0x07be7d50696863d816c35478f99af270669c02c9c76be536a19682b4f02d3192` |
| `0xb25b57599ba969c4829699f7e4fc4076d14745e1` | 24,362 | `0xaab709363fa4e81c6e96677d479748d87a0b9237b0c7e99646b6527b83f36b56` |
| `0xf9f48874050264664bf3d383c7289a0a5bd98896` | 20,804 | `0x076364b87cc0a9a7908dbf9e4fcf9ee6889ccd97f4ddd329b5b8d751db802761` |
| `0xa43845cc2c0f74dace13f4adebdcc178eba49980` | 19,409 | `0x100986056b5e9d70e2552188adaf4c7b95cdef716c899c84296bc047de858d28` |
| `0x33d17f1e6107cd4d711b56eb0094bf39a471a8b5` | 23,926 | `0x34d1e67133c52d7f3d088f7ea0a7b839335e902ea70ccd88e3f2989dd236a5af` |

**Separate unresolved market-read issue:** the Market/Oracle check completed with status `verified_market_reads`, but several per-market flash-loan configuration reads did not decode or reverted. VBNB returned malformed ABI data for the queried configuration selectors; several other markets reverted with empty data. These are not successful configuration proofs and must not be interpreted as flash-loan eligibility. The market/oracle report also warns that discovery/listing metadata and raw oracle values do not independently establish liquidation eligibility or executable prices.

**Authorization distinction:** the BStockLiquidator check reported `authorizedFlashLoan=true` for Venus's own BStockLiquidator proxy at its own check block. This is not authorization for the project's custom Executor. No project Executor address exists, so its authorization mapping entry remains unverified.

**Current result: runtime fingerprints captured; source/runtime equivalence and deployment readiness remain BLOCKED.** The hashes have not yet been compared against reproducible builds from exact Venus source revisions and compiler settings. Exact deployed callback ABI, unresolved market configuration reads, custom Executor authorization, transaction-level gas, and positive net profit remain unproven. Do not deploy or broadcast.

The workflow uses read-only RPC methods only for the live verification. It never signs or submits a transaction.


## Per-market flash-loan configuration audit — added 2026-12-25

Added `indexer/live-verify-venus-flashloan-markets.mjs` and wired it into the manual `workflow_dispatch` path of `.github/workflows/venus-indexer-tests.yml`.

The audit selects one BNB block (latest minus 15), discovers Core markets directly from Unitroller `getAllMarkets()`, resolves each ERC-20 vToken's `implementation()` and runtime fingerprint, then reads `isFlashLoanEnabled()`, `flashLoanFeeMantissa()`, `flashLoanProtocolShareMantissa()`, and `getCash()` at that same block. VBNB is classified separately as excluded by VIP-567. Getter reverts or malformed data are explicitly classified as unreadable, not silently treated as disabled or enabled.

CI run [#1216 / 51672921482](https://github.com/Mdani20/bnb-flash-manager/actions/runs/51672921482) passed syntax and unit tests after this addition. Its live read-only steps were skipped because the run was triggered by push. The new per-market live audit has therefore **not yet run**; its output is pending a manual workflow dispatch. The script performs read-only RPC calls only and does not sign or submit transactions.


## Live per-market flash-loan configuration audit — workflow run #1219, 2026-12-25

Manual workflow-dispatch run [#1219 / 51673319284](https://github.com/Mdani20/bnb-flash-manager/actions/runs/51673319284) completed successfully. Syntax, unit tests, Unitroller, Liquidator, market/oracle, per-market flash-loan audit, BStockLiquidator and runtime fingerprint steps all passed. The audit selected BNB block **141291810** (latest observed 141291825; 15-block confirmation offset) and discovered all **55** Core markets.

Per-market configuration classification:

| Classification | Markets |
| --- | ---: |
| verified_flashloan_enabled | 42 |
| verified_flashloan_disabled | 9 |
| blocked_config_unreadable | 3 |
| not_supported_by_vip567 (VBNB) | 1 |
| **Total** | **55** |

The three unreadable markets are **vCAN** (0xebd0070237a0713e8d94fef1b728d3d993d290ef), **vUST** (0x78366446547d062f45b4c0f320cdaa6d710d87bb) and **vLUNA** (0xb91a659e88b51474767cd97ef3196a3e7cedd2c8). Their flash-loan enablement/fee getters reverted with empty data across configured RPC endpoints; they remain blocked, not presumed disabled or enabled. The nine disabled markets are listed in the machine-readable workflow output. VBNB is separately excluded under VIP-567.

This proves only that the market-level getters were readable and reported enabled for 42 markets at the pinned block. It does **not** prove global pause state, initiator allowlisting, project Executor authorization, sufficient available liquidity for a specific amount, borrower liquidation eligibility, exact transaction gas, or positive net profit. The BStockLiquidator result in this run remains specific to Venus's own bStock backstop and is not project Executor authorization. Runtime fingerprints remain unmatched to reproducible source builds.

The workflow is read-only: it uses RPC reads only and does not sign, build, or submit a transaction. PR remains Draft and unmerged; no deployment or Production changes occurred.


## Official Venus deployment-artifact comparison — 2026-12-25

Added `indexer/live-verify-venus-source-artifacts.mjs` and its comparison helper/tests. The CI step downloads deployment JSON from immutable Venus Protocol commits and compares the committed `deployedBytecode` runtime against the pinned live fingerprints from BNB block **141290840**. It records compiler metadata (compiler version, optimizer, EVM version and metadata settings). This is an artifact-to-runtime comparison, not an independent clean rebuild from Solidity source.

### Results

| Component | Official artifact revision | Live address / bytes | Runtime comparison |
|---|---|---:|---|
| FlashLoanFacet | v10.3.0 source commit `46afc66b1dbd61a707d0a3492b3ec21bf90fc17a` | `0xac54a4d148690b7fda22b1d29c4439acbf668fb2` / 6,752 | **Exact match** |
| VBep20Delegate | v10.3.0 source commit `46afc66b1dbd61a707d0a3492b3ec21bf90fc17a` | `0xcdfea50f7ceccb24fe804657db8e6c93b689941e` / 24,250 | **Exact match** |
| Liquidator implementation | v10.4.0 commit `d3de3bea5474df67d2d60eab29da0a08095857d4` | `0xc8c6f55debb47f724761920b79dc3ab5399dbc62` / 12,296 | **Mismatch — blocked** |
| MarketFacet | v10.4.0 commit `d3de3bea5474df67d2d60eab29da0a08095857d4` | expected `0x935905a58e91a406eead60cd9aabc7a64edae264` / 14,782 | Awaiting live runtime hash |

Exact matches:
- FlashLoanFacet artifact Keccak-256 and live Keccak-256: `0xfa1ba4d8d62547054962f39095223e55f949f519b816422c8e393491153f799e`.
- VBep20Delegate artifact Keccak-256 and live Keccak-256: `0x07be7d50696863d816c35478f99af270669c02c9c76be536a19682b4f02d3192`.

Liquidator discrepancy:
- Official v10.4.0 artifact at the same implementation address and byte length has Keccak-256 `0x4ba7893bf289cb8406b83d7b0d95352547bc972f98c113144664986ef6902a85`.
- Live runtime at block 141290840 has Keccak-256 `0x92091205e60f563f6e6d670e1a91307002d56e7f9895b41998f5f01b035244c8`.
- Matching address and byte length do not override the hash mismatch. The exact deployed Liquidator source/artifact revision must be identified before treating it as source-verified.

The runtime fingerprint script was also extended to resolve and fingerprint the live MarketFacet route for `liquidateCalculateSeizeTokens(address,address,address,uint256)` at the same pinned block. A new manual workflow dispatch is required to capture that live hash and compare it with the v10.4.0 artifact.

### Gate status

- FlashLoanFacet runtime ↔ official artifact: **PASS** for the captured block.
- One active VBep20Delegate runtime ↔ official artifact: **PASS** for the captured block.
- Liquidator runtime ↔ selected official artifact: **BLOCKED** due hash mismatch.
- MarketFacet runtime ↔ official artifact: **PENDING** live fingerprint.
- Four other active vToken delegate implementations remain unmatched to exact official artifacts/source revisions.
- No clean source rebuild has been performed yet; artifact metadata records Solidity `0.8.25+commit.b61c2a91`, optimizer enabled with 200 runs, EVM `cancun`, and IPFS metadata settings for the compared v10.3/v10.4 artifacts.
- Project Executor deployment/authorization, exact fork transaction gas and positive net profit remain unverified.

This work is read-only. No deployment, transaction signing/broadcast, Production Worker/D1 mutation, or PR merge occurred.


### Delegate implementation compatibility cross-check

The manual per-market audit at block **141291810** can be grouped by the active delegate implementation:

| Active implementation | Markets | Flash-loan getter result | Source/compatibility evidence |
|---|---:|---|---|
| `0xcdfea50f7ceccb24fe804657db8e6c93b689941e` | 33 enabled + 9 disabled | Readable | Exact runtime match to official v10.3.0 artifact at block 141290840 |
| `0xb25b57599ba969c4829699f7e4fc4076d14745e1` | 8 enabled | Readable | BscScan marks source as Exact Match; Solidity 0.8.25, optimizer 200, Cancun. Venus docs caution that this source differs from the v10.3.0 candidate artifact in flash-loan interest-accrual/accounting changes. Use its own verified source, not the generic v10.3.0 artifact. |
| `0x33d17f1e6107cd4d711b56eb0094bf39a471a8b5` | 1 enabled | Readable | BscScan marks source as Exact Match; Solidity 0.8.25, optimizer 200, Cancun. The historical repository artifact is not a matching runtime artifact, so retain the explorer-verified source as the reference until a matching official Git artifact/rebuild is found. |
| `0xf9f48874050264664bf3d383c7289a0a5bd98896` | 1 unreadable (vCAN) | Getter read error | BscScan lists verified legacy VBep20Delegate source compiled with Solidity 0.5.17; its published ABI has no flash-loan functions. Do not treat this market as flash-loan compatible. |
| `0xa43845cc2c0f74dace13f4adebdcc178eba49980` | 2 unreadable (vUST, vLUNA) | Getter read error | Exact source revision/runtime equivalence remains unresolved. |

The per-market report therefore shows that the **42 enabled markets** are on the three delegate implementations with readable flash-loan configuration (33 + 8 + 1). The nine disabled markets are all on `0xcdfea...`; the three unreadable markets remain blocked. This does not imply all 42 markets are suitable for a given trade: cash, fee, global pause, initiator authorization, liquidation constraints, route output and net profit must still be checked for each transaction.

Explorer evidence is supporting source-verification context, not a substitute for the project's own reproducible build and pinned-block checks. In particular, Venus's version map explicitly warns that the `0xb25b...` candidate source differs from the v10.3.0 source in flash-loan accounting. See the official Venus version map and BscScan source records before selecting a market ABI.


## CI validation of the artifact comparator and MarketFacet probe — 2026-12-25

- Indexer workflow run [#1231 / 51674592186](https://github.com/Mdani20/bnb-flash-manager/actions/runs/51674592186) completed successfully on code commit `b079f3429975626f11d93e0d135e0226ae433159`: syntax check passed, **208/208 unit tests passed**, and the official Venus artifact comparison step completed.
- The artifact report classified 2 exact runtime matches (FlashLoanFacet and `0xcdfea...` VBep20Delegate), 1 mismatch (Liquidator implementation), and 1 awaiting live fingerprint (MarketFacet).
- Contract workflow run [#147 / 51674592086](https://github.com/Mdani20/bnb-flash-manager/actions/runs/51674592086) completed successfully: Foundry contract and deployment-script compilation passed, followed by mock-based executor tests.
- Both runs were triggered by pull_request. Therefore the live read-only RPC steps, including the newly added MarketFacet route fingerprint, were skipped by design. A manual `workflow_dispatch` is still required on the current PR head to capture the latest pinned-block runtime report.

The PR head was subsequently updated only with documentation; no Solidity or runtime-verifier code changed after the successful CI runs. PR #181 remains Draft and unmerged.


## Manual workflow #1234 — completed live verification, 2026-12-25

GitHub Actions run [#1234 / 51675349297](https://github.com/Mdani20/bnb-flash-manager/actions/runs/51675349297) completed with **success**. All workflow steps passed: syntax, unit tests, official-artifact comparison, Unitroller, Liquidator, market/oracle, per-market flash-loan audit, BStock compatibility, and live runtime fingerprints.

### MarketFacet is now an exact runtime match

At BNB block **141293818** (latest observed 141293833, 15-block confirmation offset):
- Live Unitroller route for `liquidateCalculateSeizeTokens(address,address,address,uint256)` resolves to `0x935905a58e91a406eead60cd9aabc7a64edae264`.
- Live MarketFacet runtime: 14,782 bytes; Keccak-256 `0x11bd23d4ebcd22bab0a38230f6d1b5dca2ab895d8eb714ea8bd5153547f5e04d`.
- Official Venus v10.4.0 deployment artifact at commit `d3de3bea5474df67d2d60eab29da0a08095857d4` has the same address, byte length, and Keccak-256.

The artifact comparator was updated to pin block **141293818** and include this MarketFacet hash. Its next CI run should now classify MarketFacet as `artifact_runtime_match` rather than `awaiting_live_fingerprint`.

### Per-market audit at block 141293799

The fresh run discovered 55 markets:
- **42** `verified_flashloan_enabled`
- **9** `verified_flashloan_disabled`
- **3** `blocked_config_unreadable`
- **1** `not_supported_by_vip567` (vBNB)

These are market-level configuration readings only. They do not prove that a specific amount is available as cash, that a borrower can be liquidated, that the project Executor is authorized, or that a transaction will be profitable.

### Important remaining blockers

1. Liquidator implementation at `0xc8c6f55debb47f724761920b79dc3ab5399dbc62` is **not yet runtime-verified**. The selected official v10.4.0 artifact has the same implementation address and byte length, but its raw deployedBytecode hash differs. The pinned source declares four Solidity immutable values (`vBnb`, `comptroller`, `vaiController`, `wBNB`), so the raw artifact must first be rebuilt/linked using compiler immutable-reference offsets and the verified deployed values. Until that is done, classify this as `artifact_runtime_immutable_linking_required`, not as a confirmed source mismatch or a verified match.
2. Four other delegate implementations still need exact source/runtime compatibility evidence; the older `0xb25b...` source requires its own flash-loan accounting review.
3. BStockLiquidator's Core authorization result applies only to Venus's own bStock-specific contract (`0x5974badab6911a78ba15229045514c2c1bd42343`), not this project's custom Executor. Its owner/operator probe and router readiness were not configured, so BStock itself was not actionable.
4. The project Executor is not deployed; therefore its Venus `authorizedFlashLoan` status and Liquidator borrower allowlist entry cannot be checked.
5. Exact current-block fork transaction gas and positive net profit after all fees, slippage, premium and gas remain unproven.

The source-artifact comparison remains a deployedBytecode artifact-to-live-runtime comparison, not a clean independent Solidity rebuild. No deployment, transaction signing/broadcast, Production Worker/D1 mutation, or PR merge occurred. PR #181 remains Draft.


### Follow-up comparator CI — verified

The updated pinned comparator ran in indexer workflow [#1236 / 51675623985](https://github.com/Mdani20/bnb-flash-manager/actions/runs/51675623985) and completed successfully:
- Syntax checks passed.
- **208/208** unit tests passed.
- Artifact comparison reported **3 exact matches and 1 mismatch**:
  - Exact: FlashLoanFacet, VBep20Delegate `0xcdfea...`, MarketFacet.
  - Mismatch: Liquidator implementation only.
- Live RPC checks were skipped in this pull_request-triggered run by design; the manual live checks were completed successfully in run #1234.

The comparator's limitations text was corrected so it no longer says the MarketFacet fingerprint is pending. The Liquidator raw-artifact hash difference is now treated as **unresolved immutable linking**, not a proven source/runtime mismatch. The source declares four immutable values, and the deployment artifact records constructor arguments for Unitroller, vBNB and WBNB; the immutable slot offsets and the deployed `vaiController` value still need to be obtained and applied before a meaningful byte-for-byte comparison.


### Immutable-aware Liquidator comparison — 2026-12-25

The pinned Venus v10.4.0 `Liquidator.sol` source declares four immutable state variables: `vBnb`, `comptroller`, `vaiController`, and `wBNB`. Its deployment artifact records constructor arguments for the Unitroller, vBNB and WBNB addresses. A raw compiler artifact hash therefore cannot be treated as a definitive deployed-runtime comparison until Solidity `immutableReferences` are recovered from the compiler output and patched with the verified deployed values (including the implementation's `vaiController()` immutable getter). The comparator now reports `artifact_runtime_immutable_linking_required` for this case. This remains fail-closed: it is neither a runtime match nor proof of a source mismatch. A compiler-reproducible, immutable-linked comparison is still required.


### Liquidator immutable-linked runtime verification — successful

The dedicated read-only verifier completed successfully in indexer workflow [run #51677058857](https://github.com/Mdani20/bnb-flash-manager/actions/runs/51677058857), at BNB block **141295314** (15-block confirmation offset; latest observed block 141295329).

- Recompiled the pinned Venus v10.4.0 deployment metadata using Solidity **0.8.25+commit.b61c2a91**, optimizer enabled with 200 runs, EVM target Cancun, IPFS metadata hash and literal source content.
- Compiler output identified 29 immutable reference locations across four immutable declarations.
- Read the live immutable getter values at the same pinned block:
  - `comptroller`: `0xfd36e2c2a6789db23113685031d7f16329158384`
  - `vBnb`: `0xa07c5b74c9b40447a954e1466938b865b6bbea36`
  - `vaiController`: `0x004065d34c6b18ce4370ced1cebde94865dbfafe`
  - `wBNB`: `0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c`
- The artifact's three constructor arguments matched the live `comptroller`, `vBnb` and `wBNB` values.
- The compiler artifact matched the pinned deployment artifact, and the linked runtime matched the live implementation byte-for-byte:
  - Code length: **12,296 bytes**
  - Linked and live Keccak-256: `0x92091205e60f563f6e6d670e1a91307002d56e7f9895b41998f5f01b035244c8`
  - Final status: `liquidator_immutable_linked_runtime_match`

This supersedes the earlier raw-hash mismatch and the intermediate `artifact_runtime_immutable_linking_required` interpretation. The general artifact comparator intentionally reports the raw unlinked immutable case as requiring linking; the dedicated live verifier now performs that linking and proves exact runtime equivalence.

This establishes the selected official Liquidator artifact/source build as byte-for-byte equivalent to the live implementation after immutable linking at the pinned block. It does **not** establish authorization of the project's custom Executor, borrower allowlisting, current liquidation eligibility, exact transaction gas, or net profitability. Those remain separate hard gates.


### Final retry-enabled CI — successful

- Indexer push workflow [run #51677187266](https://github.com/Mdani20/bnb-flash-manager/actions/runs/51677187266) completed successfully after adding bounded retries for transient raw GitHub HTTP 503/429/5xx responses.
- Syntax checks and **212/212 unit tests** passed; pinned artifact comparison passed.
- The immutable-linked Liquidator verification again returned `liquidator_immutable_linked_runtime_match` at BNB block **141295448**, with 12,296 bytes and the same exact live/linked Keccak hash `0x92091205e60f563f6e6d670e1a91307002d56e7f9895b41998f5f01b035244c8`.
- Contract workflow [run #51677154884](https://github.com/Mdani20/bnb-flash-manager/actions/runs/51677154884) completed successfully: Foundry compile and mock-based Executor tests passed.


## 2026-12-25 VIP-567 vToken delegate source/runtime match

- The active delegate implementation `0x33d17f1e6107cd4d711b56eb0094bf39a471a8b5` now has an exact deployed-runtime match to the official Venus `VBep20Delegate` artifact at source commit `648e794cf1b422650d11c4d0c947ba2aaf1f290d`.
- Read-only runtime fingerprint recorded at block **141290840**: **23,926 bytes**, Keccak-256 `0x34d1e67133c52d7f3d088f7ea0a7b839335e902ea70ccd88e3f2989dd236a5af`.
- Artifact metadata: Solidity `0.8.25+commit.b61c2a91`, optimizer enabled with 200 runs, EVM Cancun, IPFS metadata hash, literal source content. The artifact ABI includes flash-loan fee/configuration, debt-position, transfer-in/out and liquidation functions.
- CI verification: push workflow [#1264 / 51677577082](https://github.com/Mdani20/bnb-flash-manager/actions/runs/51677577082) completed successfully; syntax, unit tests, artifact comparison and immutable-linked Liquidator verification passed. The new `VBep20Delegate_VIP567` result is `artifact_runtime_match` with address, byte length and Keccak all matching.
- Venus's VIP-567 announcement identifies this delegate as the new VBep20 implementation and states that flash loans were enabled across markets except vBNB. This historical governance statement does not replace current per-market config reads.

This closes the source/runtime gate for this one delegate generation only. The older `0xb25b...` implementation and legacy/unreadable delegate generations remain separately unresolved. It does not prove a specific market's current flash-loan flag, liquidity, pause/whitelist status, custom Executor authorization, liquidation eligibility, gas, or net profitability. Overall live execution remains **BLOCKED**.
