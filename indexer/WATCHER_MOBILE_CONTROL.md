# Mobile and desktop watcher control

This page is a responsive control surface for the isolated, read-only Venus watcher:
`public/watcher-control.html`.

## Control semantics
- `GET /control` reports the persisted `monitoringEnabled` flag.
- `POST /control` accepts only `{"monitoringEnabled":true|false}` and requires a Bearer token.
- The Cron handler checks the flag before starting a new scan. Disabling monitoring does not cancel a cycle already in progress.
- `executionEnabled` is always false. There is no wallet, signing, approval, or transaction-broadcast path.

## Preview setup
1. Generate a random secret with at least 32 characters.
2. Set it only as a Cloudflare Worker secret named `WATCHER_CONTROL_TOKEN` on the isolated `bnb-liquidation-watcher-preview` Worker.
3. Do not put the secret in Git, HTML, query strings, screenshots, or chat.
4. Deploy this branch to the isolated Preview Worker only after review. Do not change Production Worker or D1.
5. Open the control page from the Preview static-site host or serve it from an approved same-origin host. The page calls the isolated watcher URL.

Until the secret is configured, status remains readable but POST changes fail closed with HTTP 503. The existing watcher continues its current behavior (enabled by default) so this change does not silently stop monitoring.

## Mobile app
No native Android project is present in the repository tree. This page is responsive and can be opened in a mobile browser or added to the home screen. Native APK integration requires the Android source project; no APK is rebuilt by this PR.
