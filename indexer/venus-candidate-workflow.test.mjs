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
    /if \[ ! -s "\$CHECKPOINT" \]; then[\s\S]*?Refusing to use a hard-coded candidate list/);
  assert.match(workflow, /VENUS_CANDIDATES_JSON=/);
  assert.doesNotMatch(workflow, /VENUS_CANDIDATES_JSON:\s*>-/,
    "candidate addresses must come from the restored checkpoint, not a static fallback list");
});
