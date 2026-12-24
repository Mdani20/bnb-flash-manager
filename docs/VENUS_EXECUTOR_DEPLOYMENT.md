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


## Pinned-block runtime fingerprint capture — added 2026-12-24

The read-only workflow now has an additional manual-dispatch step, `live-verify-venus-runtime.mjs`. It selects one finalized-offset BNB block and captures Ethereum Keccak-256 hashes and byte lengths for:

- Unitroller proxy and its current `comptrollerImplementation` from storage slot 2;
- the currently routed `executeFlashLoan` facet;
- Liquidator proxy and its EIP-1967 implementation;
- each discovered Core market proxy and, where `implementation()` is exposed, its active VBep20 delegate; repeated delegate addresses are deduplicated in the summary.

The script uses only `eth_chainId`, `eth_blockNumber`, `eth_getCode`, `eth_getStorageAt`, and `eth_call`. It never signs, broadcasts, or submits transactions. VBNB is classified as a standalone market when its delegate getter is unavailable; other unresolved market implementations are explicitly reported.

**Interpretation:** these are live runtime fingerprints, not verified source matches. A subsequent reproducible build must use the exact Venus source revision, compiler version, optimizer settings, metadata settings, libraries and constructor/immutable context before comparing the resulting runtime bytecode. The Venus documentation identifies the candidate FlashLoanFacet and VBep20Delegate artifacts as historical candidates, not proof of current deployment. Runtime fingerprint capture alone does not clear the deployment gate.

Manual run command (workflow dispatch on this Draft branch):

```sh
node --experimental-default-type=module indexer/live-verify-venus-runtime.mjs
```

The CI workflow runs the fingerprint helper unit tests on pull requests; the live RPC capture runs only on explicit workflow dispatch.
