import test from "node:test";
import assert from "node:assert/strict";
import { sendTelegramOpportunityAlert, escapeHtml } from "./telegram-alerts.js";

const env = { TELEGRAM_BOT_TOKEN: "test-token", TELEGRAM_CHAT_ID: "12345" };
const valid = {
  verified: true, chainId: 56, status: "profitable",
  blockNumber: 12345678, netProfitUsd: 2.45,
  borrower: "0x1111111111111111111111111111111111111111",
  marketSymbol: "USDT"
};

test("does not send if Telegram credentials are absent", async () => {
  let called = false;
  const result = await sendTelegramOpportunityAlert({}, valid, async () => { called = true; });
  assert.deepEqual(result, { status: "not_configured" });
  assert.equal(called, false);
});

test("rejects unverified or non-profitable candidates without a network call", async () => {
  for (const candidate of [
    { ...valid, verified: false },
    { ...valid, netProfitUsd: 0 },
    { ...valid, chainId: 1 },
    { ...valid, status: "shortfall_only" }
  ]) {
    let called = false;
    const result = await sendTelegramOpportunityAlert(env, candidate, async () => { called = true; });
    assert.equal(result.status, "rejected");
    assert.equal(called, false);
  }
});

test("sends a verified positive-net-profit alert", async () => {
  let request;
  const result = await sendTelegramOpportunityAlert(env, valid, async (url, init) => {
    request = { url, init };
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 77 } }) };
  });
  assert.deepEqual(result, { status: "sent", messageId: 77 });
  assert.match(request.url, /sendMessage$/);
  const body = JSON.parse(request.init.body);
  assert.equal(body.chat_id, env.TELEGRAM_CHAT_ID);
  assert.match(body.text, /سود خالص تخمینی/);
  assert.match(body.text, /2\.45/);
});

test("escapes untrusted text before placing it in Telegram message", async () => {
  assert.equal(escapeHtml("<script>&'"), "&lt;script&gt;&amp;&#39;");
});

test("reports Telegram API errors without exposing the bot token", async () => {
  const result = await sendTelegramOpportunityAlert(env, valid, async () => ({
    ok: false, status: 401, json: async () => ({ ok: false, description: "Unauthorized" })
  }));
  assert.equal(result.status, "delivery_failed");
  assert.equal(JSON.stringify(result).includes(env.TELEGRAM_BOT_TOKEN), false);
});
