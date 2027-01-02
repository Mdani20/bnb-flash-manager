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

## 2026-12-26 checkpoint-backed refresh and access verification

Two independent read-only workflows completed successfully on PR head `badf52cda1b0c6484805305f20ecef3059fc383f`:

- Candidate refresh [run #51899002489](https://github.com/Mdani20/bnb-flash-manager/actions/runs/51899002489), artifact `17893605408`.
- Preview-D1 access verification [run #51899002417](https://github.com/Mdani20/bnb-flash-manager/actions/runs/51899002417), artifact `17892992883`.

Both restored the existing historical checkpoint and preferred candidates discovered from completed chunks. They are separate candidate populations and must not be added together:

- Historical-checkpoint refresh at block **141539368**: 23/23 scanned, zero scan errors, 23 reported shortfalls, **19 reconciled** and 4 rejected as unreconciled; 19 reconciled candidates received deep pair/DEX screening.
- Preview-D1 recheck at block **141539370**: 20/20 scanned, zero scan errors, 20 reported shortfalls, **16 reconciled** and 4 rejected as unreconciled. All 20 addresses overlap the checkpoint refresh population; the checkpoint refresh adds three further candidates.
- The Preview-D1 run recorded 4,751 successful RPC fallback events, 4,761 endpoint errors and 10 call reverts. These were handled without scan errors; they do not establish endpoint health or eliminate the need for provider monitoring.
- The read-only BStockLiquidator check again matched its documented implementation address and bytecode fingerprint. This is Venus's own bStock-specific, owner/operator-gated backstop, not project Executor authorization.

### Deep-screen economic gate

The 19 checkpoint-backed deep screens evaluated **74 debt/collateral pairs**: 69 pair-and-DEX quote checks completed, 4 pairs were blocked, and 1 pair check failed. Thirteen pairs had the forced-liquidation market flag; 46 had flash-loan markets enabled.

Thirteen pair estimates were positive after subtracting only the **21,000-gas intrinsic floor**. The best forced-liquidation-flagged pair was:

- Borrower: `0xf37a8fad82771ee2c27b698163646cb99e228ca9`
- Debt market: vUSDT `0xfd5840cd36d94d7229439859c0112a4185bc0255`
- Collateral market: vBUSD `0x95c78222b3d6e262426483d42cfa53685a67ab9d`
- Preliminary margin after flash fee: approximately **$0.004419**
- Margin after the intrinsic gas floor: approximately **$0.003936**
- Maximum gas affordable at the screening assumptions: **192,025 units**

This remains **not actionable**. The exact Executor address is not configured, its Venus authorization is not verified, and exact transaction gas/fork execution has not been measured for this candidate. The affordable-gas ceiling is a screening bound, not an actual gas estimate. The two positive after-floor pairs previously found for `0x5d11...` remain materially smaller (approximately $0.000490 and $0.000147).

The Preview-D1 report also contains many reconciled accounts with extremely small oracle-valued positions. Reconciliation means the aggregate shortfall is consistent with the positions; it does not imply economically meaningful repay size or profitable liquidation.

## 2026-12-26 historical backfill checkpoint evidence

The latest inspected historical backfill artifact is [run #51848672617](https://github.com/Mdani20/bnb-flash-manager/actions/runs/51848672617), artifact `17873210906`:

- Pinned BNB block: **141436007**; verified Core market manifest: **55/55**.
- Existing checkpoint: **5,810 complete chunks**, **53,092 logs**, **18,821 candidate occurrences**, and **6,592 unique candidate accounts**.
- The run completed 376 additional chunks using 500 total RPC requests (14 preflight, 486 backfill).
- Measured provider diagnostic selected a **50,000-block** range at the first market deployment boundary. A separate NodeReal probe [#51841936413](https://github.com/Mdani20/bnb-flash-manager/actions/runs/51841936413) had independently succeeded for historical code and log spans up to 2,000 blocks.
- Coverage remains **incomplete**: 21,092,275 market-blocks covered out of 5,765,595,106 possible (about **0.3658%**); **0/55 markets are historically complete**.
- Stop reason: `rpc_request_budget`. The checkpoint and pinned manifest are retained; no reset was performed.

A successful bounded provider probe and a growing checkpoint are not proof of complete historical event coverage. Continue from this checkpoint, measure real throughput and provider limits, and retain all integrity checks.

## Artifact-source 503 resilience

The pull-request indexer check initially failed after 253/253 unit tests passed because raw GitHub returned HTTP 503 for the pinned Liquidator artifact. Re-running only the failed GitHub Actions job succeeded, including the official artifact comparison. A further bounded fallback was added on the PR branch: after retries against the raw URL, the loader retrieves the same full pinned commit/path through the GitHub Contents API and decodes the returned base64 content. It does not change the pinned source revision or weaken runtime/hash checks; failure of both sources remains fail-closed. Dedicated unit tests cover raw success, transient-503 fallback, invalid pins/paths, unavailable sources and malformed API payloads.

## Safety and scope — 2026-12-26

No liquidation is currently classified as profitable or executable. No project Executor address or live Venus authorization is configured. No transaction was built, signed or broadcast. PR #181 remains Draft and unmerged; no Production Worker/D1 mutation or contract deployment occurred.

## 2026-12-27 fork-job gating diagnosis and current release gate

The PR-triggered run for head `1e34d3348a64d0beca722752061fb4ef3ef4a719` completed the read-only verification jobs successfully. Its `fork-best-pinned-candidate` job was **skipped by design**, not because a fork test failed:

- The source workflow `.github/workflows/bstock-liquidator-compatibility.yml` defines the fork job condition as `github.event_name == 'push' && needs.verify.result == 'success'`.
- The observed run was triggered by `pull_request`; therefore the condition evaluates false and GitHub skips the fork job.
- This preserves the separation between PR validation and RPC-intensive fork simulation. Do not remove the event guard merely to make a PR run launch a fork.
- The separate `.github/workflows/venus-candidate-readonly-refresh.yml` fork job depends on a successful checkpoint-backed refresh and a generated exact-candidate manifest. It also requires the archive RPC secret at runtime. No dispatch action was available in the connected GitHub operations for this session, so no manual dispatch was attempted.

The same live-verification artifact (run `52123917350`) confirms the release gate remains closed: `EXECUTOR_ADDRESS` is unset, project-Executor authorization is `not_verified_without_project_executor_address`, and exact transaction gas is unavailable. A verified Venus protocol permission for an individual pair does not satisfy the separate project-Executor authorization gate.

The report also shows why the positive-looking screening margin is not a profit verdict: the recorded gas floor is only the 21,000-unit intrinsic minimum, while the actual Executor transaction has not been measured. No candidate is promoted to actionable status.

### Next safe actions

1. Preserve the push-only fork gate; use a deliberate workflow dispatch only when the exact manifest, archive RPC availability and candidate economics justify it.
2. Continue the existing checkpointed backfill without refreshing the manifest. The last inspected historical artifact remains incomplete; no new coverage is claimed.
3. Continue read-only candidate discovery and screen only event-derived accounts when the checkpoint is available.
4. Keep execution blocked until the project Executor address, exact Venus caller authorization, full fork receipt/gas and strictly positive conservative net profit are all evidenced.

No code path was weakened. No PR merge, deployment, authorization change, transaction signing/broadcast, Production Worker/D1 mutation, Preview mutation or checkpoint reset occurred. PR #181 remains Draft and unmerged.

## 2026-12-27 authoritative historical Backfill artifact reconciliation

The previously noted coverage discrepancy is resolved by inspecting the full ZIP artifacts from runs `51848672617` and `52083270483`, including each run's `latest-report.json` and `checkpoint.json`. Both artifacts use the exact same chain ID (56), pinned/safe block (`141436007`), and manifest fingerprint. Run `52083270483` is the later checkpoint continuation and supersedes the earlier snapshot; the two percentages are not competing measurements of the same checkpoint state.

| Evidence | Run 51848672617 (earlier) | Run 52083270483 (later) |
|---|---:|---:|
| Complete chunks in checkpoint | 5,810 | 25,250 |
| Indexed market-blocks | 21,092,275 | 993,092,275 |
| Total market-blocks (55 markets) | 5,765,595,106 | 5,765,595,106 |
| Weighted coverage | 0.3658299727% | **17.2244539678%** |
| Logs indexed | 53,092 | 8,082,216 |
| Unique candidate accounts (checkpoint dedup) | 6,592 (earlier report) | 137,207 |
| Stop reason | rpc_request_budget | chunk_budget |

The later run completed 1,800 additional chunks in that execution, used 1,926 total RPC requests (16 preflight + 1,910 backfill), and stopped at its configured 1,800-chunk budget. Its checkpoint contains 25,250 completed chunks across the same 55-market manifest. Coverage remains incomplete (`coverageComplete=false`); no market is certified fully backfilled. The 17.2244539678% value is the authoritative latest inspected coverage, not completion.

The later artifact's checkpoint was independently counted: 55 market entries, 25,250 completed chunks, 8,082,216 logs and 137,207 distinct candidate addresses after deduplication. No checkpoint reset or manifest refresh occurred. The earlier 0.3658299727% figure remains valid only for the earlier run-51848672617 checkpoint and must not be presented as the latest coverage.

### Continuation constraints

- Resume only from the latest same-fingerprint checkpoint; retain pinned block `141436007` until a deliberate, separately reviewed new coverage epoch is justified.
- Keep `refresh_manifest=false`, bounded RPC/chunk budgets and the existing concurrency guard.
- Do not launch a second Backfill concurrently. The connected GitHub toolset in this session exposes no workflow-dispatch action; therefore no dispatch was attempted and no new Backfill run is claimed.
- This is a documentation-only reconciliation. No workflow configuration, checkpoint, D1, Worker, Production, Preview or on-chain state was changed.

## 2026-12-27 latest checkpoint continuation and live candidate evidence

### Historical Backfill — run `52128701616`

The bounded checkpoint-resume run completed successfully. Its full artifact (`17984640464`) was inspected, including `latest-report.json`, `manifest.json`, `checkpoint.json`, and `rpc-range-diagnostic.json`.

- Chain ID 56; pinned/safe block `141436007`; verified manifest still contains all 55 Core markets and the same manifest fingerprint as the prior checkpoint.
- Cache restore, archive RPC validation, manifest validation, and 2,000-block+ range diagnostic all succeeded. Selected provider index 0 accepted a 50,000-block probe; this is a range-acceptance probe, not proof of full archive coverage.
- Exactly 1,800 chunks completed; 1,926 RPC calls total (16 preflight + 1,910 backfill); stop reason `chunk_budget`; the run completed normally and saved the resumable checkpoint.
- Latest checkpoint: 27,050 completed chunks across 55 markets; 8,211,452 indexed logs; 140,699 distinct candidate addresses after deduplication.
- Weighted indexed coverage is `1,083,092,275 / 5,765,595,106 = 18.7854376710%`. This is the latest authoritative coverage and supersedes the earlier 17.2244539678% snapshot. Coverage is still incomplete and **0/55 markets are complete**.
- Checkpoint next-market cursor is 42. The next run must restore this exact checkpoint and preserve the same manifest fingerprint and pinned block; no reset or manifest refresh is permitted.

### Live candidate scan — run `52128291883`

The live scan completed at latest block `141814292`, evaluated at confirmed block `141814277` (15-block confirmation offset). Artifact `17983847531` was downloaded and inspected.

- 20 unique accounts scanned; 19 with debt; 20 reported shortfall; 16 reconciled for deep screening; 0 scan errors.
- RPC fallback succeeded 4,453 times; 4,460 endpoint errors were recorded across providers and 10 call reverts. The successful report is not evidence that every provider was healthy.
- 69 debt/collateral pair checks: 65 verified DEX quotes; 35 official Venus permission checks allowed and 33 denied; 43 pairs had flash-loan market enabled with sufficient cash.
- 14 pairs remained positive after only the 21,000-gas intrinsic floor. Only 3 also had official Venus permission, verified quote and sufficient flash-loan liquidity. Their residual screening margins were approximately $0.0038873, $0.0032976 and $0.0005168; their maximum affordable gas was 186,841, 161,684 and 43,046 units respectively.
- These are **not net-profit results**: all three still have `EXECUTOR_ADDRESS` unset, project-Executor authorization unverified, and exact transaction gas unavailable. The 21,000-unit intrinsic floor is not the Executor's actual gas. Therefore none is actionable and no full fork was launched; the fork job was skipped on the PR event by the documented push-only condition, not reported as a passing fork test.
- The read-only BStockLiquidator inspection verified the Venus contract's implementation and that its own flash-loan path was enabled, but the inspected project operator address was neither owner nor allowlisted (`allowed=false`). This does not grant the project access to Venus's BStock backstop and must not be counted as project authorization.

### Current decision and next action

Keep live execution blocked. The best current pair's maximum affordable gas (186,841 units) is far below the approximately 2.3M gas measured in an earlier full-Executor fork test; that older measurement is a warning, not a substitute for exact current gas. Do not spend another RPC-heavy fork run on these candidates unless a new screen materially improves the conservative margin or an exact low-gas route is independently demonstrated. Continue the independent live scan and checkpointed Backfill. The latest Backfill run is complete and its checkpoint is saved; a further run must be a single bounded continuation from this artifact.

No merge, deployment, Worker/Preview/D1 mutation, contract deployment, on-chain authorization change, transaction signing or broadcast occurred.

## 2026-12-27 latest checkpoint continuation and live candidate evidence — run 52139842923 / 52139849712

### Historical Backfill — run `52139842923`

The bounded checkpoint continuation completed successfully and uploaded artifact `17988294989`. The full ZIP was inspected, including `latest-report.json`, `manifest.json`, and `checkpoint.json`.

- Chain ID 56; pinned/safe block remains `141436007`; the verified manifest still contains all 55 Core markets and the same manifest fingerprint.
- Existing checkpoint was restored; no manifest refresh or checkpoint reset occurred.
- 1,800 additional chunks completed; 1,926 RPC requests total (16 preflight + 1,910 backfill); stop reason `chunk_budget`.
- Latest checkpoint now contains **28,850 completed chunks**, **8,360,853 indexed logs**, and **383,076 candidate occurrences in scanned chunks**. The latter is a per-market/chunk occurrence count, not a globally deduplicated borrower count.
- Indexed market-block coverage is **1,173,092,275 / 5,765,595,106 = 20.3464213743%**. The run is still `coverageComplete=false`; **0/55 markets are complete**. The next-market cursor is 27.
- The 50,000-block RPC probe is still only a bounded range-acceptance test; it does not establish complete archive coverage.

This supersedes the prior 18.7854376710% snapshot. Continue only from this exact checkpoint and pinned manifest, with `refresh_manifest=false`.

### Live candidate scan — run `52139849712`

The independent read-only scan completed at latest block **141826685**, evaluated at confirmed block **141826670** (15-block confirmation offset). Artifact `17987573843` was downloaded and inspected.

- 20 unique accounts scanned; 19 had debt; 20 reported aggregate shortfall; **16 reconciled** for deep screening; 0 scan errors.
- RPC fallback succeeded 3,751 times; 3,755 endpoint errors were recorded (mostly historical-state-unavailable responses from the primary Binance endpoint), and 10 EVM call reverts were observed. The scan completed, but these counts remain relevant to RPC reliability.
- 16 deep screens evaluated **69 debt/collateral pairs**: 65 verified DEX quotes; 35 official Venus `liquidateBorrowAllowed` checks allowed, 33 denied and 1 without a permission result; 43 pairs had flash-loan markets enabled with sufficient reported cash.
- Only **3** pairs simultaneously had official Venus permission, a verified quote, sufficient flash-loan liquidity and a positive margin after the intrinsic-gas floor:
  - Borrower `0xf37a8fad82771ee2c27b698163646cb99e228ca9`, vUSDT `0xfd5840cd36d94d7229439859c0112a4185bc0255` → vBUSD `0x95c78222b3d6e262426483d42cfa53685a67ab9d`: approximately **$0.00387076** after the intrinsic floor; maximum affordable gas **185,783**.
  - Same borrower and debt market → collateral market `0x151b1e2635a717bcdc836ecd6fbb62b674fe3e1d`: approximately **$0.00327404**; maximum affordable gas **160,380**.
  - Borrower `0x5d1124fb77c539ec92e3ef853053bbce1e98271b`, debt market `0x9a0af7fdb2065ce470d72664de73cae409da28ec` → collateral market `0x95c78222b3d6e262426483d42cfa53685a67ab9d`: approximately **$0.00046247**; maximum affordable gas **40,688**.
- These are screening margins, **not net-profit results**. The intrinsic floor is only 21,000 gas; exact Executor transaction gas is unavailable. `EXECUTOR_ADDRESS` remains unset, so project-Executor authorization is unverified. No candidate is actionable and no full fork was run.
- The separate generic fork-input workflow passed manifest validation without contacting an RPC. It is not a full pinned-state Fork simulation. The candidate workflow's `fork-best-pinned-candidate` job was skipped under its documented PR-event guard.
- BStockLiquidator inspection again confirmed Venus's own contract implementation and Core flash-loan path, but the inspected operator/caller is neither owner nor allowlisted. Project access remains unavailable; this bStock-specific contract is not a general replacement for the project Executor.

### CI and release gate

On head `dd244fda9cac92ee3f4d3301e629f261eeffca48`:
- Backfill workflow: success; checkpoint saved and artifact uploaded.
- Venus access/live candidate verification: success.
- Foundry contract compilation and mock-based Executor tests: success.
- Generic fork manifest/input validation: success, without RPC or transaction simulation.
- Continuous watcher, indexer tests and regression/manual verification: success.

**Decision remains NO-GO.** No strictly positive conservative net profit has been proven after actual transaction gas and all costs. Keep PR #181 Open + Draft + Unmerged. No merge, deployment, authorization change, transaction signing/broadcast, Production Worker/D1 mutation, Preview mutation or on-chain state change occurred.

## 2026-12-27 latest checkpoint continuation — run 52143088772

The bounded checkpoint-resume Backfill completed successfully. Artifact `17990285100` was downloaded and inspected in full, including `latest-report.json`, `manifest.json`, `checkpoint.json`, and `rpc-range-diagnostic.json`.

- Chain ID 56; pinned/safe block remains `141436007`; verified Core manifest contains **55/55 markets**. The checkpoint was restored and retained the same pinned manifest fingerprint; no manifest refresh or checkpoint reset occurred.
- All 1,800 configured chunks completed; 1,926 RPC requests total (16 preflight + 1,910 backfill); stop reason `chunk_budget`. The job succeeded and uploaded the resumable checkpoint.
- Latest checkpoint: **30,650 completed chunks**, **8,460,370 indexed logs**, and **148,044 distinct candidate addresses** after deduplication (2,068,417 candidate occurrences across scanned chunks).
- Weighted indexed market-block coverage: **1,263,092,275 / 5,765,595,106 = 21.9074050775%**. The report remains `coverageComplete=false`; **0/55 markets are complete**. The next-market index is 12.
- Provider index 0 passed the bounded 50,000-block range probe. This demonstrates acceptance of that tested range only, not complete archive coverage. The other probed providers did not produce a usable log range in this diagnostic.
- No live candidate profitability conclusion is implied by historical event indexing. The latest independently inspected live scan still has no actionable candidate: project Executor address/authorization and exact full-transaction gas are unavailable, and prior positive-looking margins were only screening values after an intrinsic-gas floor.

This supersedes the prior 20.3464213743% checkpoint snapshot. Continue only from this exact saved checkpoint and pinned manifest, with `refresh_manifest=false`; do not launch overlapping Backfill runs.

No PR merge, deployment, Worker/Preview/D1 mutation, contract deployment, on-chain authorization change, transaction signing or broadcast occurred. PR #181 remains Open + Draft + Unmerged.

## 2026-12-27 checkpoint continuation — run 52144502294 (run #57)

Artifact `17989244534` was downloaded and inspected in full. This is the authoritative latest checkpoint snapshot and supersedes the earlier run-56 summary above.

- Workflow run #57 completed successfully; all 11 job steps succeeded. Artifact includes checkpoint, report, pinned manifest and RPC range diagnostic.
- Chain ID 56; pinned/finalized safe block `141436007`; verified manifest still contains 55 markets and retains the same fingerprint. No manifest refresh or checkpoint reset occurred.
- The report records 1,800 chunks in this run, 1,926 RPC requests (16 preflight + 1,910 backfill), and `chunk_budget` stop. The checkpoint now contains **32,450 completed chunks** across all 55 markets, **8,618,607 indexed logs**, and **400,506 candidate occurrences/counts in scanned chunks**. Union-deduplicating the candidate addresses present in those chunk records yields **151,285 distinct addresses**; these are historical event-derived candidates, not current borrowers or liquidation-eligible accounts.
- Weighted indexed coverage recalculated directly from each market's verified deployment boundary through its `indexedThrough` block is **1,353,002,466 / 5,765,595,106 = 23.4668311098%**.
- **3/55 markets are complete** in this latest report: vvhUSDT (`0xc0768948e668b7bacff8b4bd1babe0ed2b512d3c`), vvhUSDC (`0xb1ab0399766997c5d66a30b2f2055277b7fa5d6c`), and vvhU (`0x80a5694441810d2b871beed644b6d16d113ce06e`). The remaining 52 are incomplete. Next-market index is 2.
- Provider 0 passed a bounded 50,000-block `eth_getLogs` probe. Provider 1 requires an archive token (HTTP 403); provider 2 rejects old blocks without an API key. The probe is not proof of complete archive coverage, but the selected provider's successful bounded range is documented.
- No current liquidation or profitability conclusion follows from historical event indexing. The latest independently inspected live scan still has no actionable candidate; exact project Executor authorization and exact full-transaction gas remain unavailable, and prior apparent margins fail the gas-feasibility screen.

Continue from this exact checkpoint and pinned manifest with `refresh_manifest=false`. Do not overlap Backfill jobs or claim the remaining 52 markets complete. No PR merge, deployment, Worker/Preview/D1 mutation, contract deployment, on-chain authorization change, signing or broadcast occurred.

## 2026-12-27 checkpoint continuation — run 52148468386 (run #58)

Artifact `17991793964` (SHA-256 `c32813bbdea45c01e6ebdbd921d7c7a65b33455fd9b34135a53b5a5abedb3083`) was downloaded and inspected in full: `latest-report.json`, `manifest.json`, `checkpoint.json`, and `rpc-range-diagnostic.json`.

- Workflow run #58 completed successfully; all 11 main job steps succeeded, including bounded historical scanning, checkpoint save, and evidence upload.
- Chain ID 56; pinned/safe block remains `141436007`; verified manifest still contains **55/55 markets**. The previous checkpoint was restored; the pinned manifest and fingerprint were retained; no refresh or reset occurred.
- This run completed **1,800 additional chunks**, used **1,926 RPC requests** (16 preflight + 1,910 backfill), and stopped normally at the configured `chunk_budget`.
- The cumulative checkpoint now contains **34,250 complete chunks**, **8,833,553 indexed logs**, and **410,619 candidate counts reported across scanned chunks**. Deduplicating the candidate addresses stored in the chunk records yields **155,083 distinct historical event-derived addresses**. These are not a count of current borrowers or liquidation-eligible accounts.
- Recomputed inclusive weighted coverage from each market's verified deployment boundary through its `indexedThrough` block is **1,443,002,466 / 5,765,595,106 = 25.0278148131%**. The report explicitly remains `coverageComplete=false`.
- **3/55 markets remain complete**: vvhUSDT (`0xc0768948e668b7bacff8b4bd1babe0ed2b512d3c`), vvhUSDC (`0xb1ab0399766997c5d66a30b2f2055277b7fa5d6c`), and vvhU (`0x80a5694441810d2b871beed644b6d16d113ce06e`). The remaining 52 markets are incomplete. The next-market index is 34.
- Provider index 0 passed the bounded 50,000-block `eth_getLogs` probe; providers 1 and 2 remained unusable for the tested historical boundary (archive authorization required / keyless historical-range restriction). The diagnostic explicitly states that this probe does not establish complete historical coverage.
- Chunk records show zero malformed logs and zero transient failures. This is a statement about recorded chunk results, not proof that all historical RPC data is available or complete.

This supersedes the run-57 checkpoint metrics above. Continue only from this exact saved checkpoint and same pinned manifest, with `refresh_manifest=false`; do not reset or overlap Backfill runs. The independent live scan and open-source research remain separate workstreams. The latest inspected live candidate report still does not establish a conservative positive net-profit opportunity: project Executor authorization and exact full-transaction gas remain unverified, so no candidate is actionable.

PR #181 remains Open + Draft + Unmerged. No merge, Production or Preview deployment, Worker/D1 mutation, contract deployment, on-chain authorization change, transaction signing or broadcast occurred.

## 2026-12-27 optimized checkpoint continuation — run 52154228774 (run #59)

Artifact `17994523904` was downloaded and inspected in full: `latest-report.json`, `checkpoint.json`, `manifest.json`, and `rpc-range-diagnostic.json`.

- Workflow run #59 completed successfully; all job steps succeeded, including checkpoint save and evidence upload. Artifact size was approximately 94.8 MB.
- The increased limits were exercised: **3,600 additional chunks** completed at concurrency 4, using **3,726 / 4,400 RPC requests** (16 preflight + 3,710 backfill). The run stopped normally at `chunk_budget`, not the RPC budget. This demonstrates that the doubled chunk capacity is operational; it does not by itself establish wall-clock speedup because comparable elapsed-time measurements have not yet been captured.
- Chain ID 56; pinned/safe block remains `141436007`; the same verified 55-market manifest and fingerprint were retained. The prior checkpoint was restored and extended; no manifest refresh or checkpoint reset occurred.
- The cumulative checkpoint now contains **37,850 completed chunks**, **9,286,070 indexed logs**, and **182,349 distinct addresses** after union-deduplicating the event-derived candidate addresses stored in chunk records. These are historical event-derived addresses, not current borrowers or liquidation-eligible accounts.
- Recomputed inclusive weighted coverage from each market's verified deployment boundary through its `indexedThrough` block is **1,623,002,466 / 5,765,595,106 = 28.1497822195%**. The report remains `coverageComplete=false`.
- **3/55 markets remain complete**; the other 52 remain incomplete. The next-market index is 46. This is a coverage increase, not completion of the historical backfill.
- Chunk records show **zero malformed logs and zero transient failures**. Provider 0 passed the bounded historical range probe; the probe does not establish full archive coverage.
- Run #59 processed exactly twice the chunk budget of run #58 (3,600 vs 1,800) while using 3,726 vs 1,926 RPC requests. Keep concurrency at 4 until elapsed-time and provider stability data justify a controlled increase; do not infer a 2x wall-clock speedup from chunk count alone.

Continue only from this exact saved checkpoint and pinned manifest with `refresh_manifest=false`; do not reset or overlap Backfill runs. The independent live scan remains a separate workstream and no conservative positive net-profit candidate has been established by this historical indexing result.

PR #181 remains Open + Draft + Unmerged. No merge, Production or Preview deployment, Worker/D1 mutation, contract deployment, on-chain authorization change, transaction signing or broadcast occurred.
