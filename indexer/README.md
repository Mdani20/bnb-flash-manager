# Venus Core Pool Read-only Indexer (BNB Chain)

This folder is the backend indexing milestone for BNB Flash Manager. It is deliberately read-only: no wallet connection, private key, signing, approvals, or transaction submission.

## Architecture

- Cloudflare Worker: HTTP read API plus a scheduled handler.
- Cloudflare D1: persistent cursor, market registry, unique candidate accounts, and event history.
- Venus API: discovers BNB Core Pool markets. The worker filters by the exact Core Pool Comptroller.
- BNB Chain RPC: fetches logs and block height. Use a reliable RPC URL as a Cloudflare Worker secret.
- Frontend: requests candidate addresses from `/candidates`, then checks each address against the live Comptroller. A historical event only identifies a candidate; it is not a liquidation signal.

## Indexed events

The intended event set is `Mint`, `Redeem`, `Borrow`, and `RepayBorrow`. These capture accounts interacting with the vToken markets more comprehensively than Borrow-only scanning.

**Important implementation gate:** before deploying, fill the four `EVENT_TOPICS` values in `worker.js` from the canonical BNB Core vToken ABI. The worker intentionally refuses to advance its cursor until all four are valid. Do not guess event topic hashes.

## D1 setup

Run `schema.sql` against a new D1 database.

## Worker bindings and variables

Required:
- `DB`: D1 database binding.
- `BSC_RPC_URL`: secret containing a BNB Chain RPC endpoint that supports `eth_getLogs`.
- `START_BLOCK`: verified historical start block. This must be selected from the earliest relevant market deployment block, or another explicitly chosen coverage boundary. Do not set it to zero without first estimating historical log volume and RPC limits.
- `ADMIN_TOKEN`: secret for the manual `POST /run-once` endpoint.
- Optional `CHUNK_BLOCKS`: default 100, clamped to 10–500.

Suggested Cron Trigger: every 5 minutes (`*/5 * * * *`). Each run indexes one bounded chunk and stores its cursor, so it can continue incrementally without rescanning previous blocks.

## Endpoints

- `GET /health`: basic health.
- `GET /status`: cursor, indexed market count, and candidate count.
- `GET /candidates?limit=100`: recent candidate accounts.
- `POST /run-once`: manually process one chunk; requires `Authorization: Bearer <ADMIN_TOKEN>`.

## Important limitations before production

1. The event topic hashes must be copied from the canonical deployed BNB Core vToken ABI and independently verified.
2. Confirm the correct market deployment start block for every market. A single global start block earlier than all deployments is safe for coverage but may be expensive; per-market start blocks are a later optimization.
3. Backfill is incremental. It does not instantly discover every historical account.
4. The API's `borrowerCount` is an aggregate count, not a list of wallet addresses.
5. Before acting on any candidate, query the current Comptroller state and verify market pause status, prices, repay amount, collateral, and transaction simulation. This project does not execute liquidations.
6. Public RPC rate limits must stop the current run; do not recursively split a quota error into more requests.

## Current milestone

This is a deployment blueprint and guarded indexer scaffold. It is not yet live or connected to the existing Cloudflare Worker. Do not enable the Cron Trigger until the ABI topics and start block have been verified.
