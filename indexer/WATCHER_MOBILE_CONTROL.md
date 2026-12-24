# Mobile and desktop watcher control

This page is a responsive control surface for the isolated, read-only Venus watcher:
`public/watcher-control.html`.

## Control semantics
- `GET /control` reports the persisted `monitoringEnabled` flag.
- `POST /control` accepts only `{"monitoringEnabled":true|false}` and requires a Bearer token.
- The Cron handler checks the flag before starting a new scan. Disabling monitoring does not cancel a cycle already in progress.
- `executionEnabled` is always false. There is no wallet, signing, approval, or transaction-broadcast path.

## Fresh opportunity screening
The Preview indexer exposes an admin-only `POST /scan-watcher-candidates?limit=20` endpoint. It reads the watcher's KV shortlist, refreshes each selected account's Comptroller health and accrued positions at one safe block, then passes only same-block shortfall accounts to the existing opportunity evaluator. The batch limit is 1–25 and health-check concurrency is capped at two. Health screening does not write D1; only meaningful opportunity-check results are batch-persisted. It never uses the stale historical D1 health rows as current candidates.

The endpoint requires the Preview `ADMIN_TOKEN`, shared master control enabled, the shared `WATCHER_STATE` KV binding, and the opportunity evaluator's executor/router/risk configuration. Missing executor or risk settings fail closed; the endpoint does not enable execution.

## Preview setup
1. Generate a random secret with at least 32 characters.
2. Set it only as a Cloudflare Worker secret named `WATCHER_CONTROL_TOKEN` on the isolated `bnb-liquidation-watcher-preview` Worker.
3. Do not put the secret in Git, HTML, query strings, screenshots, or chat.
4. Deploy reviewed changes to isolated Preview Workers only. Do not change Production Worker or D1.
5. Open the control page from the Preview static-site host or serve it from an approved same-origin host.

Until the secret is configured, status remains readable but POST changes fail closed with HTTP 503. The existing watcher continues its current behavior (enabled by default) so this change does not silently stop monitoring.

## Windows and Android compute clients
The watcher control page is responsive and can be opened in a mobile browser or added to the home screen. That is not equivalent to a native background agent. The repository's Windows background agent and Android foreground-service app have not yet been packaged; see `indexer/DEVICE_COMPUTE_AGENT_PLAN.md`. The cloud watcher does not require either device to remain online.
