# Pinned DEX quote and gas-estimation adapters

This stage adds two read-only adapters. It does not connect them to the Worker, Cron, D1, Telegram, or any transaction executor.

## Exact-input DEX quote

`quoteV2ExactInputAtBlock()` supports a Uniswap-V2-compatible router only. The caller must supply an explicit router allowlist; the adapter rejects any router not on that list before making a quote call. It verifies BNB Chain 56, router and token bytecode at the requested block, then calls `getAmountsOut(uint256,address[])` using the exact block tag.

The returned `amountOutMinRaw` applies a caller-selected slippage haircut to the router output. The router's own pool fee is already reflected in `getAmountsOut`; the evaluator must not subtract that fee a second time. This is a quote snapshot, not an execution guarantee. The caller must independently verify router provenance and revalidate state at transaction time.

## Gas estimate

`estimateTransactionGasAtBlock()` estimates gas for an explicit `from`, `to`, calldata and value using `eth_estimateGas` with the exact block tag. It applies a bounded gas buffer. The fee cap is supplied by the caller as a conservative configured maximum; it is deliberately not represented as a forecast or a pinned gas-price observation. The native-asset USD price must be independently verified at the same block.

If the RPC rejects historical/block-pinned gas estimation, the adapter fails closed. It does not silently retry at latest state.

## Remaining integration and proof requirements

- Configure and independently review the exact approved BNB DEX router address(es); bytecode presence is not source verification.
- Provide an exact transaction payload for the actual custom executor path before estimating gas.
- Verify the native BNB price source and decimals. The orchestrator uses the vBNB underlying oracle price to value native BNB gas; it labels the fee asset as native BNB, not WBNB.
- Normalize token USD prices using verified underlying decimals. Raw Venus oracle mantissas must not be treated as USD-WAD without the correct decimal conversion.
- Wire these adapters into a read-only candidate orchestrator and pass outputs to the evaluator.
- Fork-simulate the complete Liquidator + flash-loan + collateral redemption + swap path, with transaction-time revalidation, before any candidate is marked transaction-verified.
- Do not connect screening output to Telegram; current screening results remain non-verified and non-alertable.

All tests are deterministic mocks. No D1 migration, Worker deployment, secret change, Telegram message, signing, or transaction submission is performed.


## Read-only BNB Core candidate orchestration

`core-candidate-orchestrator.js` composes the existing readers into one pinned-block path:

1. accrued account positions and exact debt/collateral markets;
2. Liquidator implementation/configuration and borrower restriction checks;
3. Unitroller market, pause, forced-liquidation, flash-loan and oracle snapshots;
4. custom executor authorization;
5. borrower-aware liquidation sizing using live close factor, effective incentive and treasury share;
6. Comptroller borrower policy and VAI debt checks;
7. exact-input DEX quote for the Liquidator's post-treasury collateral amount;
8. gas estimate for the exact custom-executor transaction payload;
9. conservative opportunity screen.

The caller must supply a reviewed DEX route and an explicit `transactionBuilder`. The builder must return the actual `from`, `to`, calldata and value for the deployed custom executor. The orchestrator does not guess an executor ABI or fabricate calldata. The transaction is used only as input to `eth_estimateGas`; it is never signed or submitted.

The gas-price native-asset USD price is sourced from the same-block BNB Core vBNB oracle price. The evaluator's screening result is forcibly kept `verified:false` and `alertEligible:false`.

This is integration plumbing, not a live operational scanner: it still requires a deployed custom executor, verified source/ABI and router allowlist, reliable pinned-block RPC support, and a full fork simulation of the complete transaction path. It is not connected to Worker, Cron, D1, or Telegram.
