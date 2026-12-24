# Windows + Android cooperative compute plan

## Operating contract

The cloud Preview watcher remains the authoritative always-on discovery service. A phone or PC is an optional, opt-in helper; the server must continue operating when every customer device is offline.

Device work is restricted to deterministic, read-only tasks such as:
- recomputing a candidate's debt/collateral pair combinations from a pinned snapshot;
- validating decoded event/account data and reporting inconsistencies;
- running bounded arithmetic and route pre-screening against server-supplied, pinned inputs;
- independently rechecking a server-generated candidate before it is promoted to the next server-side validation stage.

The server independently re-reads all chain state, verifies task identity and block hash, applies protocol permission checks, obtains current DEX quotes and gas estimates, and runs the final fork simulation. A device result is never accepted as transaction authorization.

## Device roles

### Windows
A signed, user-installed background agent is the target. It runs only while explicitly enabled, exposes pause/stop controls, and applies CPU, memory, bandwidth, and thermal limits. It should use an OS-supported background mechanism rather than a hidden browser tab.

### Android
A signed Android app using a user-visible foreground service is the target. It must obey Android battery/background restrictions, stop when the user pauses it, and reduce or stop work on low battery, thermal pressure, metered data, or loss of network. It must not attempt hidden persistence or accessibility-based control.

### Shared client protocol
- Device enrollment is service-mediated; each device receives its own revocable random credential.
- Device identity is derived from the credential, never from a client-supplied device ID.
- Work is bounded by server-issued task leases, expiry, and monotonically increasing fencing tokens.
- The server accepts at most one first-discovery claim per liquidation episode; duplicates are idempotent.
- Client timestamps and self-reported profitability are untrusted.
- Heartbeats, online time, generic scanning, and unused compute do not earn rewards.
- A contributor share is recorded only after a confirmed trade has positive realized net profit after all costs. The current settlement component records a payable ledger; it does not transfer funds.

## Security and privacy
- No seed phrase, private key, wallet connection, token approval, signing, or transaction broadcast is present in the device compute role.
- Never send RPC credentials or server secrets to a device. Clients receive only bounded public task inputs.
- Do not upload personal files, browsing history, contacts, location, or unrelated device data.
- Enforce per-account device limits, task quotas, rate limits, revocation, software-version checks, signed releases, and abuse monitoring before public enrollment.
- Make participation opt-in and disclose CPU/battery/network use before starting.

## Current implementation status

Already present in the repository:
- per-device credential hashing and revocation primitives;
- Durable Object leases, fencing tokens, first-claim arbitration, and idempotent settlement ledger;
- a two-minute read-only cloud watcher;
- a new bounded fresh-block scan endpoint that uses the watcher's KV borrower list and does not depend on stale D1 health rows.

Not yet shipped:
- native Windows agent and installer;
- Android foreground-service client and APK;
- device task publication/dispatch endpoint and client heartbeat UI;
- account/subscription enrollment flow and production-grade abuse controls.

Therefore Windows and Android participation is **designed and gated, not yet active on installed devices**. Do not represent a phone or PC as contributing until its signed client is installed, explicitly enabled, authenticated, and receiving bounded tasks. Keep the existing cloud watcher independent of those clients.
