# Venus Core Pool Read-only Indexer (BNB Chain)

This folder is the backend indexing milestone for BNB Flash Manager. It is deliberately read-only: no wallet connection, private key, signing, approvals, or transaction submission.

## Architecture

- Cloudflare Worker: HTTP read API plus a scheduled handler.
- Cloudflare D1: persistent cursor, market registry, unique candidate accounts, and event history.
- Venus API: discovers BNB Core Pool markets. The worker filters by the exact Core Pool Comptroller.
- BNB Chain RPC: fetches logs and block height. Use a reliable RPC URL as a Cloudflare Worker secret.
- Health scanner: checks each indexed candidate against the live Core Comptroller at one pinned finalized/safe block. A historical event only identifies a candidate; it is not a liquidation signal.

## Indexed events

The event decoder is isolated in `vtoken-events.js` and covered by unit tests. The four events use non-indexed address arguments in the event data: `Mint`, `Redeem`, and `Borrow` identify the account in ABI data word 0; `RepayBorrow` identifies the borrower in word 1 (word 0 is the payer). The indexer rejects malformed matching logs before cursor advancement, including unexpected topic layouts, wrong data lengths, invalid address padding, and malformed transaction metadata.

Use `GET /coverage` to inspect the immutable historical start block captured when indexing was initialized and the indexed cursor. Changing the environment variable later does not rewrite the original coverage boundary. This is deliberately not a claim of complete chain history: coverage is bounded by the chosen start block and the current cursor. A recent-window scan or a partial backfill must never be described as discovering every borrower.


The indexed event set is `Mint`, `Redeem`, `Borrow`, `RepayBorrow`, and `Transfer`. The first four contain non-indexed account arguments in ABI data; `Transfer` contains indexed `from` and `to` topics and contributes both non-zero participants. This broadens historical account discovery but does not establish that an address currently owes debt.

The current Venus Core vToken signatures include `Mint(address,uint256,uint256,uint256)` and `Redeem(address,uint256,uint256,uint256)` (the final word is `totalSupply`). Legacy vBNB still emits the original Compound signatures `Mint(address,uint256,uint256)` and `Redeem(address,uint256,uint256)`; the decoder supports both topic families and validates their distinct ABI lengths. `Borrow(address,uint256,uint256,uint256)`, `RepayBorrow(address,address,uint256,uint256,uint256)`, and ERC-20 `Transfer(address,address,uint256)` are also indexed. The legacy vBNB event signatures are confirmed by BNB Chain transaction logs for the deployed vBNB contract; do not assume one Mint/Redeem ABI layout applies to every market. Recheck deployed implementations when Venus upgrades markets.

## Opportunity scan continuation integrity

Opportunity screening is read-only and runs against a fixed block. A pending batch stores
its exact candidate-address snapshot and the next borrower/debt-collateral-pair/swap-path/router
indices. The cursor is reusable only when its block tag and candidate snapshot match the
saved continuation and every index is a safe non-negative integer within the applicable
range. A malformed or out-of-range cursor is a state-integrity error: propagate it, do not
convert it into an ordinary rejected borrower, do not advance the candidate offset, and do
not submit a transaction. The candidate offset advances only after the saved snapshot window
has completed. This preserves resumability without silently skipping or duplicating routes.

## D1 setup (use the existing project database)

Use the existing Cloudflare D1 database `bnb-venus-index` and bind it as `DB`.
Do **not** create a replacement database for this indexer. Apply `indexer/schema.sql`
to the existing database as an additive migration. It creates only the
`indexer_*` tables and indexes; it does not alter or delete `markets`,
`borrowers`, membership tables, plans, payments, or existing records.

Before applying the SQL, inspect the current D1 schema and confirm that none of
the `indexer_*` table names already exist with a different schema. Applying
the script is safe to repeat because it uses `IF NOT EXISTS`.

## Worker bindings and variables

A sample Wrangler configuration is provided in `wrangler.example.jsonc`. Replace its D1 ID placeholder with the ID of the existing `bnb-venus-index` database. Do not create a new database. The example includes a five-minute Cron Trigger for the eventual autonomous cycle. Do not activate/deploy that trigger until the existing D1 schema, verified start block, archive RPC, first manual chunk and executor configuration have passed the preflight gates below.

Required:
- `DB`: D1 database binding.
- `BSC_RPC_URL`: secret containing a BNB Chain RPC endpoint that supports `eth_getLogs`.
- `START_BLOCK`: verified historical start block. This must be selected from the earliest relevant market deployment block, or another explicitly chosen coverage boundary. Do not set it to zero without first estimating historical log volume and RPC limits.
- `ADMIN_TOKEN`: secret for the manual `POST /run-once` endpoint.
- Optional `CHUNK_BLOCKS`: default 100, clamped to 10–500.

After a successful manual test and review of RPC quota usage, enable the configured Cron Trigger. Each run indexes one bounded chunk, rotates through candidate health checks, then evaluates a bounded batch of liquidation pairs and approved DEX routes. A D1 lease prevents overlapping scheduled cycles.

## Endpoints

- `GET /health`: basic health.
- `GET /status`: cursor, indexed market count, and candidate count.
- `GET /candidates?limit=100`: recent candidate accounts.
- `POST /run-once`: manually process one chunk; requires `Authorization: Bearer <ADMIN_TOKEN>`.

## Important limitations before production

1. The event topic hashes must be copied from the canonical deployed BNB Core vToken ABI and independently verified.
2. Confirm the correct market deployment start block for every market. A single global start block earlier than all deployments is safe for coverage but may be expensive; per-market start blocks are a later optimization.
3. Backfill is incremental. It does not instantly discover every historical account.
4. The API's `borrowerCount` is an aggregate count, not a list of wallet addresses. The event indexer builds an event-participant set from historical `Mint`, `Redeem`, `Borrow`, `RepayBorrow`, and `Transfer` logs; this set is deliberately not called a verified borrower list. A participant may only have supplied, redeemed, or transferred vTokens. Completeness is bounded by the configured historical start block.
5. `getAccountLiquidity` shortfall is only a screening signal. Before acting on any candidate, enumerate its entered markets, read current debt/collateral balances and oracle prices at a pinned block, verify market pause status and liquidation rules, calculate repay/seize amounts, and simulate the exact transaction. This project does not execute liquidations.
6. Public RPC rate limits must stop the current run; do not recursively split a quota error into more requests.

## Current milestone

The code and D1 schema are committed, but the indexer is not yet deployed or connected to production D1. It is a separate read-only Worker that can share the existing `bnb-venus-index` D1 database; it does not replace the current public Worker. The indexer has been hardened to verify chain ID 56, prefer the RPC finalized block (or use a configurable finality depth), validate the returned log range, and avoid advancing the cursor after an RPC/log error.

Do not enable the Cron Trigger until all of the following are complete:
1. Apply the additive `indexer/schema.sql` migration to the existing D1 database.
2. Replace the D1 ID placeholder with the existing database ID and bind that same existing D1 database to the indexer Worker.
3. Configure `BSC_RPC_URL` and `ADMIN_TOKEN` as Worker secrets.
4. Verify every event topic against the deployed BNB Core vToken ABI.
5. Determine and document a historical `START_BLOCK` coverage boundary.
6. Run one small manual chunk and verify the event/account records before enabling Cron.

Start with `CHUNK_BLOCKS=10` and a verified start block. A full historical backfill may take many scheduled runs and depends on the RPC provider's log-query limits.


## Position and liquidation analysis engine (read-only)

The experimental `liquidation-engine.js` module adds:
- `readAccountPositions`: reads `getAssetsIn` from the Core Unitroller, then each entered market's `getAccountSnapshot`, vToken decimals, underlying address, and underlying decimals at one pinned block.
- `readAccruedAccountPositions`: starts with the same pinned-block snapshot, then calls each market's non-view `borrowBalanceCurrent(account)` and `exchangeRateCurrent()` through `eth_call`. Interest accrual executes only in the RPC call's ephemeral state; it does not persist a transaction or alter chain state. It returns accrued debt and exchange-rate-adjusted supply amounts for more accurate repay sizing.
- `calculateLiquidationPair`: computes the close-factor cap using integer floor division and asks the deployed Comptroller for seize-token results. If the full close-factor repay exceeds available collateral, it performs a bounded integer binary search to find the largest repay whose gross seizure fits. The deployed selector must be independently verified and supplied by the caller; it is intentionally not guessed in this module.
- `simulateNetProfit`: calculates net proceeds using integer base units, explicit gas limit/max fee, flash fee, swap fee, slippage, and a minimum-profit threshold.

The authenticated `POST /scan-position?account=0x...` endpoint returns accrued read-only position values at a finalized/safe block using `eth_call`; it does not write to D1. `POST /scan-health` now also stores same-block accrued debt/collateral snapshots in the additive `indexed_account_positions` table. `/candidates` is explicitly an event-participant list; `/health-candidates` returns only accounts with positive accrued debt, positive supplied collateral, and positive Comptroller shortfall at the same pinned block. Important: the Comptroller `getAccountLiquidity` view may use stored market accounting while the separate position reads simulate interest accrual, so the shortfall signal and accrued positions are not perfectly identical accounting views. Accounts whose position reads fail are counted as errors and are not promoted to borrower candidates. `getAccountLiquidity` and policy checks remain separate, and the endpoint is not a final liquidation authorization. For a native-asset vToken (such as BNB), configure `NATIVE_MARKETS_JSON` as an address-to-decimals JSON object; native markets are not treated as ERC-20 underlyings.

Important boundaries:
1. `getAccountSnapshot` is a stored snapshot. It is suitable for pinned-block screening, but transaction simulation must account for interest accrual and the exact transaction's state changes.
2. `getAssetsIn` only returns markets the account has entered. Historical event indexing is still required to find accounts; this does not enumerate all BNB Chain wallets.
3. The seize-token amount is gross protocol output. The live liquidation path may deduct protocol seize share, accrue interest, enforce close factor, pause flags, market listing, repay caps, and other checks. Do not treat gross seize tokens as net liquidator proceeds.
4. A collateral-limited pair is reduced to the largest repay amount whose gross seizure fits the available collateral; the result remains only eligible for further checks, not executable authorization. Never cap seized tokens while retaining a larger repay amount.
5. Profit simulation is a deterministic calculator, not an on-chain simulation. It requires externally verified, same-numeraire executable swap quotes, flash-loan fee, gas estimate and slippage assumptions. Missing inputs must make the opportunity non-actionable.
6. `readCoreMarketPrices` resolves the live Comptroller oracle and reads every requested vToken price at one pinned block. `calculateOpportunityEconomics` values the liquidator's post-treasury collateral share and repay amount in USD-WAD using the same-block oracle prices and collateral exchange rate, then subtracts explicit USD-WAD flash fee, gas, swap fee and slippage inputs. It fails closed when block tags differ or any price/exchange rate is zero. It does not fetch executable swap quotes or flash-loan fees itself.

The engine is not yet an execution system. It does not sign, approve, submit, or deploy transactions, and it does not claim that any candidate is currently liquidatable or profitable.

The unit tests in `liquidation-engine.test.mjs` cover integer profit arithmetic, threshold rejection, close-factor calculation, collateral-limited repay sizing, and insufficient-collateral handling. Run with:
```sh
node --experimental-default-type=module --test indexer/liquidation-engine.test.mjs
```


## Live Venus Core deployment verifier (read-only)

`venus-contract-verifier.js` adds a fail-closed, pinned-block preflight for the BNB Core Unitroller:
- verifies `eth_chainId == 56`;
- verifies non-empty runtime bytecode at the Unitroller;
- resolves `facetAddress(bytes4)` through the Unitroller's Diamond loupe and verifies non-empty code at the returned facet;
- checks the live route for `getAssetsIn` (`0xabfceffc`). Additional selectors can be supplied only after their exact BNB Core ABI signatures are confirmed for the deployed version.

The loupe selector is `facetAddress(bytes4)` (`0xcdffacc6`). The fixed-bytes argument is ABI-encoded left-aligned. The verifier deliberately does not hardcode any facet address: governance can replace selector assignments. It returns the facet addresses observed at the requested block.

Example integration (supply an RPC adapter that implements JSON-RPC and pin the block explicitly):

```js
const report = await verifyVenusCoreDeployment({
  rpc: jsonRpc,
  unitroller: "0xfD36E2c2a6789Db23113685031d7F16329158384",
  blockTag: "0x..."
});
```

The `live-verify-venus.mjs` runner queries a public BNB RPC, selects a block 15 confirmations behind the latest observed block, and executes the verifier read-only. The GitHub Actions workflow now runs this preflight after the unit tests. A successful run verifies only the Unitroller code and live `getAssetsIn` route. It does not read the close-factor value, market flags, oracle state, flash-loan whitelist, market flash-loan fees, liquidity, or swap quotes. A route existing is not proof of execution eligibility or profitability. Do not deploy or execute based on this report alone.

Run all indexer tests with:
```sh
node --experimental-default-type=module --test indexer/*.test.mjs
```


Do not assume legacy Comptroller selectors from Ethereum deployments are present on BNB Core. The current Venus Core documentation describes overloads for `liquidateCalculateSeizeTokens`; derive the exact selector from the deployed BNB Core ABI/version and confirm its route before passing it as an additional required selector. The close-factor getter must likewise be verified against the deployed ABI rather than inferred from a legacy interface.


## BNB Core Liquidator verifier (read-only)

`venus-liquidator-verifier.js` inspects the documented BNB Core Liquidator proxy at one fixed block. It:
- verifies chain ID 56 and bytecode at the documented proxy;
- reads the EIP-1967 implementation slot and verifies implementation bytecode;
- reads the live `comptroller()`, `vBnb()`, `vaiController()`, and `wBNB()` immutable getters and fails closed if they do not match the BNB Core deployment;
- reads `protocolShareReserve()`, `accessControlManager()`, `owner()`, `treasuryPercentMantissa()`, `minLiquidatableVAI()`, and `forceVAILiquidate()`;
- optionally reads `liquidationRestricted(borrower)` and `allowedLiquidatorsByAccount(borrower,liquidator)` when both addresses are provided.

The module computes Ethereum Keccak-256 selectors locally and has a unit test against the canonical ERC-20 `transfer(address,uint256)` selector. It does not use SHA3-256, which is not interchangeable with Ethereum Keccak-256.

Run the live, read-only preflight with:
```sh
node --experimental-default-type=module indexer/live-verify-venus-liquidator.mjs
```

The live runner selects a block 15 confirmations behind the latest block and reads only. The CI workflow now runs it after unit tests and the existing Unitroller route verifier.

Critical boundaries:
1. EIP-1967 implementation-slot resolution plus non-empty bytecode does not prove the implementation matches a particular verified source commit/compiler artifact. The report states this explicitly; source equivalence still needs bytecode verification.
2. The protocol share reserve address is compared with the official registry as an observation, not forced to match: governance may legitimately update the configured destination. The on-chain getter is authoritative for the inspected block.
3. Venus splits treasury share from the liquidation bonus portion, not from all seized collateral. The source calculation is `bonusAmount = seizedAmount * (effectiveIncentive - 1e18) / effectiveIncentive`, then `treasuryAmount = bonusAmount * treasuryPercentMantissa / 1e18`. The remainder is the liquidator's gross vToken share before any redemption/swap costs.
4. `forceVAILiquidate` and `minLiquidatableVAI` are configuration only. Eligibility also depends on live VAI debt, forced-liquidation flags, market listing/pause state, restrictions, and the exact implementation behavior.
5. This verifier does not inspect borrower debt, account liquidity, close factor, market caps, oracle prices, effective liquidation incentive, flash-loan permissions/fees, DEX liquidity, gas, or net profit. It does not simulate or submit a transaction.

A passing preflight is not transaction authorization, profitability evidence, or approval to deploy. No production Worker or D1 resources are changed by this module.


## Live BNB Core market and oracle inspector (read-only)

`venus-market-inspector.js` adds a pinned-block reader for the upgraded BNB Core Diamond:
- resolves live facets with `facetAddress(bytes4)` before relying on each application selector;
- requires the live `markets(address)` and borrower-aware `liquidateCalculateSeizeTokens(address,address,address,uint256)` routes; it also probes `liquidateBorrowAllowed(address,address,address,address,uint256)` with a zero-repay `eth_call`, because the selector may not appear in the Diamond loupe; it decodes the seven documented `markets(address)` return fields (listed, collateral factor, Venus flag, liquidation threshold, liquidation incentive, pool ID, borrow allowed);
- checks optional live routes for `getAccountLiquidity(address)`, `getAssetsIn(address)`, `getEffectiveLiquidationIncentive(address,address)`, `actionPaused(address,uint8)`, `isForcedLiquidationEnabled(address)`, `isForcedLiquidationEnabledForUser(address,address)`, and `protocolPaused()`;
- resolves the active Diamond implementation from Unitroller storage slot 2, verifies the configured `liquidatorContract` in slot 37 matches the documented Liquidator proxy, then reads inherited `oracle` and `closeFactorMantissa` from slots 4 and 5; reads `liquidatorContract` from slot 37 and accounts for Solidity packing of the pause-guardian address with four booleans; verifies the oracle has code and reads `getUnderlyingPrice(vToken)` at the same block;
- when a borrower is supplied, reads account liquidity, entered markets and the borrower/market-specific effective liquidation incentive and forced-liquidation flag if those selectors are routed;
- reads market-wide forced-liquidation flags and protocol-wide pause state from the verified storage layout;
- checks the live `executeFlashLoan` route, global flash-loan pause flag, and whether the configured Liquidator proxy is authorized; reads each market's `isFlashLoanEnabled`, `flashLoanFeeMantissa`, `flashLoanProtocolShareMantissa`, and `getCash` values.

The companion `live-verify-venus-markets.mjs` uses the Venus API only to discover candidate BNB Core market addresses. It also requires the current borrower-aware seize-calculator selector to be routed before the report can pass. Every selected market is then checked against the Unitroller's on-chain `markets(address)` result at a block 15 confirmations behind the latest block. API symbols are labels only, not proof of listing, risk configuration, price or eligibility.

Run:
```sh
node --experimental-default-type=module indexer/live-verify-venus-markets.mjs
```

The current Venus documentation identifies the BNB Core Diamond and notes that VIP-672 replaced MarketFacet; the first stable release containing that MarketFacet is v10.4.0. Therefore, never assume that older v10.3.0 ABI pages or legacy selectors are installed. The inspector queries the live selector map and treats missing optional selectors as unavailable. The public getter selectors for `oracle()`, `closeFactorMantissa()`, `protocolPaused()`, and the forced-liquidation mappings are not routed at the inspected deployment, so the module reads their values from the inherited storage layout documented in `ComptrollerStorage.sol` after checking the active implementation pointer and code. Mapping keys are derived with Ethereum Keccak-256 and ABI-encoded keys. See the official [Comptroller reference](https://docs-v4.venus.io/technical-reference/reference-core-pool/comptroller), [MarketFacet reference](https://docs-v4.venus.io/technical-reference/reference-core-pool/comptroller/diamond/facets/market-facet), and [Resilient Oracle reference](https://docs-v4.venus.io/technical-reference/reference-oracle/resilient-oracle).

Important boundaries:
1. A listed market with nonzero oracle price is not automatically liquidatable. The exact borrower must have shortfall at execution time, and both borrowed and collateral markets must pass live liquidation/pause/policy checks.
2. `getAccountLiquidity` is a screening result; it does not by itself establish the precise repay amount, seize amount, accrued debt or available collateral.
3. Raw oracle price units are returned without conversion. Correct token-decimal normalization, oracle source configuration, staleness/fallback behavior and price validation are still required before USD valuation. Oracle read failures and zero prices are explicit per-market statuses.
4. Close factor is read from the documented inherited storage slot; borrower-specific effective liquidation incentive is reported only if its exact selector is routed. Liquidation pause, forced-liquidation flags and `protocolPaused` are read only if their exact selectors are routed; otherwise they are explicitly unavailable and the candidate must remain non-actionable.
5. The zero-repay `liquidateBorrowAllowed` probe is only a selector/callability check; its returned policy error code is expected for the dummy borrower and is not a real eligibility result. The borrower-aware seize calculator is still a pre-calculation only. It does not establish that `Liquidator.liquidateBorrow` will pass every live policy check, nor does it simulate the entire transaction.
6. Flash-loan configuration reads are not a complete executor authorization check. A custom executor must be separately allowlisted in `authorizedFlashLoan`, and `onBehalf` must be the caller or an approved delegate. The flash-loan receiver must implement the expected callback and approve exact repayment.
7. This stage does not execute flash loans, perform swaps, estimate gas, fork-simulate the Liquidator call, or calculate a final net-profit number.
8. No D1 schema, production Worker, user/payment table, or live transaction is changed by this inspector.


### VToken transfer-based candidate discovery

The event indexer also watches the standard ERC-20 `Transfer(address,address,uint256)`
event emitted by VTokens. It validates both indexed address topics and the amount
word, then records both non-zero sender and recipient as account candidates. Mint and
burn transfers record only the non-zero participant. This captures accounts that
receive or transfer vToken collateral without emitting their own Mint or Borrow event. Transfer indexing improves discovery but does not prove complete borrower
coverage: accounts that already held vTokens before the configured `START_BLOCK`,
and transfer senders that have no other indexed activity, may still be absent from
the candidate set. Full historical holder discovery requires a verified historical
Transfer backfill or a separate on-chain holder source. The scanner must not describe
the event-derived candidate set as all Venus borrowers.

## Verified per-market historical start-block discovery

Do not guess a global `START_BLOCK` from a symbol, API response, deployment date, or an unrelated market. The read-only helper `discover-market-start-blocks.mjs` derives the first code-bearing block for each currently discovered BNB Core market:

```sh
node --experimental-default-type=module indexer/discover-market-start-blocks.mjs > market-start-blocks.json
```

The script:
- verifies `eth_chainId == 56`;
- discovers BNB Core market addresses from the Venus API (metadata only);
- pins the scan to the RPC `finalized` block when supported, otherwise latest minus a bounded confirmation depth;
- binary-searches `eth_getCode(address, blockTag)` for each market with concurrency limited to two;
- verifies runtime code exists at the reported deployment block and is absent at the preceding block;
- emits a JSON manifest to stdout and performs no D1 writes, transactions, deployments, or contract calls that mutate state.

Set `BSC_RPC_URLS` to a comma-separated list of archive-capable BNB RPC endpoints if the public defaults do not retain historical state. `BSC_RPC_URL` is also accepted. The script stops on unresolved/non-transient RPC failures; it does not invent a boundary. Transient provider failures are retried across endpoints with bounded backoff. The discovery workflow also reads the optional GitHub Actions repository secrets `BSC_ARCHIVE_RPC_URLS` (comma-separated) or `BSC_ARCHIVE_RPC_URL`; configured endpoints are tried before public fallbacks. The default public endpoints may still reject old state. If that happens, add a genuine BNB archive RPC URL as one of those repository secrets under **Settings → Secrets and variables → Actions**; do not paste an API-token URL into chat. Errors indicating pruned state or a recent-block-only endpoint cause the runner to rotate to the next provider.

The manifest is a candidate coverage boundary, not proof that historical event logs can be fetched successfully. Before using any boundary for indexing, review the complete output, verify every market address against the on-chain Core Comptroller at the same pinned block, and perform a small `eth_getLogs` range test for each market/provider. A provider may support historical `eth_getCode` but impose a different `eth_getLogs` retention or range limit.

The existing Worker currently has one global cursor and one configured `START_BLOCK`. This discovery script intentionally does not alter that behavior. Per-market cursors and per-market atomic coverage accounting must be implemented and tested before combining markets with different deployment blocks. Until then, do not set production `START_BLOCK` from a partial or unreviewed manifest.

Run its deterministic tests with the normal indexer test command:
```sh
node --experimental-default-type=module --test indexer/market-start-blocks.test.mjs
```



## Verified per-market historical event backfill

`historical-backfill.mjs` is an offline, read-only backfill runner. It does not write to D1, call the Worker ingest endpoint, sign transactions, or submit transactions. It requires a reviewed JSON manifest with one deployment block per BNB Core market:

```json
{
  "chainId": 56,
  "markets": [
    { "address": "0x...", "symbol": "vTOKEN", "deploymentBlock": 12345678 }
  ]
}
```

For each market, the runner verifies the declared deployment boundary by requiring no runtime code at `deploymentBlock - 1` and non-empty runtime code at `deploymentBlock`. This requires an RPC provider with historical `eth_getCode` support. A failure to prove this boundary aborts that market; the runner does not guess a block.

Run from the repository root:

```sh
BSC_RPC_URL="https://your-bnb-rpc" node indexer/historical-backfill.mjs --manifest ./venus-markets.json --checkpoint ./venus-backfill-checkpoint.json --chunk-blocks 2000
```

The runner verifies chain ID 56, prefers the RPC `finalized` block (otherwise uses `FINALITY_BLOCKS`, default 30), scans each market separately from its declared deployment block, and validates every returned log against the event decoder. It adaptively splits only explicit log-range/response-size errors. Rate limits and transient RPC failures stop the current run; a checkpoint is advanced only after a complete chunk. Resume by re-running with the same manifest and checkpoint. The checkpoint is a local JSON file, not a D1 or production resource. It is bound to a deterministic fingerprint of the full market/deployment-block manifest, and stores each completed chunk together with its candidate addresses. This is required so a resumed run can reconstruct the complete candidate set instead of silently losing candidates from chunks completed before an interruption. Do not edit the manifest between resume attempts; a mismatch is rejected. Older cursor-only checkpoints that have already advanced cannot be resumed safely because they do not contain the historical candidate list.

The JSON report states the exact start/end block and chunk status for every market, unique event-derived candidates, RPC attempts, and range splits. A report's `coverageComplete` means only that all configured market ranges were read through the reported safe block; it does not prove every historical account is a current borrower or collateral holder. Merge candidate sets across markets, then perform pinned-block on-chain health/position checks before classifying accounts as active debtors, collateral suppliers, or liquidation candidates.

The deployment-block manifest must be independently reviewed and sourced from reliable chain history before a backfill is treated as complete. This runner verifies the code transition at the declared boundary; it does not discover deployment blocks automatically. Do not use a partial report as complete protocol-wide borrower coverage.


## Fixed-block candidate health and position scan

After the historical backfill report is complete, `scan-candidate-health.mjs` can deduplicate its event-derived candidate addresses and inspect each account at one explicit block. It reads aggregate Comptroller liquidity/shortfall and accrued positions from the account's entered markets using pinned-block `eth_call` only. Errors are retained as `scan_error`; they are never classified as healthy.

Example:

```sh
BSC_RPC_URL="https://your-bnb-archive-rpc" node indexer/scan-candidate-health.mjs --candidates ./historical-backfill-report.json --block 12345678 --concurrency 2
```

For native-asset markets, provide a local JSON file mapping vToken addresses to underlying decimals and pass `--native-markets ./native-markets.json`. Select the block explicitly from the backfill report's `safeBlock` or another independently verified finalized block. All liquidity and position calls in this scan use that exact block tag.

The report separates:
- aggregate account health: `healthy`, `shortfall`, or `protocol_error`;
- debt-bearing entered markets and collateral-bearing entered markets;
- failed account scans, which remain `scan_error`;
- input candidate count and deduplicated unique account count.

The position details use `getAssetsIn(account)`; aggregate liquidity is read separately from the Comptroller and is the health signal. This scan does not establish transaction-level liquidation permission, close-factor sizing, executable DEX quotes, gas costs, flash-loan authorization, or net profit. It writes only JSON to stdout and makes no D1 writes or transactions.

Run tests with:

```sh
node --experimental-default-type=module --test indexer/scan-candidate-health.test.mjs
```


## Conservative BNB Core opportunity screening

`opportunity-evaluator.js` combines existing pinned-block position, liquidation-pair, market, liquidator and oracle snapshots with externally verified borrower-policy, executor-authorization, DEX-quote and gas-estimate inputs. It screens one borrower + debt market + collateral market pair.

The evaluator fails closed unless all snapshots use the exact same block tag. It also requires:
- positive borrower shortfall and a successful borrower-specific liquidation policy result;
- no borrower restriction, a verified liquidator allowlist result, and a completed VAI eligibility check;
- explicit protocol, liquidation and seize pause states; complete market-wide and borrower-specific forced-liquidation flags;
- a verified custom executor authorization at the same block;
- enabled flash loans and sufficient cash in the debt market;
- the exact redeemable collateral amount as the DEX quote input, with the minimum output denominated in the borrowed underlying asset;
- DEX fees and slippage already reflected in the quote's minimum output;
- a pinned gas limit, maximum gas price and native-asset USD price.

Example call shape:

```js
const result = screenVerifiedCoreOpportunity({
  blockTag,
  borrower,
  borrowedMarket,
  collateralMarket,
  positions,             // readAccruedAccountPositions(...)
  pair,                  // calculateCoreLiquidationPair(...)
  marketSnapshot,        // inspectVenusCoreMarkets(..., borrower)
  liquidatorSnapshot,    // verifyVenusLiquidator(...)
  prices,                // readCoreMarketPrices(...)
  borrowerPolicy,        // same-block borrower restriction, VAI and policy-hook checks
  executorAuthorization,// same-block authorizedFlashLoan check for the custom executor
  swapQuote,             // exact-input DEX quote; fees/slippage included in amountOutMinRaw
  gasQuote,              // conservative gas and BNB USD price
  minimumProfitUsdWad
});
```

The evaluator returns `screened_profitable` or `screened_not_profitable`, but always sets `verified: false` and `alertEligible: false`. The autonomous Worker now connects the evaluator to a bounded scheduled scan, D1 opportunity snapshots and the `GET /opportunities` read endpoint. It still does not send Telegram opportunity alerts or submit transactions. A fork simulation of the exact Liquidator + flash-loan + redemption + swap path, with transaction-time state revalidation, is required before any candidate can be called transaction-verified. A missing VAI check, custom executor allowlist proof, DEX quote, gas quote or other required field prevents a positive screen.


## Autonomous flash-loan opportunity scanner

The market universe and historical deployment boundaries are discovered from the pinned BNB Core Comptroller, not the Venus HTTP markets API. The integrated scheduled pipeline is documented in [AUTONOMOUS_FLASHLOAN_SCANNER.md](../docs/AUTONOMOUS_FLASHLOAN_SCANNER.md). It enumerates positive-debt / positive-collateral market pairs for event-derived shortfall accounts, tries direct and one-bridge V2 routes on explicitly allowlisted routers, builds the exact executor calldata for pinned gas estimation, and stores route results in the additive `indexed_opportunity_checks` table.

The scanner is deliberately fail-closed. It returns `not_configured` until a reviewed executor address, authorized operator, reviewed DEX router allowlist, positive minimum net-profit threshold, gas fee cap, maximum gas limit and maximum repay notional are configured. The Venus Core executor also requires its own live `authorizedFlashLoan` mapping entry; the local fork test overrides this mapping and does not prove mainnet authorization. The existing BStockLiquidator is operator-gated and bStock-specific, not a permissionless general fallback. Even `screened_profitable` is only a fixed-block estimate: transaction signing and submission remain disabled. The existing Worker and production D1 have not been changed.
