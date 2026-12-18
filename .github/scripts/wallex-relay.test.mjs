import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = await readFile(new URL("../../cloudflare-worker.js", import.meta.url), "utf8");
const workerModule = await import(
  `data:text/javascript;base64,${Buffer.from(source).toString("base64")}`
);
const worker = workerModule.default;

const cases = [
  ["/wallex/markets", "https://api.wallex.ir/v1/markets"],
  ["/wallex/depth", "https://api.wallex.ir/v1/depth?symbol=USDTTMN"],
  ["/wallex/trades", "https://api.wallex.ir/v1/trades?symbol=USDTTMN"]
];

for (const [path, upstreamUrl] of cases) {
  let called = null;
  globalThis.fetch = async (url, options) => {
    called = { url, options };
    return new Response('{"success":true}', {
      status: 200,
      headers: { "Content-Type": "application/json" }
    });
  };

  const response = await worker.fetch(
    new Request(`https://worker.example${path}`),
    {}
  );
  assert.equal(response.status, 200, `${path} should return upstream success`);
  assert.deepEqual(await response.json(), { success: true });
  assert.equal(called.url, upstreamUrl);
  assert.equal(called.options.method, "GET");
  assert.equal(called.options.redirect, "error");
  assert.equal(response.headers.get("Access-Control-Allow-Origin"), "*");
  assert.equal(response.headers.get("Cache-Control"), "no-store");
  assert.equal(response.headers.get("X-Content-Type-Options"), "nosniff");
}

let upstreamCalls = 0;
globalThis.fetch = async () => {
  upstreamCalls++;
  return new Response("{}", { status: 200 });
};

const postResponse = await worker.fetch(
  new Request("https://worker.example/wallex/markets", { method: "POST" }),
  {}
);
assert.equal(postResponse.status, 405);
assert.equal(upstreamCalls, 0);

const unknownResponse = await worker.fetch(
  new Request("https://worker.example/wallex/not-allowed"),
  {}
);
assert.equal(unknownResponse.status, 404);
assert.equal(upstreamCalls, 0);

globalThis.fetch = async () => {
  throw new Error("simulated upstream/network failure");
};
const failureResponse = await worker.fetch(
  new Request("https://worker.example/wallex/depth"),
  {}
);
assert.equal(failureResponse.status, 502);
assert.deepEqual(await failureResponse.json(), {
  success: false,
  error: "Wallex upstream unavailable"
});

console.log("Wallex relay route, method, headers, allowlist, and failure tests passed.");
