import test from "node:test";
import assert from "node:assert/strict";
import { loadPinnedVenusArtifact } from "./venus-artifact-loader.js";

const sourceCommit = "d3de3bea5474df67d2d60eab29da0a08095857d4";
const path = "deployments/bscmainnet/Liquidator_Implementation.json";
const artifact = { address: "0x" + "1".repeat(40), deployedBytecode: "0x6000" };

function response(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => body
  };
}

test("loads a pinned artifact from raw GitHub without using the fallback", async () => {
  let calls = 0;
  const result = await loadPinnedVenusArtifact({
    sourceCommit,
    path,
    fetchImpl: async () => {
      calls++;
      return response(200, JSON.stringify(artifact));
    },
    sleepImpl: async () => {}
  });
  assert.deepEqual(result, artifact);
  assert.equal(calls, 1);
});

test("falls back to the pinned GitHub Contents API after transient raw 503 responses", async () => {
  let calls = 0;
  const encoded = Buffer.from(JSON.stringify(artifact)).toString("base64");
  const result = await loadPinnedVenusArtifact({
    sourceCommit,
    path,
    fetchImpl: async url => {
      calls++;
      if (url.startsWith("https://raw.githubusercontent.com/")) return response(503, "temporarily unavailable");
      assert.match(url, new RegExp("ref=" + sourceCommit));
      return response(200, JSON.stringify({ encoding: "base64", content: encoded }));
    },
    sleepImpl: async () => {}
  });
  assert.deepEqual(result, artifact);
  assert.equal(calls, 5);
});

test("does not accept an unpinned or malformed artifact path", async () => {
  await assert.rejects(
    loadPinnedVenusArtifact({ sourceCommit: "main", path, fetchImpl: async () => response(200, "{}") }),
    /full pinned Venus source commit/
  );
  await assert.rejects(
    loadPinnedVenusArtifact({ sourceCommit, path: "../Liquidator.json", fetchImpl: async () => response(200, "{}") }),
    /valid pinned BNB deployment artifact path/
  );
});

test("fails closed when both pinned sources are unavailable", async () => {
  await assert.rejects(
    loadPinnedVenusArtifact({
      sourceCommit,
      path,
      fetchImpl: async () => response(404, "not found"),
      sleepImpl: async () => {}
    }),
    /raw.githubusercontent.com.*GitHub Contents API/
  );
});

test("rejects malformed base64 API payloads instead of returning an empty artifact", async () => {
  await assert.rejects(
    loadPinnedVenusArtifact({
      sourceCommit,
      path,
      fetchImpl: async url => url.startsWith("https://raw.githubusercontent.com/")
        ? response(503, "temporarily unavailable")
        : response(200, JSON.stringify({ encoding: "utf-8", content: "{}" })),
      sleepImpl: async () => {}
    }),
    /did not return base64 content/
  );
});
