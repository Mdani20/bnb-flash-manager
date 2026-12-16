import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const REPORT_MARKER = /\{\s*"status"\s*:\s*"read_only_historical_shortfall_recheck"/g;

export function parseScanReport(output) {
  if (typeof output !== "string") throw new Error("Scan output must be text");
  const matches = [...output.matchAll(REPORT_MARKER)];
  if (matches.length !== 1) throw new Error("Expected exactly one completed read-only scan report");
  const report = JSON.parse(output.slice(matches[0].index));
  if (report.status !== "read_only_historical_shortfall_recheck" || report.chainId !== "56") {
    throw new Error("Unexpected scan report identity or chain");
  }
  if (!/^0x[0-9a-fA-F]+$/.test(report.blockTag || "")) throw new Error("Pinned block tag is missing");
  const totals = report.totals;
  for (const key of ["borrowers", "pairChecks", "protocolCandidatePairs", "dexQuotedPairs", "positiveGrossBeforeGasPairs"]) {
    if (!Number.isSafeInteger(totals?.[key]) || totals[key] < 0) throw new Error("Invalid scan total: " + key);
  }
  if (totals.dexQuotedPairs > totals.protocolCandidatePairs || totals.positiveGrossBeforeGasPairs > totals.dexQuotedPairs) {
    throw new Error("Inconsistent scan totals");
  }
  return report;
}

export function buildScanReportMessage(report) {
  const blockNumber = BigInt(report.blockTag).toString();
  const t = report.totals;
  return [
    "BNB Flash Manager — گزارش اسکن تاریخی (فقط خواندنی)",
    "",
    "شبکه: BNB Chain (56)",
    "بلاک ثابت: " + blockNumber,
    "حساب‌های بررسی‌شده: " + t.borrowers,
    "ترکیب‌های بدهی/وثیقه: " + t.pairChecks,
    "کاندیداهای عبورکرده از بررسی پروتکل: " + t.protocolCandidatePairs,
    "قیمت‌گیری موفق DEX: " + t.dexQuotedPairs,
    "سود ناخالص مثبت پیش از گس: " + t.positiveGrossBeforeGasPairs,
    "",
    "سود خالص تأییدشده: محاسبه نشده",
    "برآورد گس و شبیه‌سازی دقیق تراکنش: انجام نشده",
    "وضعیت: گزارش پژوهشی است؛ هیچ فرصت قابل‌اجرا یا سودی تأیید نشده است.",
    "هیچ تراکنشی امضا یا ارسال نشده است."
  ].join("\n");
}

export async function sendScanReport({ reportText, token, chatId, fetchImpl = fetch }) {
  if (!token || !chatId) throw new Error("Telegram credentials are required");
  const report = parseScanReport(reportText);
  const text = buildScanReportMessage(report);
  const response = await fetchImpl("https://api.telegram.org/bot" + encodeURIComponent(token) + "/sendMessage", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true })
  });
  let payload;
  try { payload = await response.json(); } catch { throw new Error("Telegram returned an unreadable response"); }
  if (!response.ok || payload?.ok !== true) {
    throw new Error("Telegram sendMessage failed (HTTP " + response.status + "): " + String(payload?.description || "request rejected").slice(0, 180));
  }
  return { status: "sent", messageId: payload.result?.message_id ?? null };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const file = process.argv[2];
  if (!file) throw new Error("Usage: node scripts/telegram-scan-report.mjs <scan-output-file>");
  const reportText = await readFile(file, "utf8");
  const result = await sendScanReport({
    reportText, token: process.env.TELEGRAM_BOT_TOKEN, chatId: process.env.TELEGRAM_CHAT_ID
  });
  process.stdout.write("Telegram scan report sent: " + JSON.stringify(result) + "\n");
}
