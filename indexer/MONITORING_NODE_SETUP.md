# Read-only monitoring node setup

## Current scope

This agent is a Preview-only, read-only worker. It does not contain a wallet, private key, signer, transaction builder, or transaction submission path. Desktop and laptop roles can claim bounded tasks; Android is enrolled as an observer and only sends heartbeats. The node never controls the canonical Venus watcher cursor or historical backfill checkpoint.

The coordinator API is exposed through the Preview indexer Worker at:

`https://bnb-liquidation-watcher-preview.mohsendani20.workers.dev/nodes`

The API remains unavailable until the Preview Worker is deployed with the `MONITORING_COORDINATOR` Durable Object migration and the Preview configuration is verified.

## Enrollment

Use the authenticated Preview admin token locally. Do not paste it into chat, commit it, or place it in a script file.

Windows PowerShell:

```powershell
$env:WATCHER_CONTROL_TOKEN = "<PREVIEW_WATCHER_CONTROL_TOKEN>"
$body = @{ nodeId = "desktop-node-01"; role = "desktop" } | ConvertTo-Json
$result = Invoke-RestMethod -Method Post -Uri "https://bnb-liquidation-watcher-preview.mohsendani20.workers.dev/nodes/admin/enroll" -Headers @{ Authorization = "Bearer $env:WATCHER_CONTROL_TOKEN" } -ContentType "application/json" -Body $body
$env:MONITORING_DEVICE_TOKEN = $result.deviceToken
```

For the laptop, use a distinct ID and role `laptop`. For Android, use role `android-observer`; it cannot claim work.

The returned device token is shown once. Store it in the local OS environment/secret store. If lost, revoke the node and enroll it again.

## Run on Windows, Linux, macOS or Termux

Install Node.js 18 or newer, then obtain the repository branch containing this PR and run:

```sh
node indexer/monitoring-node.mjs
```

Set these environment variables before starting:

- `MONITORING_URL=https://bnb-liquidation-watcher-preview.mohsendani20.workers.dev/nodes`
- `MONITORING_DEVICE_TOKEN=<one-time-enrollment-token>`
- `BSC_RPC_URLS=<read-only-RPC-URL-1>,<read-only-RPC-URL-2>`

For PowerShell, set them with `$env:NAME = "value"`. For Termux, install Node.js using its package manager and set the same variables in the current shell. Avoid putting credentials in shared shell history.

## Supported task types

- `rpc_health`: verifies chain ID 56 and reads the latest block.
- `borrower_health`: calls Venus Comptroller `getAccountLiquidity` at a specified pinned block. This is only a health signal, not proof of debt/collateral positions, liquidation permission or profitability.
- `dex_quote_check`: performs a bounded read-only `eth_call` against the supplied router/calldata at a pinned block. The returned bytes require independent decoding and validation.

Tasks are limited to BNB Chain, request bodies are capped while streaming (20 KB), results are capped (12 KB), and authenticated devices/admins are rate limited (60/120 requests per fixed minute). Borrower/DEX tasks include a pinned block number and hash; the node verifies that exact block against its RPC provider before running the read-only call, and the coordinator checks the returned hash again. Each task uses an expiring lease with a fencing token. A failed node task is reclaimed after its lease expires. Duplicate task IDs are idempotent.

## Operations

- Heartbeat: `POST /nodes/node/heartbeat`
- Claim next task: `POST /nodes/node/next`
- Submit result: `POST /nodes/node/complete`
- Enroll node (admin): `POST /nodes/admin/enroll`
- Revoke node (admin): `POST /nodes/admin/revoke`
- List nodes (admin): `GET /nodes/admin/nodes`
- Inspect task results (admin): `GET /nodes/admin/tasks`
- Enqueue bounded task (admin): `POST /nodes/admin/tasks`

All node requests use `Authorization: Device <device-token>`. Admin requests use `Authorization: Bearer <Preview ADMIN_TOKEN>`.

## Safety and availability

- Keep device tokens private and use a different token per device.
- Never configure wallet keys on a monitoring node.
- Keep nodes on read-only RPC endpoints.
- The coordinator and cloud watcher remain authoritative when all devices are offline.
- Do not enable production or mainnet execution from this agent.
- Do not treat a node result as an executable liquidation opportunity; the main pipeline must independently reconcile positions, policy, flash liquidity, DEX output, exact gas and net profit.
