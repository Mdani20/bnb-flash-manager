import { spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, rmSync } from "node:fs";
import { fingerprintRuntimeCode } from "./venus-runtime-fingerprint.js";
import { verifyVenusLiquidator } from "./venus-liquidator-verifier.js";
import { linkImmutableRuntime } from "./venus-immutable-runtime.js";

const SOURCE_COMMIT = "d3de3bea5474df67d2d60eab29da0a08095857d4";
const ARTIFACT_PATH = "deployments/bscmainnet/Liquidator_Implementation.json";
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
      const transient = /429|500|502|503|504|rate.?limit|timeout|temporar|overload|fetch failed/i.test(String(error));
      if (!transient) break;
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
const liquidator = await verifyVenusLiquidator({ rpc, blockTag });
const liveRuntime = await rpc("eth_getCode", [liquidator.implementation, blockTag]);
if (typeof liveRuntime !== "string" || liveRuntime === "0x") throw new Error("Liquidator implementation runtime is missing");

const artifactUrl = "https://raw.githubusercontent.com/VenusProtocol/venus-protocol/" + SOURCE_COMMIT + "/" + ARTIFACT_PATH;
async function fetchOfficialArtifact(url) {
  let lastError;
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(20000) });
      if (response.ok) return await response.json();
      const error = new Error("HTTP " + response.status);
      if (response.status < 500 && response.status !== 429) throw error;
      lastError = error;
    } catch (error) {
      lastError = error;
      if (/HTTP 4(?!29)/.test(String(error))) throw error;
    }
    if (attempt < 4) await sleep(Math.min(750 * 2 ** attempt, 6000));
  }
  throw new Error("Could not fetch official Venus artifact after 5 attempts: " + String(lastError));
}
const artifact = await fetchOfficialArtifact(artifactUrl);
const metadata = JSON.parse(artifact.metadata);
const sources = Object.fromEntries(Object.entries(metadata.sources).map(([path, source]) => {
  if (typeof source.content !== "string") throw new Error("Missing literal source content for " + path);
  return [path, { content: source.content }];
}));
const { compilationTarget: _compilationTarget, ...compilerSettings } = metadata.settings;
const input = {
  language: metadata.language,
  sources,
  settings: {
    ...compilerSettings,
    outputSelection: {
      "contracts/Liquidator/Liquidator.sol": {
        "Liquidator": ["evm.deployedBytecode.object", "evm.deployedBytecode.immutableReferences"],
        "": ["ast"]
      }
    }
  }
};

const inputPath = "/tmp/venus-liquidator-standard-input.json";
const outputPath = "/tmp/venus-liquidator-standard-output.json";
writeFileSync(inputPath, JSON.stringify(input));
const compiled = spawnSync("bash", ["-lc", "npx --yes solc@0.8.25 --standard-json < " + inputPath + " > " + outputPath], {
  encoding: "utf8",
  maxBuffer: 4 * 1024 * 1024,
  timeout: 180000
});
if (compiled.error) throw compiled.error;
if (compiled.status !== 0) throw new Error("Solidity compiler exited " + compiled.status + ": " + compiled.stderr);
let compilerStdout;
try {
  compilerStdout = readFileSync(outputPath, "utf8");
} finally {
  rmSync(inputPath, { force: true });
  rmSync(outputPath, { force: true });
}
const jsonStart = compilerStdout.indexOf("{");
const jsonEnd = compilerStdout.lastIndexOf("}");
if (jsonStart < 0 || jsonEnd < jsonStart) {
  throw new Error("solc did not return standard JSON. stdout=" + compilerStdout.slice(0, 500) + " stderr=" + compiled.stderr.slice(0, 500));
}
let output;
try {
  output = JSON.parse(compilerStdout.slice(jsonStart, jsonEnd + 1));
} catch (error) {
  throw new Error("Could not parse solc standard JSON output: " + String(error) + "; output length=" + compilerStdout.length + "; suffix=" + compilerStdout.slice(-500));
}
const errors = (output.errors || []).filter(item => item.severity === "error");
if (errors.length) throw new Error("Solidity compilation failed: " + errors.map(item => item.formattedMessage).join("\n"));
const sourcePath = metadata.settings.compilationTarget["contracts/Liquidator/Liquidator.sol"];
const contract = output.contracts?.["contracts/Liquidator/Liquidator.sol"]?.[sourcePath];
if (!contract?.evm?.deployedBytecode?.object || !contract.evm.deployedBytecode.immutableReferences) {
  throw new Error("Compiler output lacks deployed bytecode or immutableReferences");
}
const unlinked = "0x" + contract.evm.deployedBytecode.object;
const artifactUnlinked = artifact.deployedBytecode.toLowerCase();
const compilerArtifactMatch = unlinked.toLowerCase() === artifactUnlinked;
const targetAst = output.sources?.["contracts/Liquidator/Liquidator.sol"]?.ast;
if (!targetAst) throw new Error("Compiler output lacks the Liquidator source AST");
const sourceAsts = [targetAst];
const linkedRuntime = linkImmutableRuntime({
  bytecode: unlinked,
  immutableReferences: contract.evm.deployedBytecode.immutableReferences,
  sourceAsts,
  values: liquidator.configuration
});
const linkedFingerprint = fingerprintRuntimeCode(linkedRuntime);
const liveFingerprint = fingerprintRuntimeCode(liveRuntime);
const runtimeMatches = linkedRuntime.toLowerCase() === liveRuntime.toLowerCase();
const constructorArgs = (artifact.args || []).map(value => String(value).toLowerCase());
const constructorArgsMatch = constructorArgs.length === 3 &&
  constructorArgs[0] === liquidator.configuration.comptroller.toLowerCase() &&
  constructorArgs[1] === liquidator.configuration.vBnb.toLowerCase() &&
  constructorArgs[2] === liquidator.configuration.wBNB.toLowerCase();

const report = {
  status: compilerArtifactMatch && constructorArgsMatch && runtimeMatches
    ? "liquidator_immutable_linked_runtime_match"
    : "liquidator_immutable_linked_runtime_unresolved",
  chainId: "56",
  blockNumber: blockNumber.toString(),
  blockTag,
  latestBlock: latestBlock.toString(),
  confirmationOffset: confirmations.toString(),
  sourceCommit: SOURCE_COMMIT,
  artifactPath: ARTIFACT_PATH,
  compilerVersion: metadata.compiler.version,
  compilerSettings: {
    optimizer: metadata.settings.optimizer,
    evmVersion: metadata.settings.evmVersion,
    metadata: metadata.settings.metadata
  },
  implementation: liquidator.implementation,
  immutableValues: {
    comptroller: liquidator.configuration.comptroller,
    vBnb: liquidator.configuration.vBnb,
    vaiController: liquidator.configuration.vaiController,
    wBNB: liquidator.configuration.wBNB
  },
  immutableReferenceCount: Object.values(contract.evm.deployedBytecode.immutableReferences)
    .reduce((sum, refs) => sum + refs.length, 0),
  compilerArtifactMatch,
  constructorArgsMatch,
  linkedRuntime: linkedFingerprint,
  liveRuntime: liveFingerprint,
  runtimeMatches,
  limitation: "A positive result establishes byte-for-byte runtime equivalence to the pinned official artifact after linking its four immutable values at this block. It does not prove project Executor authorization, liquidation eligibility, exact transaction gas, or profitability."
};
console.log(JSON.stringify(report, null, 2));
if (report.status !== "liquidator_immutable_linked_runtime_match") process.exitCode = 1;
