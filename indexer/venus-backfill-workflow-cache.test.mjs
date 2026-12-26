import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

test("historical backfill cache keys are unique per workflow run attempt", async () => {
  const workflow = await readFile(
    new URL("../.github/workflows/venus-historical-backfill.yml", import.meta.url),
    "utf8"
  );
  const cacheKeyLines = workflow.match(/^\\s+key:.*$/gm) || [];
  assert.equal(cacheKeyLines.length, 2, "restore and save must use explicit cache keys");

  const expectedAttemptKey =
    /\\$\\{\\{\\s*runner\\.os\\s*\\}\\}-venus-backfill-\\$\\{\\{\\s*github\\.ref_name\\s*\\}\\}-\\$\\{\\{\\s*github\\.run_id\\s*\\}\\}-\\$\\{\\{\\s*github\\.run_attempt\\s*\\}\\}/;
  for (const keyLine of cacheKeyLines) {
    assert.match(keyLine, expectedAttemptKey);
  }

  assert.match(
    workflow,
    /restore-keys:\\s*\\|?\\s*\\n\\s*\\$\\{\\{\\s*runner\\.os\\s*\\}\\}-venus-backfill-\\$\\{\\{\\s*github\\.ref_name\\s*\\}\\}-/
  );
});
