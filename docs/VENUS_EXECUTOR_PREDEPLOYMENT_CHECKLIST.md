# Venus Core Executor — Pre-deployment Safety Checklist

Status: **NO-GO / NOT APPROVED FOR DEPLOYMENT**

This checklist is a review artifact only. It does not authorize deployment, Venus configuration, signing, broadcasting, or live execution. Keep PR #181 Draft and unmerged.

## Review of the current deployment entrypoint

File: `script/DeployVenusCoreFlashExecutor.s.sol`

The script currently:
- Requires `block.chainid == 56`.
- Requires `CONFIRM_DEPLOY_VENUS_EXECUTOR=true`.
- Requires non-zero Unitroller, Liquidator, and expected deployer addresses.
- Requires code at Unitroller and Liquidator and checks `Liquidator.comptroller() == Unitroller`.
- Calls `vm.startBroadcast(expectedDeployer)`, deploys the Executor, and stops broadcasting.
- Checks the deployed constructor configuration and owner in the script execution.

Important limitations:
- The post-deployment `require` statements are script assertions during Foundry's script execution; they are not a separate independently confirmed post-broadcast receipt/state verification.
- The script does not authorize the Executor in Venus.
- The script does not set `profitRecipient`, operators, router allowlists, or token allowlists. A fresh deployment is therefore not configured for liquidation and `flashLiquidate` remains unusable until those settings are separately reviewed and configured.
- The script does not verify the selected market, borrower restrictions, market liquidity, exact callback behavior, transaction gas, or net profitability.
- The expected deployer becomes the contract owner. The owner can change operators, routers, token allowlists, profit recipient, transfer ownership, and sweep tokens. The owner key is therefore a critical control.

The script has not been run as part of this review. No deployment transaction has been sent.

## Mandatory NO-GO gates

Do not deploy until every applicable item is independently evidenced and reviewed.

### A. Source, build, and contract review
- [ ] Pin the exact PR head and source commit being reviewed.
- [ ] Rebuild with the repository's exact Solidity version, optimizer, `via_ir`, EVM version, metadata and library settings.
- [ ] Record creation bytecode and expected deployed runtime hash.
- [ ] Complete an independent security review of the Executor and deployment script.
- [ ] Resolve any differences between mock behavior and live Venus behavior.
- [ ] Keep fork tests separate from mocks; do not treat mock-only CI as live protocol proof.

### B. Deployment identity and controls
- [ ] Independently verify the BNB Chain RPC, chain ID 56, and pinned pre-deployment block.
- [ ] Verify Unitroller and Liquidator addresses, runtime hashes, implementation and selector routes at that block.
- [ ] Confirm the deployer address and custody model without sharing private keys or seed phrases.
- [ ] Decide whether an EOA owner is acceptable or whether deployment/ownership must be controlled by a multisig. The current Foundry script expects a broadcast signer address; a Safe deployment flow would need a separate reviewed procedure.
- [ ] Confirm the deployer has sufficient native BNB for deployment gas, using a read-only balance check.
- [ ] Review the exact Foundry command and environment configuration before any execution. The chain guard and confirmation variable are not substitutes for human approval.
- [ ] Define a verified ownership-transfer and recovery plan before deployment.

### C. Venus authorization and protocol compatibility
- [ ] Verify the active FlashLoanFacet route, exact ABI, source/runtime match, and global flash-loan pause at one common pinned block.
- [ ] Verify the exact deployed Executor address is authorized in Venus `authorizedFlashLoan`; authorization of Venus's BStockLiquidator or any other address is not evidence.
- [ ] Verify the actual transaction caller is the Executor owner or an enabled operator.
- [ ] Verify the selected borrower is not restricted, or that the exact Executor address is explicitly allowed for that borrower.
- [ ] Verify the selected debt, flash-loan, and collateral markets are listed, supported, readable, enabled where required, and have sufficient cash.
- [ ] Verify the exact vToken delegate generation and liquidation/redeem behavior for every selected market.
- [ ] Check liquidation pause, seize pause, redeem pause, oracle price, close-factor cap, liquidation incentive, treasury share, and all relevant rounding at the same block.
- [ ] Confirm that the actual Venus Liquidator will accept the Executor as `msg.sender`; do not infer this from BStock-specific authorization.

### D. Exact fork simulation
- [ ] Use the exact deployed Executor runtime and exact intended calldata on a fork pinned to a recorded BNB block number and hash.
- [ ] Simulate the intended transaction sender, target, value, and calldata; preserve transaction trace and revert data.
- [ ] Prove borrower debt reduction, collateral seizure, redeem success, swap output, and absence of residual Executor debt.
- [ ] Prove repayment of every flash-loan principal plus premium.
- [ ] Capture exact transaction gas and a defensible gas-price assumption.
- [ ] Re-run with realistic adverse slippage and a safety reserve.
- [ ] Require strictly positive net profit after gas, flash premium, swap fees, slippage, valuation conversion, and reserve. A gross-positive result or the contract's `minProfit` check is insufficient because on-chain `minProfit` is denominated in the debt token and does not subtract gas.

### E. Post-deployment verification (only after separate approval)
- [ ] Independently confirm the mined deployment transaction receipt, deployed address, constructor values, owner, and runtime hash at a pinned block.
- [ ] Run the read-only evidence collector against that exact deployed address.
- [ ] Verify Venus authorization, caller authorization, borrower restriction, and selected market configuration at one common block.
- [ ] Configure profit recipient, operators, router and token allowlists only under a separately reviewed change plan and explicit approval.
- [ ] Re-run the exact fork simulation after configuration; configuration changes invalidate earlier evidence.
- [ ] Keep live liquidation disabled until the entire evidence bundle passes independent review and a separate explicit live-execution approval is given.

## Contract-specific operational controls

- The contract starts with `profitRecipient == address(0)`; this intentionally prevents `flashLiquidate` from running until configured.
- Router and token allowlists start empty. Only reviewed ERC-20 markets and paths should be enabled.
- The contract excludes native BNB/vBNB, VAI, fee-on-transfer tokens, RFQ-only bStocks, and non-V2 routers.
- The on-chain `minProfit` invariant excludes gas. The off-chain evaluator must include gas and all other costs.
- The owner has broad administrative powers, including token sweeping. Owner custody and key management must be reviewed as critical security controls.

## Current evidence snapshot

- PR #181 is Open, Draft, and unmerged.
- CI for the latest PR head reports successful Foundry and indexer checks. The indexer push run #1322 passed its configured checks.
- Existing runtime/source matches and market audits are pinned historical observations, not proof of current same-block execution readiness.
- The project Executor is not deployed; therefore its live runtime, Venus authorization, caller authorization, borrower allowance, exact deployed-call gas, and realized repayment are not established.
- No positive net-profit result from an exact deployed-Executor fork simulation has been established.

**Decision: NO-GO.** This PR may remain a Draft implementation artifact. Do not run the deployment script, do not add authorization/configuration, do not merge, and do not broadcast until all gates pass and the user separately approves the specific action.


## 2026-12-25 pinned-fork result — historical candidate fails net-profit gate

Latest PR-head validation:
- Contract workflow [#51754232071](https://github.com/Mdani20/bnb-flash-manager/actions/runs/51754232071): successful compile and mock-based Executor tests.
- Fork workflow [#51754232085](https://github.com/Mdani20/bnb-flash-manager/actions/runs/51754232085): **3/3 tests passed**.
- Indexer workflow #51754232150: successful.

The fork suite confirms the stale Dec-24 fixed-repay candidate fails closed against the refreshed Venus close-factor cap. The historical best-candidate simulation also completes its local fork execution path, but explicitly fails the net-profit acceptance condition:
- Pinned historical simulation block: **139735702**.
- Realized profit before gas: **5,361,475,780,018,207 raw debt-token units**.
- Gas-cost estimate: **239,747,242,452,845,413 raw debt-token units**.
- Gas reserve: **287,696,690,943,414,496 raw debt-token units**.
- Assumed gas price: **100,000,000 wei**.
- Calculated break-even gas price: **2,236,303 wei**.
- Evaluated net profit after reserve: **0**; the test asserts this zero-net outcome.

At the tested gas price, estimated gas cost is approximately **44.7×** the pre-gas profit. This is a technical path test and a negative economic result, not a profitable opportunity or a live deployment verification. The Executor instance is created within the disposable fork test; it is not a deployed project Executor, and the test does not establish live Venus authorization for a persistent project address.

Next required work is candidate discovery and exact same-block re-evaluation with materially better economics, followed by a fresh full fork trace and strictly positive net profit after gas, premium, swap fees, slippage and reserve. Do not lower gas assumptions merely to make the candidate pass.

No deployment, authorization/configuration change, signing/broadcast, Production Worker/D1 mutation, or merge occurred. PR #181 remains Draft and the deployment decision remains **NO-GO**.
