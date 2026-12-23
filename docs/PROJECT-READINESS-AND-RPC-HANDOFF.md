# Project readiness and archive-RPC handoff

Status: **PREPARATION IN PROGRESS — no mainnet execution is authorized.**

This document is the single handoff checklist for advancing the Venus BNB Core scanner while archive access is being resolved. It separates work that can be completed without an archive provider from checks that require historical state.

## Safety boundary

- Keep the Production Cloudflare Worker and Production D1 unchanged.
- Do not delete, rebuild, or rewrite existing historical data.
- Do not merge this work, deploy contracts, deploy Workers, apply D1 migrations, request protocol permissions, sign transactions, or broadcast transactions without explicit approval.
- Never put RPC URLs containing credentials, tokens, private keys, or raw secrets in source code, issue comments, artifacts, or chat.
- A local fork authorization override is test scaffolding only; it is not mainnet authorization.

## Existing implementation inventory

| Area | Existing implementation | Current limitation |
|---|---|---|
| Historical discovery | `indexer/discover-market-start-blocks.mjs`, `indexer/market-start-blocks.js` | Requires a provider that can prove historical deployment boundaries. |
| Event backfill | `indexer/historical-backfill.mjs` | Coverage remains bounded by verified start blocks and available historical logs. |
| Candidate health | `indexer/scan-candidate-health.mjs` | Event-derived candidates are not proof of debt or liquidation eligibility. |
| Accrued positions and liquidation sizing | `indexer/liquidation-engine.js` | Must be reconciled against pinned live reads and contract behavior. |
| Protocol and Liquidator checks | `indexer/venus-market-inspector.js`, `indexer/venus-liquidator-verifier.js`, `indexer/opportunity-evaluator.js` | Runtime/source equivalence and exact transaction behavior still need fork evidence. |
| DEX and gas adapters | `indexer/pinned-dex-gas-adapters.js` | Quotes are screening inputs, not guaranteed execution prices. |
| Venus flash-loan executor | `contracts/VenusCoreFlashExecutor.sol` | Venus initiator authorization is permissioned and must be confirmed for the deployed executor. |
| Pancake V2 flash-swap executor | `contracts/PancakeV2FlashSwapExecutor.sol` | Alternate funding path avoids Venus flash-loan initiator authorization, but still requires contract deployment, owner/operator setup, allowlists, live pair checks and fork validation. |
| Read-only orchestration | `indexer/core-candidate-orchestrator.js`, `indexer/autonomous-opportunity-scan.js` | Results intentionally remain non-verified and non-alertable until the exact execution path is proven. |

## Workstream A — finish without archive RPC

These tasks do not require historical-state access and should be completed first.

1. Run the full JavaScript syntax and unit-test suite on the exact candidate branch.
2. Run Foundry mock-based tests for both executor contracts; do not include the fork-only test in this stage.
3. Add/verify boundary tests for:
   - token decimal combinations (6, 8, 18 and other supported decimals);
   - Venus oracle 36-underlying-decimal price scaling;
   - vToken exchange-rate scaling and rounding;
   - close-factor and borrower-aware seize rounding;
   - treasury share taken only from the liquidation bonus;
   - insufficient market cash, pause flags and non-zero VToken error codes;
   - fee rounding, minimum output, max gas and minimum net profit;
   - stale/mismatched block tags, malformed ABI words and missing fields.
4. Review the autonomous scanner's transaction encoder against both Solidity executor ABIs. The exact calldata must be generated from the same reviewed parameter schema; no guessed or hand-built calldata.
5. Keep the two funding modes distinct:
   - Venus Core flash loan: require live authorization of the actual executor initiator.
   - Pancake V2 pair flash swap: verify factory/pair identity and pair invariant; do not assume it is available for every token or liquidity size.
6. Verify all scanner outputs remain `verified: false`, `alertEligible: false`, and transaction submission remains disabled.
7. Keep unsupported native BNB/vBNB and VAI paths explicitly rejected until implemented and tested.

### Acceptance for Workstream A

- All JS unit tests pass on the same commit under review.
- All mock-based Foundry tests pass.
- Decimal/scaling and liquidation rounding tests cover non-18-decimal assets.
- Encoder/contract ABI parity is tested.
- No production resources or historical records are modified.

## Workstream B — archive provider qualification

Provider selection is interchangeable. Allnodes/PublicNode is the first candidate, not a hard dependency.

### Required secret contract

- Preferred single endpoint: `BSC_ARCHIVE_RPC_URL`.
- Optional ordered fallback list where supported: `BSC_ARCHIVE_RPC_URLS`.
- Secrets must be stored in GitHub Actions repository/environment secrets, not committed.
- Do not create a new token merely because one authentication format fails. First test the provider's documented authentication format and the bounded diagnostic.

### Qualification probes

Run the same bounded diagnostic against each candidate endpoint, without printing the full URL:

1. `eth_chainId` returns 56.
2. `eth_blockNumber` returns a valid recent block.
3. Historical `eth_getCode` at a known deployment boundary succeeds.
4. Historical `eth_call` at a fixed older block succeeds.
5. `eth_getLogs` over a small, known historical range succeeds and returns valid logs.
6. The provider can serve the pinned BNB fork block used by the fork test.
7. Rate-limit and archive-pruning errors are classified separately; retries are bounded and rotate only to configured providers.

A provider passes only when the required historical state and logs are actually returned. A successful latest-block query is not archive proof.

### Candidate providers

- Allnodes / PublicNode: current first candidate; token authentication must be verified with the provider's supported format.
- dRPC: previously passed a bounded range diagnostic, but its result must not be assumed to prove every required historical method or fork block.
- QuickNode: trial endpoint exists in project history; archive capability is not established by trial status alone.
- Any additional BNB Mainnet archive provider may be added after checking its documented archive retention, authentication and rate limits.

### Acceptance for Workstream B

One provider passes all required probes, or a tested ordered fallback set provides the complete capability without leaking credentials. Record provider name, method coverage, tested block ranges, request limits and sanitized errors only.

## Workstream C — after an archive provider passes

1. Re-run deployment-boundary discovery and save the verified manifest as a workflow artifact.
2. Verify manifest provenance, chain ID, pinned block, market uniqueness and deployment-boundary proofs.
3. Run a small historical log backfill first; inspect counts, range coverage, duplicate handling, checkpoint resume and error classification.
4. Reconcile discovered accounts with fixed-block accrued positions. Preserve errors as errors; never infer missing debt/collateral as zero.
5. Run the pinned BNB fork simulation for the existing historical candidate. The existing test expects that candidate to fail its net-profit gate; this is a negative control, not a profitable live signal.
6. Run a separate fork test for the Pancake V2 flash-swap executor, including callback authentication, exact pair repayment, full settlement, liquidation restrictions, redemption, swap minimum and final balance invariant.
7. Produce a machine-readable readiness report showing every gate as PASS, FAIL or BLOCKED with evidence links.

## Workstream D — execution authorization and release gates

Archive access alone does not authorize mainnet execution. Before any live release:

- Resolve and verify active Unitroller facets, Liquidator implementation, vToken implementations and relevant runtime/source compatibility at one block.
- Verify the deployed executor address, owner/operator and token/router/factory allowlists.
- For Venus flash loans, verify the deployed executor's own `authorizedFlashLoan` status. If unavailable, do not bypass the protocol restriction; evaluate the Pancake V2 path separately.
- Verify borrower-specific Liquidator restrictions and the actual caller identity.
- Fork-test the exact calldata and transaction path against current pinned state.
- Confirm full repayment and on-chain minimum-profit invariants; account for gas off-chain conservatively.
- Complete independent contract security review.
- Obtain explicit operator approval before any deployment, D1 mutation, Worker activation, alert activation or transaction.

## Current evidence snapshot

- GitHub Actions run 715, **Venus indexer tests**, succeeded on branch `test/drpc-bounded-venus-diagnostic` at commit `f856b383`. This is evidence for that branch/run, not a claim that every workflow on `main` passed.
- GitHub Actions run 20, **Bounded Venus PublicNode archive diagnostic**, failed on the same branch. The recorded failure was historical archive access/authentication, not a failed unit-test suite.
- A read-only Preview deployment run 10 succeeded on the test branch. Preview success does not imply Production deployment or archive completeness.
- The existing historical fork test is pinned to block 139735702 and uses `BSC_ARCHIVE_RPC_URL`. Its local `vm.store` authorization override is confined to the disposable fork.
- The historical CAKE/USDC fork candidate is intentionally expected to fail the net-profit gate after gas reserve. Do not treat it as a profitable opportunity.

## Next execution order

1. Finish Workstream A and capture a clean green test run.
2. Qualify Allnodes/PublicNode and at least one independent fallback with the same bounded probes.
3. Run Workstream C and publish the evidence report.
4. Resolve Workstream D separately; no automatic transition to live execution.
