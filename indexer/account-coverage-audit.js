// Read-only account coverage audit. This module never writes to D1 or classifies
// an account with missing data as healthy.
export function summarizeAccountCoverage(rows) {
  if (!Array.isArray(rows)) throw new Error("rows must be an array");
  const seen = new Set();
  const summary = {
    totalCandidates: rows.length,
    evaluated: 0,
    neverEvaluated: 0,
    sameBlockPositions: 0,
    missingSameBlockPositions: 0,
    healthy: 0,
    shortfall: 0,
    protocolErrors: 0,
    debtBearing: 0,
    collateralBearing: 0,
    shortfallWithDebtAndCollateral: 0,
    indeterminate: 0
  };
  for (const row of rows) {
    const address = String(row.address || "").toLowerCase();
    if (!/^0x[a-f0-9]{40}$/.test(address)) throw new Error("Invalid account address in coverage rows");
    if (seen.has(address)) throw new Error("Duplicate account in coverage rows: " + address);
    seen.add(address);
    if (row.health_block_number === null || row.health_block_number === undefined) {
      summary.neverEvaluated++;
      summary.indeterminate++;
      continue;
    }
    summary.evaluated++;
    const sameBlock = row.position_block_number !== null &&
      row.position_block_number !== undefined &&
      Number(row.position_block_number) === Number(row.health_block_number);
    if (!sameBlock) {
      summary.missingSameBlockPositions++;
      summary.indeterminate++;
      continue;
    }
    summary.sameBlockPositions++;
    const debt = Number(row.debt_market_count || 0) > 0;
    const collateral = Number(row.collateral_market_count || 0) > 0;
    if (debt) summary.debtBearing++;
    if (collateral) summary.collateralBearing++;
    const code = String(row.error_code ?? "");
    const status = String(row.health_status || "");
    if (code !== "0" || (status !== "healthy" && status !== "shortfall")) {
      summary.protocolErrors++;
      summary.indeterminate++;
      continue;
    }
    if (status === "healthy") summary.healthy++;
    if (status === "shortfall") {
      summary.shortfall++;
      if (debt && collateral) summary.shortfallWithDebtAndCollateral++;
      else summary.indeterminate++;
    }
  }
  summary.coveragePercent = summary.totalCandidates === 0
    ? 0 : Number((summary.evaluated * 100 / summary.totalCandidates).toFixed(2));
  summary.sameBlockPositionPercent = summary.evaluated === 0
    ? 0 : Number((summary.sameBlockPositions * 100 / summary.evaluated).toFixed(2));
  summary.claimsComplete = false;
  summary.execution = "disabled";
  summary.note = "Missing or mismatched health/position data is indeterminate, never healthy. This is current persisted-record coverage, not proof of complete historical borrower discovery; RPC failure counts are unavailable until scan-attempt telemetry is persisted.";
  return summary;
}
