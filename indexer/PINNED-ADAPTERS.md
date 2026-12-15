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
- Verify native-asset price source, decimals, and that the priced asset is the actual fee asset.
- Normalize token USD prices using verified underlying decimals. Raw Venus oracle mantissas must not be treated as USD-WAD without the correct decimal conversion.
- Wire these adapters into a read-only candidate orchestrator and pass outputs to the evaluator.
- Fork-simulate the complete Liquidator + flash-loan + collateral redemption + swap path, with transaction-time revalidation, before any candidate is marked transaction-verified.
- Do not connect screening output to Telegram; current screening results remain non-verified and non-alertable.

All tests are deterministic mocks. No D1 migration, Worker deployment, secret change, Telegram message, signing, or transaction submission is performed.
