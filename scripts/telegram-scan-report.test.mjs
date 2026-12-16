import test from "node:test";
import assert from "node:assert/strict";
import { parseScanReport, buildScanReportMessage, sendScanReport } from "./telegram-scan-report.mjs";

const report = {
  status: "read_only_historical_shortfall_recheck", chainId: "56", blockTag: "0x8542c1a",
  totals: { borrowers: 6, pairChecks: 71, protocolCandidatePairs: 43, dexQuotedPairs: 43, positiveGrossBeforeGasPairs: 28 }
};
const output = "RPC probe summary: 7/8 passed\n" + JSON.stringify(report, null, 2) + "\n";

test("parses one BNB pinned-block read-only report", () => {
  assert.deepEqual(parseScanReport(output), report);
});

test("rejects missing, duplicate, wrong-chain and inconsistent reports", () => {
  assert.throws(() => parseScanReport("no report"), /exactly one/);
  assert.throws(() => parseScanReport(output + JSON.stringify(report)), /exactly one/);
  assert.throws(() => parseScanReport(JSON.stringify({ ...report, chainId: "1" })), /identity or chain/);
  assert.throws(() => parseScanReport(JSON.stringify({ ...report, totals: { ...report.totals, dexQuotedPairs: 44 } })), /Inconsistent/);
});

test("message explicitly labels gross profit as pre-gas and net profit as unverified", () => {
  const message = buildScanReportMessage(report);
  assert.match(message, /سود ناخالص مثبت پیش از گس: 28/);
  assert.match(message, /سود خالص تأییدشده: محاسبه نشده/);
  assert.match(message, /هیچ تراکنشی امضا یا ارسال نشده است/);
});

test("sends a bounded read-only report through Telegram", async () => {
  let request;
  const result = await sendScanReport({ reportText: output, token: "test-token", chatId: "12345", fetchImpl: async (url, init) => {
    request = { url, init };
    return { ok: true, status: 200, json: async () => ({ ok: true, result: { message_id: 88 } }) };
  }});
  assert.deepEqual(result, { status: "sent", messageId: 88 });
  assert.match(request.url, /sendMessage$/);
  const body = JSON.parse(request.init.body);
  assert.equal(body.chat_id, "12345");
  assert.match(body.text, /سود خالص تأییدشده: محاسبه نشده/);
});

test("does not send malformed reports", async () => {
  let called = false;
  await assert.rejects(() => sendScanReport({ reportText: "bad", token: "test-token", chatId: "12345", fetchImpl: async () => { called = true; } }));
  assert.equal(called, false);
});
