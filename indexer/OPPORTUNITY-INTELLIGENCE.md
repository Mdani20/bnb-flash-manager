# Opportunity intelligence and evidence triage

This layer ranks candidate evidence without changing the existing scanner or enabling execution.

- Freshness is checked against a caller-supplied current block.
- A positive scanner estimate is classified as `fork_simulation_required`, never as verified.
- Only an explicit passed fork result with positive net profit above the configured minimum is classified `fork_positive`.
- Missing, stale, rejected, zero-profit, or negative-profit evidence cannot qualify.
- All classifications keep `execution: disabled` where a positive screening result exists.

This is a triage component, not a transaction builder, authorization source, or profitability oracle. Callers must provide canonical fixed-block values and independently validated fork evidence.
