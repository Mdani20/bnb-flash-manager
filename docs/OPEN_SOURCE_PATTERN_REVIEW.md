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
