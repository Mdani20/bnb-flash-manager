const STAGES = [
  { id: "historical_discovery", label: "Historical discovery", requires: [] },
  { id: "live_rpc_monitor", label: "Multi-source RPC monitor", requires: ["historical_discovery"] },
  { id: "account_health", label: "Borrower health scan", requires: ["live_rpc_monitor"] },
  { id: "liquidation_policy", label: "Liquidation permission audit", requires: ["account_health"] },
  { id: "oracle_dex_pricing", label: "Oracle and DEX pricing", requires: ["liquidation_policy"] },
  { id: "dex_routing", label: "DEX route evaluation", requires: ["oracle_dex_pricing"] },
  { id: "net_profit_gate", label: "Net-profit gate", requires: ["dex_routing"] },
  { id: "fork_simulation", label: "Exact fork simulation", requires: ["net_profit_gate"] },
  { id: "opportunity_ranking", label: "Evidence ranking", requires: ["fork_simulation"] },
  { id: "alerts", label: "Deduplicated alerts", requires: ["opportunity_ranking"] }
];
const SUCCESS = new Set(["success", "completed", "passed", "indexed", "caught_up", "scanned"]);
const FAILURE = new Set(["failed", "error", "rejected"]);
function normalizeResult(value) {
  return value && typeof value === "object" && typeof value.status === "string"
    ? value : { status: "invalid_result", detail: "Stage adapter must return an object with a status." };
}
/** Runs only explicitly supplied adapters. Missing prerequisites fail closed. */
export async function runTenEnginePipeline({ adapters = {}, context = {} } = {}) {
  const results = [];
  const completed = new Map();
  for (const stage of STAGES) {
    const blockedBy = stage.requires.filter(id => completed.get(id)?.status !== "success");
    if (blockedBy.length) {
      const result = { id: stage.id, label: stage.label, status: "blocked", blockedBy };
      results.push(result); completed.set(stage.id, result); continue;
    }
    const adapter = adapters[stage.id];
    if (typeof adapter !== "function") {
      const result = { id: stage.id, label: stage.label, status: "not_configured" };
      results.push(result); completed.set(stage.id, result); continue;
    }
    try {
      const output = normalizeResult(await adapter({ context, previous: Object.fromEntries(completed) }));
      let passed = SUCCESS.has(output.status) && output.ok !== false && output.verified !== false;
      if (stage.id === "net_profit_gate") {
        try { passed = passed && output.verified === true && BigInt(output.netProfitUsdWad) > 0n; }
        catch { passed = false; }
      }
      if (stage.id === "fork_simulation") {
        try { passed = passed && output.verified === true && BigInt(output.netProfitUsdWad) > 0n; }
        catch { passed = false; }
      }
      if (stage.id === "opportunity_ranking") {
        passed = passed && output.verified === true && output.classification === "fork_positive";
      }
      if (stage.id === "alerts") {
        passed = passed && output.deduplicated === true;
      }
      const result = { id: stage.id, label: stage.label,
        status: output.status === "not_configured" ? "not_configured"
          : passed ? "success" : FAILURE.has(output.status) ? "failed" : "not_verified",
        output };
      results.push(result); completed.set(stage.id, result);
    } catch (error) {
      const result = { id: stage.id, label: stage.label, status: "failed",
        error: String(error?.message || error).slice(0, 240) };
      results.push(result); completed.set(stage.id, result);
    }
  }
  const counts = Object.fromEntries(["success", "failed", "not_configured", "not_verified", "blocked"]
    .map(status => [status, results.filter(item => item.status === status).length]));
  return { status: counts.success === STAGES.length ? "complete" : "incomplete",
    stages: results, counts, execution: "disabled", transactionSubmitted: false };
}
export function getTenEngineStageDefinitions() {
  return STAGES.map(stage => ({ ...stage, requires: [...stage.requires] }));
}
