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