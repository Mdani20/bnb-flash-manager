# Telegram opportunity alerts

This module is a delivery adapter only. It does not discover borrowers, price collateral,
calculate liquidation profitability, deduplicate alerts, or execute transactions.

## Required Cloudflare Worker secrets

- `TELEGRAM_BOT_TOKEN`
- `TELEGRAM_CHAT_ID`

Set both as encrypted Worker secrets. Never commit them or paste them into chat.

## Safety gate

`sendTelegramOpportunityAlert` sends only when the caller supplies all of:
- `verified: true`
- `chainId: 56`
- `status: "profitable"`
- a safe-integer `blockNumber`
- finite `netProfitUsd > 0`
- borrower address and market symbol

The caller must only set `verified` after same-block account/market checks,
normalized oracle pricing, repay/seize calculation, flash-loan fee, gas and slippage
estimation, and simulation. A Venus Shortfall result alone is not sufficient.

## Test

Run with Node.js:

```sh
node --test indexer/telegram-alerts.test.mjs
```

This module is not wired to the production Worker or a scheduled trigger. No alert is
active until the monitor integration, D1 deduplication, secret configuration, and
end-to-end Telegram test are completed.
