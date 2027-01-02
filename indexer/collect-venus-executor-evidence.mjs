import { readFile } from "node:fs/promises";
import { getCoreMarketAddressesFromComptroller } from "./venus-market-discovery.js";
import { inspectVenusCoreMarkets, verifyCoreFlashLoanExecutor, verifyExecutorCaller } from "./venus-market-inspector.js";
import { verifyVenusLiquidator } from "./venus-liquidator-verifier.js";
import { fingerprintRuntimeCode } from "./venus-runtime-fingerprint.js";
import { evaluateVenusExecutorEvidence } from "./venus-executor-evidence-gate.js";

const UNITROLLER = "0xfd36e2c2a6789db23113685031d7f16329158384";
const DEFAULT_CONFIRMATIONS = 15n;
const addressPattern = /^0x[0-9a-fA-F]{40}$/;
const hashPattern = /^0x[0-9a-fA-F]{64}$/;

function requiredAddress(name) {
  const value = process.env[name];
  if (!addressPattern.test(value || "") || /^0x0{40}$/i.test(value || "")) {
    throw new Error(name + " must be a non-zero 20-byte address");
  }
  return value.toLowerCase();
}
function requiredHash(name) {
  const value = process.env[name];
  if (!hashPattern.test(value || "")) throw new Error(name + " must be a 32-byte runtime hash");
  return value.toLowerCase();
}

const rpcUrls = [...new Set((process.env.BSC_RPC_URLS || process.env.BSC_RPC_URL || "")
  .split(",").map(value => value.trim()).filter(Boolean))];
if (rpcUrls.length === 0) throw new Error("Set BSC_RPC_URL or BSC_RPC_URLS; endpoint values are never printed");
let endpointIndex = 0;
let requestId = 0;
async function rpc(method, params) {
  let lastError;
  for (let attempt = 0; attempt < rpcUrls.length * 2; attempt++) {
    const endpoint = rpcUrls[endpointIndex++ % rpcUrls.length];
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: ++requestId, method, params }),
        signal: AbortSignal.timeout(15000)
      });
      if (!response.ok) throw new Error("HTTP " + response.status);
      const payload = await response.json();
      if (payload.error) throw new Error(method + " RPC error: " + JSON.stringify(payload.error));
      if (!("result" in payload)) throw new Error(method + " returned no result");
      return payload.result;
    } catch (error) {
      lastError = error;
      if (!/(429|500|502|503|504|rate.?limit|timeout|temporar|overload|fetch failed|ECONNRESET)/i.test(String(error))) break;
    }
  }
  throw new Error(method + " failed across configured RPC endpoints: " + String(lastError));
}
async function runtimeAt(address, blockTag) {
  const code = await rpc("eth_getCode", [address, blockTag]);
  if (code === "0x") throw new Error("Runtime missing at " + address);
  return fingerprintRuntimeCode(code);
}
function sameBlockObservation(name, blockNumber, blockHash, extra = {}) {
  return { name, blockNumber: blockNumber.toString(), blockHash, ...extra };
}

async function main() {
  const executor = requiredAddress("VENUS_EXECUTOR_ADDRESS");
  const caller = requiredAddress("VENUS_EXECUTOR_CALLER");
  const borrower = requiredAddress("VENUS_BORROWER_ADDRESS");
  const market = requiredAddress("VENUS_VTOKEN_MARKET");
  const expectedExecutorHash = requiredHash("VENUS_EXECUTOR_EXPECTED_RUNTIME_HASH");
  const expectedFlashFacetHash = requiredHash("VENUS_FLASHLOAN_FACET_EXPECTED_RUNTIME_HASH");
  const expectedLiquidatorHash = requiredHash("VENUS_LIQUIDATOR_EXPECTED_RUNTIME_HASH");
  const expectedMarketFacetHash = requiredHash("VENUS_MARKET_FACET_EXPECTED_RUNTIME_HASH");

  const chainHex = await rpc("eth_chainId", []);
  if (BigInt(chainHex) !== 56n) throw new Error("RPC is not BNB Chain 56");
  const latest = BigInt(await rpc("eth_blockNumber", []));
  const confirmations = BigInt(process.env.BNB_CONFIRMATION_OFFSET || DEFAULT_CONFIRMATIONS);
  if (confirmations < 1n || latest <= confirmations) throw new Error("Invalid confirmation offset or insufficient block height");
  const blockNumber = latest - confirmations;
  const blockTag = "0x" + blockNumber.toString(16);
  const block = await rpc("eth_getBlockByNumber", [blockTag, false]);
  if (!block || BigInt(block.number) !== blockNumber || !hashPattern.test(block.hash || "")) {
    throw new Error("Could not pin a valid BNB block number and hash");
  }
  const blockHash = block.hash.toLowerCase();

  const addresses = await getCoreMarketAddressesFromComptroller({ rpc, comptroller: UNITROLLER, blockTag });
  if (!addresses.some(value => value.toLowerCase() === market)) throw new Error("VENUS_VTOKEN_MARKET is not in the live Core market list at the pinned block");
  const marketReport = await inspectVenusCoreMarkets({ rpc, marketAddresses: addresses, blockTag, borrower });
  const executorAuth = await verifyCoreFlashLoanExecutor({ rpc, executor, blockTag, unitroller: UNITROLLER });
  const callerAuth = await verifyExecutorCaller({ rpc, executor, caller, blockTag });
  const liquidatorReport = await verifyVenusLiquidator({ rpc, blockTag, borrower, liquidatorAccount: executor });

  const executorRuntime = await runtimeAt(executor, blockTag);
  const flashFacetAddress = marketReport.routes.executeFlashLoan.facet;
  const marketFacetAddress = marketReport.routes.liquidateCalculateSeizeTokensBorrower.facet;
  if (!flashFacetAddress || !marketFacetAddress) throw new Error("Required Venus facet route missing");
  const [flashFacetRuntime, marketFacetRuntime, liquidatorRuntime] = await Promise.all([
    runtimeAt(flashFacetAddress, blockTag),
    runtimeAt(marketFacetAddress, blockTag),
    runtimeAt(liquidatorReport.implementation, blockTag)
  ]);

  const marketConfig = marketReport.flashLoanMarkets[market];
  const marketRisk = marketReport.marketConfigs[market];
  const marketConfigReadable = Boolean(
    typeof marketConfig?.enabled === "boolean" &&
    typeof marketConfig?.feeMantissa === "string" &&
    typeof marketConfig?.protocolShareMantissa === "string" &&
    typeof marketConfig?.cashRaw === "string" &&
    typeof marketRisk?.isListed === "boolean" &&
    typeof marketRisk?.isBorrowAllowed === "boolean"
  );

  const observations = [
    sameBlockObservation("bnb_header", blockNumber, blockHash),
    sameBlockObservation("executor_runtime", blockNumber, blockHash, { address: executor, runtimeHash: executorRuntime.keccak256 }),
    sameBlockObservation("flashloan_facet", blockNumber, blockHash, { address: flashFacetAddress, runtimeHash: flashFacetRuntime.keccak256 }),
    sameBlockObservation("market_facet", blockNumber, blockHash, { address: marketFacetAddress, runtimeHash: marketFacetRuntime.keccak256 }),
    sameBlockObservation("liquidator_implementation", blockNumber, blockHash, { address: liquidatorReport.implementation, runtimeHash: liquidatorRuntime.keccak256 }),
    sameBlockObservation("executor_authorization", blockNumber, blockHash, { authorized: executorAuth.authorized }),
    sameBlockObservation("caller_authorization", blockNumber, blockHash, { authorized: callerAuth.authorized }),
    sameBlockObservation("borrower_restriction", blockNumber, blockHash, { allowed: liquidatorReport.borrowerRestriction?.allowedByThisCheck === true }),
    sameBlockObservation("market_configuration", blockNumber, blockHash, { market, enabled: marketConfig?.enabled === true })
  ];

  const simulationPath = process.env.VENUS_EXECUTOR_SIMULATION_EVIDENCE_FILE;
  let simulation = {};
  let simulationMetadataValid = false;
  if (simulationPath) {
    simulation = JSON.parse(await readFile(simulationPath, "utf8"));
    if (!simulation || typeof simulation !== "object" || Array.isArray(simulation)) {
      throw new Error("Simulation evidence file must contain a JSON object");
    }
    const tx = simulation.transaction || {};
    simulationMetadataValid =
      simulation.status === "success" &&
      String(simulation.blockNumber) === blockNumber.toString() &&
      String(simulation.blockHash || "").toLowerCase() === blockHash &&
      addressPattern.test(tx.from || "") &&
      addressPattern.test(tx.to || "") &&
      /^0x[0-9a-fA-F]+$/.test(tx.data || "") &&
      tx.from.toLowerCase() === caller &&
      tx.to.toLowerCase() === executor;
  }
  observations.push(sameBlockObservation(
    "exact_fork_simulation",
    simulationMetadataValid ? blockNumber : 0n,
    simulationMetadataValid ? blockHash : "0x" + "0".repeat(64),
    { valid: simulationMetadataValid }
  ));

  const evidence = {
    chainId: 56,
    observations,
    executor: {
      address: executor,
      runtimeCodePresent: executorRuntime.codeBytes > 0,
      runtimeHash: executorRuntime.keccak256,
      expectedArtifactRuntimeHash: expectedExecutorHash
    },
    venus: {
      flashLoanFacetRuntimeMatch: flashFacetRuntime.keccak256 === expectedFlashFacetHash,
      liquidatorRuntimeMatch: liquidatorRuntime.keccak256 === expectedLiquidatorHash,
      marketFacetRuntimeMatch: marketFacetRuntime.keccak256 === expectedMarketFacetHash,
      executorAuthorized: executorAuth.authorized === true,
      borrowerAllowed: liquidatorReport.borrowerRestriction?.allowedByThisCheck === true,
      actualCallerAuthorized: callerAuth.authorized === true,
      marketConfigReadable,
      marketFlashLoanEnabled: marketConfig?.enabled === true,
      globalFlashLoanPaused: marketReport.flashLoan.paused
    },
    repayment: simulation.repayment,
    gas: simulation.gas,
    profit: simulation.profit
  };
  const decision = evaluateVenusExecutorEvidence(evidence);
  const report = {
    status: decision.status,
    decision,
    pinnedBlock: { chainId: 56, number: blockNumber.toString(), hash: blockHash, latestObserved: latest.toString(), confirmationOffset: confirmations.toString() },
    evidence,
    readOnlyChecks: {
      executorAuthorization: executorAuth,
      callerAuthorization: callerAuth,
      borrowerRestriction: liquidatorReport.borrowerRestriction,
      selectedMarket: { address: market, config: marketConfig, risk: marketRisk },
      facetRuntime: {
        flashLoan: { address: flashFacetAddress, ...flashFacetRuntime, matchesExpected: evidence.venus.flashLoanFacetRuntimeMatch },
        market: { address: marketFacetAddress, ...marketFacetRuntime, matchesExpected: evidence.venus.marketFacetRuntimeMatch },
        liquidator: { address: liquidatorReport.implementation, ...liquidatorRuntime, matchesExpected: evidence.venus.liquidatorRuntimeMatch }
      }
    },
    simulationMetadataValid,
    limitations: [
      "This collector performs JSON-RPC reads only. It never signs, broadcasts, deploys, or changes on-chain state.",
      "The simulation evidence file must identify a successful exact-call fork simulation at the identical pinned block, with caller, Executor target and calldata. Its trace and provenance still require independent review.",
      "A PASS is only the evidence evaluator's structural/arithmetic result; independent review and separate approval remain mandatory."
    ]
  };
  console.log(JSON.stringify(report, null, 2));
  if (decision.status !== "PASS") process.exitCode = 2;
}

main().catch(error => {
  console.error(JSON.stringify({ status: "BLOCKED", error: String(error), note: "No transaction was signed or submitted." }, null, 2));
  process.exitCode = 2;
});
