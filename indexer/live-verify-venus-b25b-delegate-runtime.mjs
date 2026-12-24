import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, rmSync } from "node:fs";
import { fingerprintRuntimeCode } from "./venus-runtime-fingerprint.js";

const SOURCE_COMMIT = "c88b6e4065d8b7ff041b12410a730e7098c5598a";
const ARTIFACT_PATH = "deployments/bscmainnet/VBep20Delegate.json";
const TARGET_ADDRESS = "0xb25b57599ba969c4829699f7e4fc4076d14745e1";
const RPC_URLS = [
  ...(process.env.BSC_RPC_URLS || process.env.BSC_RPC_URL || "").split(","),
  "https://bsc-dataseed.binance.org",
  "https://bsc-dataseed1.binance.org",
  "https://bsc-dataseed2.binance.org",
  "https://bsc-dataseed3.binance.org"
].map(value => value.trim()).filter(Boolean);
let endpointIndex = 0;
let requestId = 0;
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

async function rpc(method, params) {
  let lastError;
  for (let attempt = 0; attempt < RPC_URLS.length * 2; attempt++) {
    const endpoint = RPC_URLS[endpointIndex++ % RPC_URLS.length];
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++requestId, method, params }),
        signal: AbortSignal.timeout(15000)
      });
      if (!response.ok) throw new Error("HTTP " + response.status);
      const payload = await response.json();
      if (payload.error) throw new Error(JSON.stringify(payload.error));
      if (!("result" in payload)) throw new Error("Missing RPC result");
      return payload.result;
    } catch (error) {
      lastError = error;
      if (!/429|500|502|503|504|rate.?limit|timeout|temporar|overload|fetch failed/i.test(String(error))) break;
      await sleep(Math.min(500 * 2 ** Math.floor(attempt / 2), 4000));
    }
  }
  throw new Error(method + " failed across BNB RPC endpoints: " + String(lastError));
}

const chainId = await rpc("eth_chainId", []);
if (chainId !== "0x38") throw new Error("Expected BNB Chain 56; received " + chainId);
const latestBlock = BigInt(await rpc("eth_blockNumber", []));
const confirmations = 15n;
const blockNumber = latestBlock - confirmations;
const blockTag = "0x" + blockNumber.toString(16);
const liveRuntime = await rpc("eth_getCode", [TARGET_ADDRESS, blockTag]);
if (typeof liveRuntime !== "string" || liveRuntime === "0x") throw new Error("Target delegate runtime is missing");

const artifactUrl = "https://raw.githubusercontent.com/VenusProtocol/venus-protocol/" + SOURCE_COMMIT + "/" + ARTIFACT_PATH;
const response = await fetch(artifactUrl, { signal: AbortSignal.timeout(20000) });
if (!response.ok) throw new Error("Could not fetch pinned official Venus artifact: HTTP " + response.status);
const artifact = await response.json();
if (String(artifact.address).toLowerCase() !== TARGET_ADDRESS) throw new Error("Pinned artifact address does not match target delegate");
if (typeof artifact.metadata !== "string") throw new Error("Pinned artifact lacks compiler metadata");
const metadata = JSON.parse(artifact.metadata);
const sources = Object.fromEntries(Object.entries(metadata.sources || {}).map(([path, source]) => {
  if (typeof source.content !== "string") throw new Error("Missing literal source content for " + path);
  return [path, { content: source.content }];
}));
const targets = metadata.settings?.compilationTarget || {};
const entries = Object.entries(targets);
if (entries.length !== 1) throw new Error("Expected one compiler compilation target; got " + entries.length);
const [sourcePath, contractName] = entries[0];
const version = metadata.compiler?.version || "";
if (!version.startsWith("0.8.25+")) throw new Error("Unexpected pinned compiler version: " + version);
const settings = { ...metadata.settings };
delete settings.compilationTarget;
delete settings.outputSelection;
const input = {
  language: metadata.language || "Solidity",
  sources,
  settings: {
    ...settings,
    outputSelection: {
      [sourcePath]: { [contractName]: ["evm.deployedBytecode.object", "evm.deployedBytecode.immutableReferences", "evm.deployedBytecode.linkReferences"] },
      "": { "": ["ast"] }
    }
  }
};
const inputPath = "/tmp/venus-vbep20delegate-standard-input.json";
const outputPath = "/tmp/venus-vbep20delegate-standard-output.json";
writeFileSync(inputPath, JSON.stringify(input));
const compiled = spawnSync("bash", ["-lc", "npx --yes solc@0.8.25 --standard-json < " + inputPath + " > " + outputPath], {
  encoding: "utf8", maxBuffer: 4 * 1024 * 1024, timeout: 180000
});
if (compiled.error) throw compiled.error;
if (compiled.status !== 0) throw new Error("Solidity compiler exited " + compiled.status + ": " + compiled.stderr);
let stdout;
try { stdout = readFileSync(outputPath, "utf8"); }
finally { rmSync(inputPath, { force: true }); rmSync(outputPath, { force: true }); }
const start = stdout.indexOf("{");
const end = stdout.lastIndexOf("}");
if (start < 0 || end < start) throw new Error("solc returned invalid standard JSON: " + stdout.slice(0, 500));
const output = JSON.parse(stdout.slice(start, end + 1));
const errors = (output.errors || []).filter(item => item.severity === "error");
if (errors.length) throw new Error("Solidity compilation failed: " + errors.map(item => item.formattedMessage).join("\\n"));
const contract = output.contracts?.[sourcePath]?.[contractName];
const deployed = contract?.evm?.deployedBytecode;
if (!deployed?.object) throw new Error("Compiler output lacks deployed bytecode");
const compiledRuntime = "0x" + deployed.object;
const artifactRuntime = String(artifact.deployedBytecode || "").toLowerCase();
if (!/^0x[0-9a-f]+$/.test(artifactRuntime)) throw new Error("Artifact deployedBytecode is not fully linked hex");
const immutableReferences = deployed.immutableReferences || {};
const linkReferences = deployed.linkReferences || {};
const hasImmutables = Object.keys(immutableReferences).length > 0;
const hasLinks = Object.keys(linkReferences).length > 0;
const compilerArtifactMatch = compiledRuntime.toLowerCase() === artifactRuntime;
const artifactLiveMatch = artifactRuntime === liveRuntime.toLowerCase();
const compilerLiveMatch = compiledRuntime.toLowerCase() === liveRuntime.toLowerCase();
const report = {
  status: !hasImmutables && !hasLinks && compilerArtifactMatch && artifactLiveMatch && compilerLiveMatch
    ? "vbep20delegate_official_source_compiler_and_live_runtime_match"
    : "vbep20delegate_runtime_match_unresolved",
  chainId: "56",
  blockNumber: blockNumber.toString(),
  blockTag,
  latestBlock: latestBlock.toString(),
  confirmationOffset: confirmations.toString(),
  sourceCommit: SOURCE_COMMIT,
  artifactPath: ARTIFACT_PATH,
  compilerVersion: version,
  compilerSettings: { optimizer: metadata.settings.optimizer, evmVersion: metadata.settings.evmVersion, metadata: metadata.settings.metadata },
  targetAddress: TARGET_ADDRESS,
  sourcePath,
  contractName,
  compiledRuntime: fingerprintRuntimeCode(compiledRuntime),
  artifactRuntime: fingerprintRuntimeCode(artifactRuntime),
  liveRuntime: fingerprintRuntimeCode(liveRuntime),
  immutableReferenceCount: Object.values(immutableReferences).reduce((sum, refs) => sum + refs.length, 0),
  hasLinks,
  compilerArtifactMatch,
  artifactLiveMatch,
  compilerLiveMatch,
  limitation: "This proves the pinned delegate source/artifact/runtime match at the selected block only. It does not prove that any specific market currently delegates to this implementation, its flash-loan configuration, Executor authorization, liquidation eligibility, exact transaction gas, or net profitability."
};
console.log(JSON.stringify(report, null, 2));
if (report.status !== "vbep20delegate_official_source_compiler_and_live_runtime_match") process.exitCode = 1;
