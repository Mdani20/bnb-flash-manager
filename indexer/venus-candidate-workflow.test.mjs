import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("candidate refresh requires branch-scoped historical checkpoint discovery", async () => {
  const workflow = await readFile(
    new URL("../.github/workflows/venus-candidate-readonly-refresh.yml", import.meta.url),
    "utf8"
  );

  assert.match(workflow, /^  workflow_dispatch:\s*$/m);
  assert.match(workflow, /^  push:\s*$/m);
  assert.doesNotMatch(workflow, /^  pull_request:\s*$/m,
    "PR merge refs cannot restore the feature branch's backfill cache");
  assert.match(workflow,
    /restore-keys:\s*\|\s*\n\s*\$\{\{\s*runner\.os\s*\}\}-venus-backfill-\$\{\{\s*github\.ref_name\s*\}\}-/);
  assert.match(workflow,
    /if \[ ! -s "\$CHECKPOINT" \]; then[\s\S]*?Refusing fallback discovery/);
  assert.match(workflow, /all-candidates\.json/);
  assert.doesNotMatch(workflow, /VENUS_CANDIDATES_JSON:\s*>-/,
    "candidate addresses must come from the restored checkpoint, not a static fallback list");
});

test("candidate refresh scans the complete historical address set in bounded pinned batches", async () => {
  const workflow = await readFile(
    new URL("../.github/workflows/venus-candidate-readonly-refresh.yml", import.meta.url),
    "utf8"
  );
  const batchRunner = await readFile(
    new URL("./run-venus-candidate-batches.mjs", import.meta.url),
    "utf8"
  );
  const discovery = await readFile(
    new URL("./discover-historical-candidates.mjs", import.meta.url),
    "utf8"
  );
  const verifier = await readFile(
    new URL("./live-verify-shortfall-candidates.mjs", import.meta.url),
    "utf8"
  );

  assert.match(discovery, /allCandidateAddresses:\s*ranked\.map/);
  assert.match(workflow, /report\.allCandidateAddresses\.length !== report\.uniqueCandidateCount/);
  assert.match(workflow, /run-venus-candidate-batches\.mjs/);
  assert.doesNotMatch(workflow, /selected-candidates\.json|selectedCandidates\.length/);
  assert.match(batchRunner, /const batchSize = 50/);
  assert.match(batchRunner, /VENUS_EVALUATION_BLOCK/);
  assert.match(batchRunner, /aggregate\.scanned \+ aggregate\.errors !== unique\.length/);
  assert.match(batchRunner, /candidate-scan-checkpoint\.json|checkpointPath/);
  assert.match(batchRunner, /completedBatchCount/);
  assert.match(batchRunner, /VENUS_MAX_BATCHES_PER_RUN/);
  assert.match(batchRunner, /segment_checkpoint_saved/);
  assert.match(batchRunner, /await atomicWrite\(checkpointPath, checkpoint\)/);
  assert.match(batchRunner, /completedBatchIndices\.add\(batchIndex\)/,
    "only fully successful batch reports may count as completed");
  assert.match(batchRunner, /report\.status === "live_scan_complete" && report\.scanned === expectedCount && report\.errors === 0/,
    "partial or errored batches must be retried instead of being skipped by the checkpoint");
  assert.match(batchRunner, /for \(let batchIndex = 0; batchIndex < totalBatches; batchIndex\+\+\)/,
    "resume must re-evaluate all batch reports, not assume completion is a contiguous prefix");
  assert.match(workflow, /resume_run_id/);
  assert.match(workflow, /resume_artifact_id/);
  assert.match(workflow, /actions\/download-artifact@v4/);
  assert.match(workflow, /artifact-ids: \$\{\{ inputs\.resume_artifact_id \}\}/);
  assert.match(workflow, /merge-multiple: true/,
    "resumed artifacts must be flattened into the artifacts root expected by the batch runner");
  assert.match(workflow, /Automatically dispatch the next scan segment when incomplete/);
  assert.match(workflow, /steps\.scan\.outputs\.complete == 'false'/);
  assert.match(workflow, /needs\.refresh\.outputs\.complete == 'true'/);
  assert.match(workflow, /VENUS_GAS_CANDIDATE: live-candidate/,
    "fork gas validation must use one of the verifier supported candidate modes");
  assert.match(verifier, /requestedBlock > safeLatest/);
  assert.match(verifier, /Math\.min\(50, Number\(process\.env\.VENUS_DEEP_CANDIDATE_COUNT/);
});
