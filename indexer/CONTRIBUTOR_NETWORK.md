# Cloud + device contributor network — phase 1

## Intended operating model

- The cloud watcher remains the always-on baseline when no customer device is online.
- Windows and Android agents run the same read-only discovery and candidate-validation protocol.
- The coordinator assigns bounded tasks and uses exclusive leases with monotonically increasing fencing tokens. A stale worker must not be able to publish a result after its lease expires.
- Cloud discoveries are platform monitoring only. They do not earn a device-contributor share.
- A device can earn only when its own valid discovery is the first accepted claim for a liquidation episode and that episode later maps to a confirmed trade with positive realized net profit.
- Connected/online devices and devices doing generic background work earn no share.

## Attribution identity

An opportunity key is the tuple:

`chainId:borrower:debtMarket:collateralMarket:episodeId`

The `episodeId` must be assigned by the trusted scanner when a new shortfall episode is established. It must not be supplied as an arbitrary client timestamp. Block height is retained as evidence but is not part of the key, so two scanners observing the same episode at adjacent blocks cannot claim two rewards.

The coordinator must atomically insert the first valid claim and preserve its server receive time. Client timestamps are never authoritative. Duplicate claims return the original claimant and do not create a second reward.

## Settlement

- The trade must be confirmed and completed.
- The amount used is realized net profit in the profit token's integer base units.
- Gas, flash-loan fees, DEX fees, slippage, relayer fees and other execution costs must already be deducted.
- Share basis points are fixed and disclosed before a user's participation period; phase-1 validation caps the contributor share at 50%.
- Settlement creates an idempotent payable ledger entry only. It does not sign, transfer, or broadcast a payout.
- No positive realized net profit means no contributor payment.

## Security and deployment gates

This phase supplies deterministic validation and accounting primitives only. It does not expose public enrollment or payout endpoints. Before enabling customer devices, implement:
1. User accounts and verified subscription entitlements.
2. Per-device credentials, revocation, heartbeat and software-version checks.
3. A Durable Object single-writer coordinator for atomic leases, fencing tokens, first-claim arbitration and idempotent settlement records. KV alone is not a safe atomic lock.
4. Android foreground-service and Windows background-agent packaging.
5. Abuse controls, quotas, privacy notice, terms, tax and financial-services legal review.
6. Independent review of payout accounting and security.

The existing cloud watcher remains read-only. No Production Worker/D1 changes, deployments, transaction signing, approvals, or broadcasts are included.
