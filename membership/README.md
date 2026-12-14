# Membership setup

## Data model

- `membership_plans` is the source of truth for public plan pricing, duration and availability.
- `members` stores the current membership per wallet.
- `membership_payments` remains the payment audit table and keeps its existing schema.
- `payment_intents` stores short-lived payment requests. It is added by the additive migration below.

The Worker no longer reads plan prices from `PLAN_BASIC_USDT`, `PLAN_PRO_USDT` or similar variables.

## Apply the D1 migration before deploying the Worker

Run `membership/migration-001-payment-intents.sql` in the D1 SQL Console for database `bnb-venus-index`.

The migration:
- Creates `payment_intents` and its indexes if they do not exist.
- Inserts a requested plan only if it is missing.
- Sets Basic active and Pro/Contributor inactive.
- Does not delete or truncate any table or row.
- Does not overwrite existing plan names, prices or durations.

After running it, verify:

```sql
SELECT id, name, price_usdt, duration_days, active
FROM membership_plans
ORDER BY CASE id WHEN 'basic' THEN 1 WHEN 'pro' THEN 2 WHEN 'contributor' THEN 3 ELSE 4 END;
```

Expected initial values: Basic / 2 / 30 / 1; Pro / 5 / 30 / 0; Contributor / 10 / 30 / 0.

## Worker secrets

Configure these Worker secrets/variables before enabling payments:

- `PAYMENT_WALLET`: receiving wallet address on BNB Smart Chain.
- `ADMIN_TOKEN`: a long, randomly generated secret used only by the administrator.
- `PAYMENT_CONFIRMATIONS`: optional; defaults to 15.
- BNB RPC: this Worker currently uses the public BNB Chain RPC URL hardcoded in source; consider moving it to a secret/variable with a dedicated provider before production payment volume increases.

Do not put `ADMIN_TOKEN` in source code, HTML, GitHub, or a public environment variable. The admin page prompts for it at runtime and does not persist it in browser storage.

## Admin page

Open `admin.html` from the deployed static site. Enter the Worker `ADMIN_TOKEN`, load plans, then edit price, duration or active status and save each plan.

The Worker endpoint `POST /admin/membership/plans` requires `Authorization: Bearer <ADMIN_TOKEN>`. Public plan listing remains at `GET /membership/plans`.

## Deployment order

1. Review and merge this pull request.
2. Apply the D1 migration.
3. Configure `ADMIN_TOKEN` and confirm `PAYMENT_WALLET` and RPC settings.
4. Deploy the Worker code.
5. Open `/membership/plans` and verify the three plans.
6. Test the admin page and payment flow with a controlled test wallet before accepting production payments.

Do not deploy the Worker before applying the migration: the new code expects `payment_intents` to exist.


## Public membership and referral page

The static page is `/membership.html` (served from `public/membership.html`). The dashboard links to it.

Referral behavior in migration 002:
- A member receives a unique 16-character referral code after a verified first payment.
- New members may enter a referral code when creating a payment intent.
- The code is attributed only after the exact on-chain USDT transfer is confirmed.
- A wallet can be attributed only once; self-referrals and referrals for an already existing member are rejected.
- The member can view the code and confirmed referral count at `GET /membership/referral?wallet=...`.
- Referral tracking currently has no cash reward or discount.

Apply `membership/migration-002-referrals.sql` to D1 only after reviewing this change and before deploying the Worker. It creates separate referral tables and does not alter existing member, plan, payment, or device rows. The new page and Worker code must be deployed together after the migration is applied.
