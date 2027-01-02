# Open-source pattern review

Review date: 2026-12-27  
Scope: read-only engineering comparison; no source code copied.

## Reviewed source: safe-flashloan-executor

- Repository: https://github.com/longhang2004/safe-flashloan-executor
- License: MIT (repository LICENSE inspected).
- Repository evidence: public repository showed one commit, no stars/forks, and no releases at review time. README reports 17 deterministic, fork-free Foundry tests. The project explicitly states it is unaudited and makes no profit claims.
- Relevant pattern: privilege separation between a cold owner and hot executor; strict flash-callback caller binding to the active pool; non-reentrancy; emergency pause; per-transaction notional cap; daily spend cap; token/pool allowlists; atomic revert when proceeds do not cover repayment.
- Limitations: this is a small reference implementation for Uniswap V2/V3 and Aave V3, not Venus or BNB-specific. Its tests are mock/deterministic rather than pinned BNB fork tests. It does not provide the off-chain scanner, exact transaction profitability, liquidation permission checks, or an independent audit. Its README also identifies a profit-unit assumption in bribe accounting. No operational or profitability claim is inferred.

## Comparison with BNB Flash Manager

Already present in `contracts/VenusCoreFlashExecutor.sol`:
- owner/operator separation for execution entry;
- `nonReentrant` execution guard;
- callback restricted to the configured Venus Unitroller, with initiator/onBehalf checks, one-shot callback state, and an active-parameter hash;
- router and token allowlists;
- bounded swap path and deadline;
- borrower-specific Venus restriction/allowlist check;
- exact borrower collateral preflight and residual-debt/profit invariants.

Gaps confirmed in the current contract source:
- no on-chain emergency pause / kill-switch function;
- no per-transaction notional cap;
- no rolling/daily spend or gas budget cap.

These gaps must not be filled with guessed values. The user has explicitly required that risk limits remain unset/fail-closed until values are reviewed, approved, and tested. A future change should introduce explicit pause semantics and separately configurable risk-limit enforcement only after the risk policy is defined.

## Adoption decision

| Pattern | Decision | Required validation |
|---|---|---|
| Active-pool callback binding and one-shot callback state | Already implemented in BNB Flash Manager; retain and regression-test | forged callback, wrong initiator/onBehalf, replayed callback, mismatched params hash |
| Owner/hot-operator privilege separation | Existing owner/operator model is directionally aligned; retain | operator cannot change owner, recipient, router/token allowlists, or risk policy |
| Emergency pause | Useful; not yet implemented | pause blocks every execution entry and callback continuation; unpause is owner-controlled and evented |
| Notional and daily caps | Useful only after approved numeric policy exists; do not copy defaults | boundary/property tests, rollover tests, overflow tests, and exact fork enforcement |
| Generic multi-protocol routes | Reject for this project scope | BNB Core Venus-only route and approved router/token constraints remain mandatory |

## Expected effect

A carefully scoped pause and risk-limit design could reduce blast radius from compromised operators or configuration mistakes. The existing callback and Venus-specific checks should not be replaced by generic Aave/Uniswap assumptions. No code was copied, no risk-limit values were invented, and no deployment or on-chain action was performed.

## Review limitations

This was a bounded source/README/license review, not a full independent audit or a reproducible build review of the external repository. Revisit the source, tests, dependency lockfiles, issue history, and commit history before adopting any implementation detail.


## 2026-12-27 follow-up review: Venus BSC bot and Revert Finance liquidator

### Source A — `pplmaverick/venus-bsc-bot`

- Repository: https://github.com/pplmaverick/venus-bsc-bot
- Repository metadata at review: public, TypeScript/Solidity, created 2026-08-11, last pushed 2026-08-12, 0 stars/forks, no declared SPDX license and no LICENSE file found. **Do not copy or adapt its source code** unless licensing is clarified by the maintainer.
- Scope: Venus Core on BNB Chain; TypeScript event monitor, PancakeSwap V3 flash-swap liquidation contract, Foundry fork test.
- Positive engineering evidence:
  - The README documents a real failure mode where a valid-looking but undeployed vToken address caused batch Lens calls to revert; the monitor validates markets against `Comptroller.getAllMarkets()`, `symbol()`, and deployed code.
  - The monitor uses a dedicated WebSocket provider for event/block subscriptions and a separate HTTP provider for reads/broadcast, with reconnect logic. Commit `7c23fca` explicitly records moving subscriptions from HTTP polling after 429 rate limits.
  - It runs a static-call simulation before broadcast (commit `b93d85a`) and has a historical BNB fork test that checks chain ID, actual shortfall, on-chain debt-derived repay amount, and owner balance delta.
  - The contract re-derives expected PancakeSwap V3 pool addresses in both callbacks rather than trusting caller-supplied pool addresses.
- Material limitations / reject:
  - Only 30 of 52 Core markets are monitored; 22 CF=0 markets are omitted, so it is not a full historical borrower index.
  - The README describes a fixed 4.5% profit estimate, largest-debt/largest-supply pair selection, and a 49.9% repay heuristic. Those are not acceptable as execution economics or Venus policy evidence for BNB Flash Manager.
  - It hardcodes a 2,500 fee tier in the monitor despite acknowledging no dynamic liquidity/tier discovery; it also documents vBNB incompatibility.
  - The historical fork test's assertion that owner balance increased is not, by itself, a full net-profit proof unless gas, flash premium, all fees and realistic execution conditions are valued consistently.
  - The fork test requires a genuinely archive-capable endpoint and pins a historical block; this reinforces that ordinary public RPC success is not archive proof.
- Adoption decision: **adapt patterns only after independent tests** — market identity plus `eth_getCode` validation, WS-only event subscription separated from HTTP reads, reconnect/backoff and pre-broadcast static simulation. Reject its hardcoded market subset, fee tier, repay heuristic, profit formula and execution policy. The project already has stronger all-55-market manifest and exact Venus permission checks; no duplicate implementation should be introduced.

### Source B — `revert-finance/liquidator-js`

- Repository: https://github.com/revert-finance/liquidator-js
- License: MIT. Latest repository push observed: 2026-01-13; 21 stars at review. This is a more mature public reference, but it targets Revert Lend / Uniswap V3 / Aerodrome, not Venus.
- Positive patterns observed in source:
  - Startup reconstruction of active positions from Add/Remove events, followed by incremental event-driven cache updates.
  - Event-triggered checks plus a periodic full reconciliation scan, reducing dependence on a single WebSocket event stream.
  - A mutex around transaction submission and nonce management to prevent concurrent sends from racing the same signer nonce.
  - Explicit distinction between public read provider and optional private submission provider.
  - Pool and token metadata caches to avoid repeated RPC work.
- Limitations / reject:
  - The inspected implementation is ethers v5 and has protocol-specific Revert NFT/vault assumptions; it is not portable to Venus without redesign.
  - Its log bootstrap reads from block zero in very large fixed ranges and only reduces to 1,000 blocks for one specific provider error; this is weaker than BNB Flash Manager's bounded adaptive checkpointed Backfill.
  - It includes transaction replacement/dummy-transaction nonce recovery logic; do not port that retry policy into the Executor. Our policy remains fail-closed on ambiguous transaction state and must never blindly replace or replay a liquidation.
  - Its source includes a signer and optional non-flashloan mode; neither is in scope for the BNB Flash Manager observer/indexer architecture.
- Adoption decision: **adapt event-derived state reconstruction + periodic reconciliation as an architectural pattern**, and consider a serialized nonce coordinator only for a separately reviewed future transaction service. Keep the current checkpointed adaptive Backfill, block-pinned verification, read-only scanner, and fail-closed transaction semantics.

### Comparative decision for BNB Flash Manager

| Pattern | Decision | Evidence / acceptance gate |
|---|---|---|
| Verify market membership, symbol and deployed bytecode | Retain/strengthen existing manifest validation; add explicit regression coverage if any gap remains | Every one of the 55 markets matches Comptroller enumeration and has non-empty code at the pinned block |
| Dedicated WebSocket event stream + HTTP reads | Candidate architecture for low-latency watcher; not yet adopted | WS reconnect tests, missed-event recovery, block continuity and periodic block-pinned reconciliation |
| Static-call simulation before any broadcast | Candidate preflight; complement, not replace, pinned fork and exact gas estimate | Same transaction calldata/state context; reject revert or stale block |
| Event cache + periodic full reconciliation | Candidate for watcher efficiency | Replay/dedup tests, reorg handling, cursor persistence, reconciliation drift thresholds |
| Serialized nonce manager | Defer until a transaction service exists | Concurrency tests, restart recovery, ambiguous-send handling; no blind retries |
| Fixed liquidation bonus / fee tier / 49.9% repay heuristic | Reject | Use official same-block Venus policy, live pool discovery/quote, exact repay cap and actual fee/gas data |
| External source's execution code | No copy | Venus BSC bot has no declared license; Revert code is MIT but protocol-specific and must be independently reimplemented/tested |

### Review boundary

This is a source/metadata review, not an audit or an endorsement of profitability. No external code was copied. No changes were made to production services, Preview, D1, secrets, contracts or on-chain state. Any implementation derived from these patterns must remain on the existing Draft branch/PR and pass unit, replay, RPC-failure and pinned-fork tests before being considered complete.



## 2026-12-27 follow-up review: stratified borrower discovery and precheck backoff

### Source C — `cobibean/aave-liquidator-bot`

- Repository: https://github.com/cobibean/aave-liquidator-bot
- License: MIT (repository LICENSE inspected; package.json's `ISC` metadata conflicts with the LICENSE file, so the repository LICENSE is the relevant declared grant and the metadata inconsistency should be noted).
- Repository evidence at review: public, 4 stars / 2 forks, not archived, last pushed 2026-06-09; README and recent commit history inspected. It is an experimental Aave V3 bot, not an audited or production-proven Venus implementation. Its SECURITY.md explicitly says not to use real funds.
- Files inspected: `scripts/deepBackfillBorrowers.js`, `src/borrowerStore.js`, `scripts/lossAttribution.js`, and `scripts/liquidationPreflight.js`, plus README, package metadata, LICENSE and recent commits.

### Positive engineering patterns

1. **Tiered borrower monitoring:** a persisted borrower universe is separated into hot, near, watchlist, active-debt/warm and full cold-sweep tiers. Cheap hot/near checks run frequently; the wider active-debt set is swept less often; periodic cold reconciliation rebuilds the active-debt set to catch state changes missed by incremental Borrow-event discovery.
2. **Backfill provenance and resumability:** checkpoint metadata records chain, floor block, source, version and last contiguous completed block. Writes use temporary files followed by rename; a failed range is recorded without advancing the contiguous cursor. The implementation retries briefly and recursively bisects oversized event ranges.
3. **Avoiding repeated structurally impossible prechecks:** the 2026-06-06 commit introduces distinct structural vs transient precheck-failure classes and long cooldowns for stable failures, while allowing a structural candidate to be re-armed when a fresh health sweep crosses the relevant protocol threshold. The commit reports reduced repeated precheck calls on one live Aave deployment; this is project-authored evidence, not an independent benchmark.
4. **Loss attribution before optimizing latency:** the diagnostic attempts to separate missed discovery, tiering gaps and hot-tier races, so optimization is directed at the measured bottleneck rather than assuming faster transaction submission is always the answer.
5. **Precheck/send parity:** README and commit history describe aligning static precheck conditions with the actual send path, including the same dynamic profit floor. This is a useful regression target, not proof that the external bot's execution is safe.

### Limitations and rejection criteria

- Aave health-factor and close-factor rules are not Venus policy. No Aave threshold, dust rule, debt-size floor, or repayment heuristic is portable without exact Venus same-block validation.
- README explicitly discloses a V2/V3 router configuration mismatch on several chains that can cause swaps to revert. This is a material execution defect; do not adopt its router configuration or contract path.
- The loss-attribution script labels debt amounts using a fixed 6-decimal assumption and uses current tier files to explain past liquidations; its own comments acknowledge that post-event tier state is only approximate. It is diagnostic inspiration only, not a trusted measurement without pre-event snapshots and per-market decimals.
- Its backfill is sequential and uses ethers queryFilter; BNB Flash Manager already has a bounded, checkpointed multi-market scheduler, adaptive topic/range splitting, measured provider selection and stronger block-pinned evidence. Do not replace or duplicate that machinery.
- Its preflight path requires a private key and tests Aave-specific calls; do not use it as a read-only Venus verification template.
- Small community footprint, no independent audit, experimental warning and disclosed router defect mean no external performance or profitability claims are accepted.

### Adoption decision for BNB Flash Manager

| Pattern | Decision | Acceptance evidence before implementation |
|---|---|---|
| Hot/near/watch/active-debt/cold tier separation | Already directionally represented by the project's watcher/coordinator; compare current tier cadence and persistence before changing anything | Replay tests proving no borrower is lost across tier transitions; periodic cold reconciliation; bounded batch/RPC metrics |
| Structural vs transient precheck cooldown | Candidate for targeted read-only scanner efficiency work; do not add a blanket cooldown | Classify only deterministic same-block failures; transient RPC/reorg/state errors must retry under bounded backoff; fresh pinned state must re-arm candidates; tests for threshold crossing and stale state |
| Failure/loss attribution | Candidate for observability, but only with pinned pre-event tier snapshots and market-specific decimals | Reconcile liquidation events, block-pinned pre-event membership, token decimals and complete scan coverage; report unknown when evidence is missing |
| Atomic checkpoint with provenance | Already present in the project's historical indexer; retain its stronger checkpoint/manifest semantics | Verify restart, failed-range non-advancement, source/version/floor mismatch and atomic grouped commit |
| Aave liquidation thresholds, router setup or execution code | Reject | Venus Core permission, close factor, route, flash configuration and Executor rules remain authoritative |

### Result

**No source code copied and no implementation change justified by this review alone.** The most promising narrowly scoped follow-up is to audit the existing Venus scanner's handling of repeated deterministic precheck failures and determine whether it is wasting RPC calls. Only if logs demonstrate repeated structurally identical failures should a Venus-specific, block-aware cooldown be proposed. It must never suppress transient RPC failures or delay a newly valid opportunity. The existing watcher tier architecture and checkpointed Backfill remain the baseline.

