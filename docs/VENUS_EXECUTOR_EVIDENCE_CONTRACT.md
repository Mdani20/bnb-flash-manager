# Venus Executor post-deployment evidence contract

Status: specification only. This file is not evidence that an Executor has been deployed or authorized.

## Purpose

Define the minimum evidence object accepted by `evaluateVenusExecutorEvidence()` in `indexer/venus-executor-evidence-gate.js`. The evaluator is a pure, fail-closed function: it performs no RPC calls, signing, deployment, configuration writes, or transactions.

A passing fixture in unit tests is synthetic. It must never be copied into an operational report or represented as live chain evidence.

## Evidence object

The top-level object contains:

- `chainId`: numeric BNB Chain ID; must equal `56`.
- `observations`: non-empty array. Every item must contain a positive `blockNumber` and 32-byte `blockHash`. All observations must use the exact same block number and hash. Recommended `name` values identify each read (Unitroller route, facet runtime, market config, Executor runtime, authorization, borrower restriction, and caller restriction).
- `executor`: `address`, `runtimeCodePresent`, `runtimeHash`, and `expectedArtifactRuntimeHash`. The address must be nonzero; code must exist; the observed runtime hash must equal the independently built expected deployed-runtime hash. Preserve compiler version, optimizer settings, EVM target, metadata settings, linked libraries, immutable values and artifact provenance in the evidence bundle.
- `venus`: boolean results for `flashLoanFacetRuntimeMatch`, `liquidatorRuntimeMatch`, `marketFacetRuntimeMatch`, `executorAuthorized`, `borrowerAllowed`, `actualCallerAuthorized`, `marketConfigReadable`, `marketFlashLoanEnabled`; `globalFlashLoanPaused` must explicitly be `false`. Unknown, missing or unreadable values are not success.
- `repayment.assets[]`: one record per borrowed asset, with integer-string `principal`, `premium`, `requiredRepayment`, and `actualRepayment`. Required repayment must equal principal plus premium, and actual repayment must be at least that amount.
- `gas`: positive integer-string `estimatedGas`, `gasPriceWei`, and `nativeCostWei`; native cost must equal estimated gas multiplied by gas price. The gas estimate must come from an exact, pinned transaction simulation of the intended call path, not a generic gas heuristic.
- `profit`: `currency`, integer-string `grossAmount`, integer-string `minimumNetAmount`, and a non-empty `costs[]` array. The evaluator recomputes net as gross proceeds minus all itemized costs and requires it to be strictly greater than the configured minimum.

## Cost accounting

Each cost record requires `currency` and non-negative integer-string `amount`. Every cost must use the same valuation currency as `profit.currency`.

Exactly one cost record must have `kind: "gas"`. It must include:

- `nativeCostWei`, equal to `gas.nativeCostWei`;
- positive `valuationRateNumerator` and `valuationRateDenominator`;
- `amount`, equal to the ceiling of native cost multiplied by the valuation numerator and divided by the denominator.

All other economic costs must be itemized, including flash-loan premium (if not already represented in gross/net accounting), DEX fees, price impact/slippage reserve, protocol/treasury deductions, and any execution or relay fee that applies. Do not double-count an amount: document whether gross proceeds are measured before or after repayment and each deduction. The current evaluator only verifies arithmetic and currency consistency; it cannot infer whether a supplied gross amount or valuation rate is economically truthful.

## Provenance required alongside the object

The evidence bundle should retain, for every observation:

1. RPC endpoint identity (never credentials), chain ID, block number and block hash.
2. Contract address, selector or getter, raw return data, decoded value and ABI/source provenance.
3. Runtime bytecode hash and the reproducible artifact/build inputs where runtime equivalence is claimed.
4. Transaction calldata, sender/actual caller, target, value, pinned fork block, simulation result, revert data (if any), and exact gas estimate.
5. Borrower, debt market, collateral market, repay amount, seize amount, oracle inputs, collateral cash/redeem checks, swap route, minimum output and repayment outcome.
6. Valuation source, timestamp/block, quote units and conversion direction for every cost.

Sensitive RPC credentials, private keys, seed phrases and signing material must never be placed in this evidence bundle.

## Decision semantics

- `PASS` means only that the supplied evidence object satisfies this evaluator's structural and arithmetic checks.
- `BLOCKED` means one or more required facts are missing, inconsistent, false or below threshold.
- Neither result authorizes deployment, on-chain configuration, signing, broadcasting or live execution. Those actions require separate review and explicit user approval.
- A `PASS` is not proof of market profitability if the evidence's external observations, price sources, simulation or provenance are false or stale. Independent review remains mandatory.

## Current project status

The project Executor has not been deployed. Consequently, its live runtime, Venus authorization, borrower allowlist, actual caller authorization, exact deployed-call gas and realized repayment cannot currently be collected. The current gate must therefore remain `BLOCKED` for real operational evidence. No sample fixture in unit tests changes that status.
