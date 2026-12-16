import { pathToFileURL } from "node:url";

const MAX_MESSAGE_LENGTH = 4096;

export async function sendTelegramMessage({
  token,
  chatId,
  text,
  fetchImpl = globalThis.fetch,
}) {
  if (!token || !chatId) {
    throw new Error("TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID are required");
  }
  if (typeof text !== "string" || text.trim().length === 0) {
    throw new Error("Telegram message text must not be empty");
  }
  if (text.length > MAX_MESSAGE_LENGTH) {
    throw new Error(`Telegram message exceeds ${MAX_MESSAGE_LENGTH} characters`);
  }
  if (typeof fetchImpl !== "function") {
    throw new Error("A fetch implementation is required");
  }

  let response;
  try {
    response = await fetchImpl(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        disable_web_page_preview: true,
      }),
    });
  } catch {
    throw new Error("Telegram request failed before receiving a response");
  }

  let payload;
  try {
    payload = await response.json();
  } catch {
    throw new Error(`Telegram returned an unreadable response (HTTP ${response.status})`);
  }

  if (!response.ok || payload?.ok !== true) {
    const description =
      typeof payload?.description === "string" ? payload.description : "request rejected";
    throw new Error(`Telegram sendMessage failed (HTTP ${response.status}): ${description}`);
  }

  return { messageId: payload.result?.message_id ?? null };
}

async function main() {
  const text =
    process.env.TELEGRAM_MESSAGE ??
    "BNB Flash Manager: اتصال آزمایشی تلگرام موفق است. این پیام صرفاً تست اتصال است.";
  await sendTelegramMessage({
    token: process.env.TELEGRAM_BOT_TOKEN,
    chatId: process.env.TELEGRAM_CHAT_ID,
    text,
  });
  process.stdout.write("Telegram test message sent successfully.\n");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
