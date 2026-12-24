// Readiness pipeline for BNB Core liquidation execution.
// This module is deliberately fail-closed: it never signs or broadcasts transactions.
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;

function positiveInteger(value) {
  try { return BigInt(value || "0") > 0n; } catch { return false; }
}

function validRouterAllowlist(value) {
  try {
    const parsed = JSON.parse(value || "null");
    return Array.isArray(parsed) && parsed.length > 0 &&
      parsed.every(item => typeof item === "string" && ADDRESS.test(item));
  } catch { return false; }
}

export function buildExecutionReadiness(env = {}, control = { enabled: false }) {
  const stages = [
    {
      id: "monitoring",
      label: "پایش و کشف حساب‌ها",
      status: control.enabled === true ? "active" : "paused",
      detail: control.enabled === true ? "کلید مرکزی روشن است." : "کلید مرکزی خاموش یا مسدود است."
    },
    {
      id: "candidate_screening",
      label: "بررسی بدهی، وثیقه و قیمت مسیر",
      status: control.enabled === true ? "active" : "paused",
      detail: "غربال ثابت‌بلوک فعال است؛ نتیجهٔ غربال به‌تنهایی مجوز معامله نیست."
    },
    {
      id: "executor_address",
      label: "قرارداد Executor مستقر روی BNB",
      status: ADDRESS.test(env.EXECUTOR_ADDRESS || "") ? "configured_unverified" : "blocked",
      detail: ADDRESS.test(env.EXECUTOR_ADDRESS || "") ? "آدرس تنظیم شده؛ وجود کد و تطبیق بایت‌کد هنوز باید از زنجیره تأیید شود." : "EXECUTOR_ADDRESS تنظیم نشده است."
    },
    {
      id: "operator",
      label: "هویت فرستنده و مجوز Operator",
      status: ADDRESS.test(env.EXECUTOR_CALLER_ADDRESS || "") ? "configured_unverified" : "blocked",
      detail: ADDRESS.test(env.EXECUTOR_CALLER_ADDRESS || "") ? "آدرس caller تنظیم شده؛ مالکیت یا allowlist بودن آن هنوز از زنجیره تأیید نشده است." : "EXECUTOR_CALLER_ADDRESS تنظیم نشده است."
    },
    {
      id: "dex_router",
      label: "روترهای مجاز DEX",
      status: validRouterAllowlist(env.DEX_ROUTER_ALLOWLIST_JSON) ? "configured_unverified" : "blocked",
      detail: validRouterAllowlist(env.DEX_ROUTER_ALLOWLIST_JSON) ? "فهرست ساختاری معتبر است؛ allowlist داخل قرارداد هنوز باید تأیید شود." : "DEX_ROUTER_ALLOWLIST_JSON معتبر و غیرخالی نیست."
    },
    {
      id: "risk_limits",
      label: "سقف گس، بازپرداخت و حداقل سود",
      status: positiveInteger(env.MAX_FEE_PER_GAS_WEI) &&
        positiveInteger(env.MAX_GAS_LIMIT) &&
        positiveInteger(env.MAX_REPAY_USD_WAD) &&
        positiveInteger(env.MINIMUM_PROFIT_USD_WAD) ? "configured" : "blocked",
      detail: "چهار محدودیت عددی باید مثبت و با سیاست ریسک تأییدشده باشند."
    },
    {
      id: "exact_fork_simulation",
      label: "شبیه‌سازی دقیق تراکنش روی BNB fork",
      status: "blocked",
      detail: "این مرحله هنوز به‌صورت خودکار برای هر فرصت به چرخهٔ زمان‌بندی‌شده متصل نشده است."
    },
    {
      id: "secure_signer",
      label: "امضای امن تراکنش",
      status: "blocked",
      detail: "سرویس امضای جداشده با محدودیت مبلغ، مقصد، nonce و توقف اضطراری در این Worker پیاده‌سازی نشده است."
    },
    {
      id: "live_submission",
      label: "ارسال تراکنش واقعی",
      status: "locked",
      detail: "تا عبور تمام مراحل بالا، ارسال واقعی قفل می‌ماند."
    }
  ];
  const blockers = stages.filter(stage => ["blocked", "locked"].includes(stage.status));
  return {
    chainId: 56,
    pipelineEnabled: control.enabled === true,
    pipelineMode: control.enabled === true ? "readiness_pipeline_active" : "paused",
    liveExecutionEnabled: false,
    transactionSubmissionEnabled: false,
    readyForLiveTrading: blockers.length === 0,
    stages,
    blockers: blockers.map(({ id, detail }) => ({ id, detail })),
    note: "Pipeline ON means automated readiness checks are enabled. It does not authorize or submit a mainnet transaction."
  };
}
