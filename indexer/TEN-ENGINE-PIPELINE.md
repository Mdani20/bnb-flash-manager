# Ten-engine pipeline coordinator

This module defines the ten-stage dependency order and runs only adapters explicitly supplied by a caller.

## Safety and semantics
- Missing adapters are `not_configured`; dependent stages become `blocked`.
- An adapter must return a recognized successful status. A screening-only result such as `screened_profitable` does not unlock the Fork stage.
- Exceptions fail closed and block downstream stages.
- This module does not configure RPC credentials, access D1, send alerts, sign, or submit transactions.
- `execution` remains `disabled` and `transactionSubmitted` remains false.

## Stage order
1. Historical discovery
2. Multi-source RPC monitor
3. Borrower health scan
4. Liquidation permission audit
5. Oracle and DEX pricing
6. DEX route evaluation
7. Net-profit gate
8. Exact fork simulation
9. Evidence ranking
10. Deduplicated alerts

## Integration contract
Pass an `adapters` object keyed by stage ID. Each adapter receives `{ context, previous }` and must return an object with a status. Wire real existing modules as adapters only after their inputs and outputs are validated. The coordinator intentionally does not invent defaults for missing secrets, addresses, RPC providers, or economic limits.

Run tests with:
`node --test indexer/ten-engine-pipeline.test.mjs`
