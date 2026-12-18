const BSC_CHAIN_ID = 56;

function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
  })[character]);
}

function formatUsd(value) {
  const number = Number(value);
  if (!Number.isFinite(number)) return "نامشخص";
  return new Intl.NumberFormat("en-US", {
    style: "currency", currency: "USD", maximumFractionDigits: 4
  }).format(number);
}

/**
 * Send only an independently verified, positive-net-profit opportunity.
 * Required env bindings: TELEGRAM_BOT_TOKEN, TELEGRAM_CHAT_ID.
 * This module never signs or submits blockchain transactions.
 */
export async function sendTelegramOpportunityAlert(env, opportunity, fetchImpl = fetch) {
  if (!env?.TELEGRAM_BOT_TOKEN || !env?.TELEGRAM_CHAT_ID) {
    return { status: "not_configured" };
  }
  if (!opportunity || opportunity.verified !== true ||
      Number(opportunity.chainId) !== BSC_CHAIN_ID ||
      opportunity.status !== "profitable" ||
      !Number.isSafeInteger(Number(opportunity.blockNumber)) ||
      !Number.isFinite(Number(opportunity.netProfitUsd)) ||
      Number(opportunity.netProfitUsd) <= 0 ||
      !opportunity.borrower || !opportunity.marketSymbol) {
    return { status: "rejected", reason: "opportunity_not_verified_profitable" };
  }

  const text = [
    "BNB Flash Manager — فرصت تأییدشده",
    "",
    "شبکه: BNB Chain",
    "حساب: " + escapeHtml(opportunity.borrower),
    "بازار: " + escapeHtml(opportunity.marketSymbol),
    "بلاک بررسی: " + Number(opportunity.blockNumber),
    "سود خالص تخمینی: " + formatUsd(opportunity.netProfitUsd),
    "",
    "این هشدار به معنی اجرای معامله نیست."
  ].join("\n");

  const endpoint = "https://api.telegram.org/bot" +
    encodeURIComponent(env.TELEGRAM_BOT_TOKEN) + "/sendMessage";
  const response = await fetchImpl(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      chat_id: env.TELEGRAM_CHAT_ID,
      text,
      disable_web_page_preview: true
    })
  });
  let payload;
  try { payload = await response.json(); } catch { payload = null; }
  if (!response.ok || payload?.ok !== true) {
    return {
      status: "delivery_failed",
      httpStatus: response.status,
      error: String(payload?.description || "Telegram API rejected the message").slice(0, 240)
    };
  }
  return { status: "sent", messageId: payload.result?.message_id ?? null };
}

export { escapeHtml };
