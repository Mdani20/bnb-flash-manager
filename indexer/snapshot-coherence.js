// Audits whether account health and debt/collateral positions share one block.
const BLOCK = /^(0|[1-9][0-9]*)$/;
function block(value) {
  if (value === null || value === undefined || value === "") return null;
  const text = String(value);
  if (!BLOCK.test(text) || !Number.isSafeInteger(Number(text))) throw new Error("Invalid snapshot block number");
  return Number(text);
}
export function summarizeSnapshotCoherence(rows) {
  if (!Array.isArray(rows)) throw new Error("rows must be an array");
  const seen = new Set();
  const cohorts = new Map();
  let missingHealth = 0, missingPosition = 0, coherent = 0, mismatched = 0;
  for (const row of rows) {
    const address = String(row.address || "").toLowerCase();
    if (!/^0x[a-f0-9]{40}$/.test(address)) throw new Error("Invalid account address");
    if (seen.has(address)) throw new Error("Duplicate account: " + address);
    seen.add(address);
    const healthBlock = block(row.health_block_number);
    const positionBlock = block(row.position_block_number);
    if (healthBlock === null) { missingHealth++; continue; }
    const cohort = cohorts.get(healthBlock) || { blockNumber: healthBlock, healthRows: 0, coherentRows: 0, mismatchedRows: 0 };
    cohort.healthRows++;
    if (positionBlock === null) missingPosition++;
    else if (positionBlock === healthBlock) { coherent++; cohort.coherentRows++; }
    else { mismatched++; cohort.mismatchedRows++; }
    cohorts.set(healthBlock, cohort);
  }
  const ordered = [...cohorts.values()].sort((a,b) => b.blockNumber-a.blockNumber);
  const latest = ordered[0] || null;
  const latestCoherent = ordered.find(x => x.coherentRows > 0) || null;
  return {
    accounts: rows.length, missingHealth, missingPosition, coherent, mismatched,
    coherentPercent: rows.length ? Number((coherent * 100 / rows.length).toFixed(2)) : 0,
    latestHealthBlock: latest?.blockNumber ?? null,
    latestHealthCohort: latest,
    latestCoherentBlock: latestCoherent?.blockNumber ?? null,
    cohorts: ordered.slice(0, 20),
    complete: false,
    execution: "disabled"
  };
}
