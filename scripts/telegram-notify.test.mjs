import test from "node:test";
import assert from "node:assert/strict";
import { sendTelegramMessage } from "./telegram-notify.mjs";

const base = {
  token: "test-token",
  chatId: "123456",
  text: "test alert",
};

test("sends a Telegram message using the Bot API", async () => {
  let request;
  const result = await sendTelegramMessage({
    ...base,
    fetchImpl: async (url, options) => {
      request = { url, options };
      return new Response(
        JSON.stringify({ ok: true, result: { message_id: 42 } }),
        { status: 200 },
      );
    },
  });

  assert.deepEqual(result, { messageId: 42 });
  assert.equal(request.url, "https://api.telegram.org/bottest-token/sendMessage");
  assert.equal(request.options.method, "POST");
  assert.deepEqual(JSON.parse(request.options.body), {
    chat_id: "123456",
    text: "test alert",
    disable_web_page_preview: true,
  });
});

test("fails closed when credentials are missing", async () => {
  await assert.rejects(
    sendTelegramMessage({ ...base, token: "", fetchImpl: async () => assert.fail("must not call fetch") }),
    /TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are required/,
  );
});

test("rejects empty and oversized messages before making a request", async () => {
  const fetchImpl = async () => assert.fail("must not call fetch");
  await assert.rejects(sendTelegramMessage({ ...base, text: " ", fetchImpl }), /must not be empty/);
  await assert.rejects(
    sendTelegramMessage({ ...base, text: "x".repeat(4097), fetchImpl }),
    /exceeds 4096 characters/,
  );
});

test("does not expose the bot token when the network request fails", async () => {
  await assert.rejects(
    sendTelegramMessage({
      ...base,
      fetchImpl: async () => { throw new Error("request URL contained test-token"); },
    }),
    (error) => {
      assert.match(error.message, /request failed/);
      assert.equal(error.message.includes("test-token"), false);
      return true;
    },
  );
});

test("reports Telegram API rejection without exposing request credentials", async () => {
  await assert.rejects(
    sendTelegramMessage({
      ...base,
      fetchImpl: async () =>
        new Response(JSON.stringify({ ok: false, description: "chat not found" }), { status: 400 }),
    }),
    (error) => {
      assert.match(error.message, /chat not found/);
      assert.equal(error.message.includes("test-token"), false);
      return true;
    },
  );
});
