# Multi-node Venus Monitoring Architecture

## Status

Design and rollout specification for PR #181. This document does not activate monitoring, deploy a Worker, change D1, or enable transaction execution.

## Operating model

Cloudflare remains the always-on coordinator and durable source of truth. User-owned devices are optional monitoring workers, not replacements for the coordinator:

- **Cloudflare Preview:** schedules, coordination, checkpoints, deduplication, candidate state, audit trail, and kill switch.
- **Desktop PC:** preferred user-owned worker for continuous read-only RPC/event processing while powered and online.
- **Laptop:** secondary worker for bounded independent verification and RPC-provider diversity; it must not duplicate an active lease.
- **Android phone:** observer/alerting console only in the first rollout. It sends heartbeats but cannot claim tasks; Android background execution, battery optimization, mobile data changes, and OS process suspension make it unsuitable as a guaranteed 24/7 worker.

## Required node protocol before device rollout

Each node must have a stable non-secret node ID, authenticated registration, heartbeat/lease, bounded task assignment, result acknowledgement, and an auditable last-seen timestamp. Task leases must expire and be reclaimable after node loss. A task must be idempotent and keyed by chain ID, block range, market set, and task type.

The coordinator must enforce:
- one active lease per task key;
- bounded block ranges and RPC/subrequest budgets;
- finality offset and reorg rewind;
- idempotent event/log deduplication;
- stale-result rejection;
- per-node rate limits and health scoring;
- no secrets in node logs or result payloads;
- explicit pause/kill switch.

The PR #181 coordinator implementation additionally enforces a streamed 20 KB request-body cap, a 12 KB result cap, 60 authenticated device requests per fixed minute, and 120 authenticated admin requests per fixed minute. Borrower/DEX tasks carry both a pinned block number and block hash; nodes must read that exact block from their RPC provider, and the coordinator rejects results whose number or hash differs from the task. These are code-level controls covered by unit tests, not evidence of a live Preview deployment or real-device validation.

Do not use KV read-modify-write as a distributed lock. Use a Durable Object (or another atomic coordinator) for lease ownership and task state.

## Work allocation

1. Cloudflare watcher remains the canonical cursor owner and continues bounded recent-event discovery.
2. Desktop nodes may receive independent, read-only verification tasks (RPC endpoint health, pinned-block account liquidity checks, and bounded DEX quote cross-checks).
3. Laptop nodes may verify a different provider or repeat only tasks whose lease has expired.
4. The phone receives alerts and can display node health; it does not own the canonical cursor.
5. Results are accepted only when they include task ID, node ID, chain ID, pinned block, provider, timestamp, and deterministic result hash.

Historical backfill remains a separate low-priority workflow. It must not consume the live monitor's RPC budget or block fresh candidate screening.

## Safety boundaries

- All device workers are read-only. They must not hold wallet private keys.
- No node may sign, submit, or broadcast a transaction.
- A shortfall signal is only a candidate for full position, liquidation-policy, flash-liquidity, DEX, exact-gas, and pinned-fork checks.
- No opportunity is actionable until exact net profit is strictly positive after gas, flash premium, swap fees, slippage, and reserve.
- Production Worker/D1 and mainnet contract state remain untouched until separately approved.

## Rollout gates

1. Implement coordinator lease/heartbeat/result APIs with Durable Object atomicity and authentication.
2. Add unit tests for duplicate claims, lease expiry, node disconnect, stale results, replay, reorg rewind, and kill switch.
3. Add a Node.js read-only worker compatible with Windows, Linux, macOS, and Termux; default to dry-run and no secrets in files.
4. Validate on Preview with synthetic tasks before connecting any real device.
5. Connect desktop first, laptop second, phone status/alerts last.
6. Compare RPC cost, candidate latency, missed heartbeats, and duplicate work against the Cloudflare-only baseline.
7. Keep multi-node mode disabled by default until the user explicitly enables it.

## Operational reality

A home device is not a dependable public server: power loss, sleep, router restarts, NAT, ISP changes, and mobile OS suspension can interrupt it. The Cloudflare coordinator must therefore continue operating safely when all user devices are offline. Multi-node capacity is an optional resilience and RPC-diversity layer, not a hard dependency.
