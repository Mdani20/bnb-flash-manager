# Ten-engine pipeline coordinator

The coordinator defines the ten-stage dependency order and runs only adapters explicitly supplied by a caller.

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

Missing adapters are `not_configured`; dependent stages become `blocked`. Exceptions fail closed. A screening-only result such as `screened_profitable` cannot unlock the Fork stage. The coordinator does not configure credentials, access D1, send alerts, sign, or submit transactions. Execution remains disabled.

Integration: pass an `adapters` object keyed by stage ID. Each adapter receives `{ context, previous }` and must return an object with a status. Wire real modules only after validating their interfaces and configuration. No defaults are invented for RPCs, addresses, or economic limits.

Test: `node --test indexer/ten-engine-pipeline.test.mjs`
