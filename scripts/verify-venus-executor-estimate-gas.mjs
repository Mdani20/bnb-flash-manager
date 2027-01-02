import { spawn, spawnSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { inspectPinnedHarnessCompatibility } from "./venus-fork-candidate-support.mjs";

const RPC = "http://127.0.0.1:8545";
const UNITROLLER = "0xfd36e2c2a6789db23113685031d7f16329158384";
const OPERATOR = "0x000000000000000000000000000000000000b0b0";
const OWNER = "0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266";
const GAS_PRICE_WEI = 50_000_000n; // Controlled comparison scenario only; not a claimed market quote.
const WAD = 10n ** 18n;
const candidate = process.env.VENUS_GAS_CANDIDATE ?? "busd";
if (!["busd", "xvs", "live-candidate"].includes(candidate)) {
  throw new Error("VENUS_GAS_CANDIDATE must be busd, xvs, or live-candidate");
}
let useXvs = candidate === "xvs";
const useLiveManifest = candidate === "live-candidate";
let directXvsRoute = false;
let forkBlockNumber = useXvs ? 141743424n : 141740926n;
let liveCandidate = null;
let repayAmountOverride = 0n;
let expectedMinOutput = 0n;
let expectedSeizedUnderlying = 0n;
const ARTIFACT_PATH = `artifacts/venus-executor-estimate-gas-${candidate}.json`;

function fail(message) { throw new Error(message); }

async function rpc(method, params = []) {
  const response = await fetch(RPC, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!response.ok) fail(`${method} HTTP ${response.status}`);
  const payload = await response.json();
  if (payload.error) fail(`${method}: ${payload.error.message}`);
  return payload.result;
}

function castCall(address, signature) {
  const result = spawnSync("cast", ["call", address, signature, "--rpc-url", RPC], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) fail(`cast call failed for ${signature}: ${result.stderr}`);
  return result.stdout.trim();
}

function castBigInt(address, signature) {
  const value = castCall(address, signature).split(/\s+/)[0];
  return BigInt(value);
}

function runForgeScript() {
  const result = spawnSync("forge", [
    "script", "script/PrepareVenusForkGasEstimate.s.sol:PrepareVenusForkGasEstimateScript",
    "--rpc-url", RPC, "--broadcast", "--unlocked", "--sender", OWNER,
  ], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    timeout: 180_000,
    env: {
      ...process.env,
      VENUS_GAS_XVS: useXvs ? "true" : "false",
      VENUS_GAS_DIRECT_XVS: directXvsRoute ? "true" : "false",
      VENUS_GAS_REPAY_AMOUNT: repayAmountOverride.toString(),
      VENUS_GAS_EXPECTED_MIN_OUTPUT: expectedMinOutput.toString(),
      VENUS_GAS_SEIZED_UNDERLYING: expectedSeizedUnderlying.toString(),
    },
  });
  if (result.status !== 0) {
    process.stderr.write(result.stdout);
    process.stderr.write(result.stderr);
    fail("Local Anvil setup deployment failed");
  }
  return result.stdout + "\n" + result.stderr;
}

async function main() {
  if (useLiveManifest) {
    const manifestPath = process.env.VENUS_GAS_MANIFEST_PATH ?? "artifacts/live-venus-fork-candidates.json";
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    if (manifest.chainId !== 56 || manifest.actionReady !== false ||
        !["live_fork_inputs_prepared_not_actionable", "partial_live_fork_inputs_prepared_not_actionable"].includes(manifest.status)) {
      fail("Live fork manifest is unsupported or does not remain explicitly non-actionable");
    }
    const candidateCompatibility = (manifest.candidates ?? []).map((item) => ({
      candidate: item,
      compatibility: inspectPinnedHarnessCompatibility(item),
    }));
    const supported = candidateCompatibility.find((item) => item.compatibility.supported)?.candidate;
    const unsupportedCandidates = candidateCompatibility
      .filter((item) => !item.compatibility.supported)
      .map((item) => ({
        borrower: item.candidate.borrower ?? null,
        debtMarket: item.candidate.debtMarket ?? null,
        debtUnderlying: item.candidate.debtUnderlying ?? null,
        collateralMarket: item.candidate.collateralMarket ?? null,
        collateralUnderlying: item.candidate.collateralUnderlying ?? null,
        swapPath: item.candidate.swapPath ?? null,
        reasons: item.compatibility.reasons,
      }));
    if (!supported) {
      await mkdir("artifacts", { recursive: true });
      const report = {
        status: "no_supported_live_candidate",
        sourceScanBlock: manifest.evaluatedAtBlock ?? null,
        sourceCandidateCount: manifest.candidateCount ?? 0,
        supportedScope: "Pinned borrower and vUSDT debt; exact BUSD or XVS collateral tuples with their explicitly supported routes only",
        unsupportedCandidates,
        actionReady: false,
        localOnly: true,
      };
      await writeFile(ARTIFACT_PATH, JSON.stringify(report, null, 2) + "\n");
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
      return;
    }
    liveCandidate = supported;
    useXvs = supported.collateralMarket.toLowerCase() === "0x151b1e2635a717bcdc836ecd6fbb62b674fe3e1d";
    directXvsRoute = useXvs && supported.swapPath.length === 2;
    expectedSeizedUnderlying = BigInt(supported.seizedUnderlyingRaw);
    forkBlockNumber = BigInt(supported.evaluatedAtBlock);
    repayAmountOverride = BigInt(supported.repayAmountRaw);
    expectedMinOutput = BigInt(supported.amountOutMinRaw);
    if (repayAmountOverride <= 0n || expectedMinOutput <= 0n || expectedSeizedUnderlying <= 0n) {
      fail("Live manifest repay amount or minimum output is invalid");
    }
  }
  if (!process.env.BSC_ARCHIVE_RPC_URL) fail("BSC_ARCHIVE_RPC_URL is required");
  process.stdout.write("Starting disposable Anvil fork at the pinned BNB block...\\n");
  const anvil = spawn("anvil", [
    "--fork-url", process.env.BSC_ARCHIVE_RPC_URL,
    "--fork-block-number", forkBlockNumber.toString(),
    "--chain-id", "56",
    "--host", "127.0.0.1",
    "--port", "8545",
    "--gas-price", GAS_PRICE_WEI.toString(),
    "--base-fee", "0",
    "--silent",
  ], { stdio: "ignore" });

  try {
    let ready = false;
    for (let i = 0; i < 90; i++) {
      if (anvil.exitCode !== null) fail("Anvil exited before becoming ready");
      try {
        const chainId = BigInt(await rpc("eth_chainId"));
        const blockNumber = BigInt(await rpc("eth_blockNumber"));
        if (chainId !== 56n || blockNumber !== forkBlockNumber) {
          fail(`Unexpected local fork identity: chainId=${chainId}, block=${blockNumber}`);
        }
        ready = true;
        break;
      } catch (error) {
        if (String(error).includes("Unexpected local fork identity")) throw error;
        await delay(1000);
      }
    }
    if (!ready) fail("Anvil did not become ready at the requested pinned block");

    const forkBlock = await rpc("eth_getBlockByNumber", [`0x${forkBlockNumber.toString(16)}`, true]);
    if (!forkBlock?.hash) fail("Pinned fork block hash unavailable");
    const blockTransactions = Array.isArray(forkBlock.transactions) ? forkBlock.transactions : [];
    const blockGasPrices = blockTransactions
      .map((tx) => tx.gasPrice)
      .filter((value) => typeof value === "string" && value.startsWith("0x"))
      .map((value) => BigInt(value))
      .sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
    if (blockGasPrices.length === 0 || blockGasPrices.length / Math.max(1, blockTransactions.length) < 0.95) {
      fail("Pinned block does not expose a sufficiently complete legacy gasPrice sample");
    }
    const percentile = (values, p) => values[Math.max(0, Math.ceil(values.length * p) - 1)];
    const blockMedianGasPrice = percentile(blockGasPrices, 0.50);
    const blockP90GasPrice = percentile(blockGasPrices, 0.90);

    // Fail closed if Venus' protocol-wide flash-loan pause is set in the fork snapshot.
    const pauseWord = await rpc("eth_getStorageAt", [UNITROLLER, "0x39", "latest"]);
    if ((BigInt(pauseWord) & 0xffn) !== 0n) fail("Venus flash loans are paused at the pinned fork block");

    process.stdout.write("Deploying local-only Executor gas-estimate harness...\\n");
    const forgeOutput = runForgeScript();
    process.stdout.write("Local harness deployment script completed.\\n");
    const broadcastFile = "broadcast/PrepareVenusForkGasEstimate.s.sol/56/run-latest.json";
    const broadcast = JSON.parse(await readFile(broadcastFile, "utf8"));
    const transactions = broadcast.transactions ?? [];
    const setupTx = transactions.find((tx) =>
      tx.transactionType === "CREATE" &&
      tx.contractName === "VenusForkGasEstimateSetup"
    );
    const setupAddress = setupTx?.contractAddress;
    if (!setupAddress || !(await rpc("eth_getCode", [setupAddress, "latest"])).startsWith("0x") ||
        (await rpc("eth_getCode", [setupAddress, "latest"])) === "0x") {
      fail("Could not verify the local gas-estimate setup contract deployment");
    }

    const executor = castCall(setupAddress, "executorAddress()(address)");
    const calldata = castCall(setupAddress, "transactionCalldata()(bytes)");
    const authSlot = castCall(setupAddress, "authorizationSlot()(bytes32)");
    const preparedAtBlock = castBigInt(setupAddress, "preparedAtBlock()(uint256)");
    const bnbToUsdtQuote = castBigInt(setupAddress, "bnbToUsdtQuote()(uint256)");
    const repayAmount = castBigInt(setupAddress, "repayAmount()(uint256)");
    const quotedCollateralOutput = castBigInt(setupAddress, "quotedCollateralOutput()(uint256)");
    const grossProfitable = castCall(setupAddress, "grossProfitable()(bool)") === "true";
    const grossProfitRaw = castBigInt(setupAddress, "grossProfitRaw()(uint256)");
    if (!/^0x[0-9a-fA-F]{40}$/.test(executor)) fail("Invalid Executor address from local setup");
    if (!/^0x[0-9a-fA-F]+$/.test(calldata) || calldata.length < 10) fail("Invalid exact Executor calldata");
    if (!/^0x[0-9a-fA-F]{64}$/.test(authSlot)) fail("Invalid Venus authorization storage slot");
    if (bnbToUsdtQuote <= 0n) fail("Pinned BNB/USDT conversion quote is unavailable");
    if (!grossProfitable) {
      const report = {
        status: "candidate_not_gross_profitable",
        candidate,
        network: "BNB Chain fork, chainId 56",
        forkBaseBlock: forkBlockNumber.toString(),
        forkBaseBlockHash: forkBlock.hash,
        setupPreparedAtBlock: preparedAtBlock.toString(),
        borrower: liveCandidate?.borrower ?? "0xf37a8fad82771ee2c27b698163646cb99e228ca9",
        sourceCandidateKind: liveCandidate ? "live_scan_manifest_candidate" : "fixed_historical_harness_scenario",
        sourceCandidateBlock: liveCandidate?.evaluatedAtBlock?.toString() ?? forkBlockNumber.toString(),
        sourceRepayAmountRaw: liveCandidate?.repayAmountRaw ?? repayAmount.toString(),
        sourceAmountOutMinRaw: liveCandidate?.amountOutMinRaw ?? amountOutMin.toString(),
        sourceDebtMarket: "0xfD5840Cd36d94D7229439859C0112a4185BC0255",
        sourceCollateralMarket: useXvs
          ? "0x151B1e2635A717bcDc836ECd6FbB62B674FE3E1D"
          : "0x95c78222B3D6e262426483D42CfA53685A67Ab9D",
        sourceSwapPath: useXvs
          ? (directXvsRoute
            ? ["0xcF6BB5389c92Bdda8a3747Ddb454cB7a64626C63", "0x55d398326f99059fF775485246999027B3197955"]
            : ["0xcF6BB5389c92Bdda8a3747Ddb454cB7a64626C63", "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c", "0x55d398326f99059fF775485246999027B3197955"])
          : ["0xe9e7CEA3DedcA5984780Bafc599bD69ADd087D56", "0x55d398326f99059fF775485246999027B3197955"],
        debtAsset: "USDT",
        collateralAsset: useXvs ? "XVS" : "BUSD",
        repayAmountUsdtRaw: repayAmount.toString(),
        quotedCollateralOutputUsdtRaw: quotedCollateralOutput.toString(),
        grossDeficitUsdtRaw: grossProfitRaw.toString(),
        gasEstimate: null,
        gasCost: null,
        netProfit: null,
        actionReady: false,
        actionReadyReason: "DEX liquidation output is below the flash-loan repayment before gas and fees; no valid successful Executor transaction exists to estimate.",
        localOnly: true
      };
      await mkdir("artifacts", { recursive: true });
      await writeFile(ARTIFACT_PATH, JSON.stringify(report, null, 2) + "\n");
      process.stdout.write(JSON.stringify(report, null, 2) + "\n");
      return;
    }

    // The only storage override is on the disposable localhost Anvil fork.
    await rpc("anvil_setStorageAt", [UNITROLLER, authSlot, `0x${"0".repeat(63)}1`]);
    const storedAuthorization = await rpc("eth_getStorageAt", [UNITROLLER, authSlot, "latest"]);
    if (BigInt(storedAuthorization) !== 1n) fail("Local-only Venus flash-loan authorization override did not stick");

    await rpc("anvil_setBalance", [OPERATOR, "0x3635c9adc5dea00000"]); // 1,000 BNB on local Anvil only.
    await rpc("anvil_impersonateAccount", [OPERATOR]);

    const transaction = {
      from: OPERATOR,
      to: executor,
      data: calldata,
      value: "0x0",
      gasPrice: `0x${GAS_PRICE_WEI.toString(16)}`,
    };
    process.stdout.write("Calling eth_estimateGas with exact from/to/calldata on localhost...\\n");
    const estimate = BigInt(await rpc("eth_estimateGas", [transaction, "latest"]));
    if (estimate <= 21_000n) fail("eth_estimateGas returned an implausibly low limit");

    process.stdout.write(`eth_estimateGas returned ${estimate.toString()} units; validating with a local-only transaction receipt...\\n`);
    const txHash = await rpc("eth_sendTransaction", [{
      ...transaction,
      gas: `0x${(estimate + estimate / 5n).toString(16)}`,
    }]);

    let receipt = null;
    for (let i = 0; i < 60; i++) {
      receipt = await rpc("eth_getTransactionReceipt", [txHash]);
      if (receipt) break;
      await delay(500);
    }
    if (!receipt) fail("Local Anvil execution receipt was not produced");
    if (BigInt(receipt.status) !== 1n) fail("Exact Executor transaction reverted on local Anvil");

    const actualGasUsed = BigInt(receipt.gasUsed);
    const effectiveGasPrice = BigInt(receipt.effectiveGasPrice ?? transaction.gasPrice);
    if (estimate < actualGasUsed) fail("eth_estimateGas was lower than the actual local receipt gasUsed");

    const profitRaw = castBigInt(setupAddress, "profitDelta()(uint256)");
    const localReceiptGasCostWei = actualGasUsed * effectiveGasPrice;
    const localReceiptGasCostUsdtRaw = (localReceiptGasCostWei * bnbToUsdtQuote + WAD - 1n) / WAD;
    const medianGasCostWei = estimate * blockMedianGasPrice;
    const medianGasCostUsdtRaw = (medianGasCostWei * bnbToUsdtQuote + WAD - 1n) / WAD;
    const medianReserveUsdtRaw = (medianGasCostUsdtRaw * 12_000n + 9_999n) / 10_000n;
    const medianNetSignedRaw = profitRaw - medianReserveUsdtRaw;
    const conservativeGasCostWei = estimate * blockP90GasPrice;
    const gasCostUsdtRaw = (conservativeGasCostWei * bnbToUsdtQuote + WAD - 1n) / WAD;
    const reserveUsdtRaw = (gasCostUsdtRaw * 12_000n + 9_999n) / 10_000n;
    const netAfterReserveRaw = profitRaw > reserveUsdtRaw ? profitRaw - reserveUsdtRaw : 0n;
    const netAfterReserveSignedRaw = profitRaw - reserveUsdtRaw;
    const breakEvenGasPriceWei = profitRaw * WAD / (estimate * bnbToUsdtQuote);
    const receiptBlock = await rpc("eth_getBlockByNumber", [receipt.blockNumber, false]);

    const report = {
      status: "local_fork_measurement_complete",
      network: "BNB Chain fork, chainId 56",
      candidate,
      borrower: liveCandidate?.borrower ?? "0xf37a8fad82771ee2c27b698163646cb99e228ca9",
      sourceCandidateKind: liveCandidate ? "live_scan_manifest_candidate" : "fixed_historical_harness_scenario",
      sourceCandidateBlock: liveCandidate?.evaluatedAtBlock?.toString() ?? forkBlockNumber.toString(),
      sourceRepayAmountRaw: liveCandidate?.repayAmountRaw ?? repayAmount.toString(),
      sourceAmountOutMinRaw: liveCandidate?.amountOutMinRaw ?? amountOutMin.toString(),
      sourceDebtMarket: "0xfD5840Cd36d94D7229439859C0112a4185BC0255",
      sourceCollateralMarket: useXvs
        ? "0x151B1e2635A717bcDc836ECd6FbB62B674FE3E1D"
        : "0x95c78222B3D6e262426483D42CfA53685A67Ab9D",
      sourceSwapPath: useXvs
        ? (directXvsRoute
          ? ["0xcF6BB5389c92Bdda8a3747Ddb454cB7a64626C63", "0x55d398326f99059fF775485246999027B3197955"]
          : ["0xcF6BB5389c92Bdda8a3747Ddb454cB7a64626C63", "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c", "0x55d398326f99059fF775485246999027B3197955"])
        : ["0xe9e7CEA3DedcA5984780Bafc599bD69ADd087D56", "0x55d398326f99059fF775485246999027B3197955"],
      forkBaseBlock: forkBlockNumber.toString(),
      forkBaseBlockHash: forkBlock.hash,
      setupPreparedAtBlock: preparedAtBlock.toString(),
      executionReceiptBlock: BigInt(receipt.blockNumber).toString(),
      executionReceiptBlockHash: receiptBlock.hash,
      from: OPERATOR,
      to: executor,
      calldataHash: null,
      calldataBytes: (calldata.length - 2) / 2,
      ethEstimateGas: estimate.toString(),
      receiptGasUsed: actualGasUsed.toString(),
      localScenarioEffectiveGasPriceWei: effectiveGasPrice.toString(),
      localScenarioGasPriceWei: GAS_PRICE_WEI.toString(),
      blockGasPriceSource: "gasPrice fields from transactions included in the exact pinned BNB block",
      blockTransactionCount: blockTransactions.length,
      blockGasPriceTransactionCount: blockGasPrices.length,
      blockMedianGasPriceWei: blockMedianGasPrice.toString(),
      medianGasCostUsdtRaw: medianGasCostUsdtRaw.toString(),
      medianGasReserve20PercentUsdtRaw: medianReserveUsdtRaw.toString(),
      medianNetAfterReserveSignedUsdtRaw: medianNetSignedRaw.toString(),
      blockP90GasPriceWei: blockP90GasPrice.toString(),
      bnbToUsdtRawPerBnb: bnbToUsdtQuote.toString(),
      bnbToUsdtQuoteBlock: preparedAtBlock.toString(),
      breakEvenGasPriceWei: breakEvenGasPriceWei.toString(),
      bnbToUsdtQuoteSource: "Pancake V2 getAmountsOut on the pinned local fork snapshot",
      realizedProfitUsdtRaw: profitRaw.toString(),
      gasCostUsdtRaw: gasCostUsdtRaw.toString(),
      gasCostBasis: "eth_estimateGas multiplied by pinned-block p90 transaction gasPrice",
      localReceiptGasCostUsdtRaw: localReceiptGasCostUsdtRaw.toString(),
      gasReserve20PercentUsdtRaw: reserveUsdtRaw.toString(),
      netAfterReserveUsdtRaw: netAfterReserveRaw.toString(),
      netAfterReserveSignedUsdtRaw: netAfterReserveSignedRaw.toString(),
      actionReady: false,
      actionReadyReason: "Historical pinned-block candidate only. Local impersonation does not establish mainnet authorization or current-block eligibility; live execution remains blocked.",
      transactionHash: txHash,
      localOnly: true,
    };
    const calldataHashResult = spawnSync("cast", ["keccak", calldata], { encoding: "utf8" });
    if (calldataHashResult.status !== 0) fail("Could not compute Keccak hash for exact calldata");
    report.calldataHash = calldataHashResult.stdout.trim();
    await mkdir("artifacts", { recursive: true });
    await writeFile(ARTIFACT_PATH, JSON.stringify(report, null, 2) + "\n");
    process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  } finally {
    try { await rpc("anvil_stopImpersonatingAccount", [OPERATOR]); } catch {}
    anvil.kill("SIGTERM");
  }
}

main().catch((error) => {
  process.stderr.write(String(error?.stack ?? error) + "\n");
  process.exitCode = 1;
});
