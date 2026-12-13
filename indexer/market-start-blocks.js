// Read-only discovery of the first block containing runtime code at a market address.
// This establishes a defensible historical log-scan boundary without guessing block numbers.
const ADDRESS = /^0x[0-9a-fA-F]{40}$/;
const EMPTY_CODE = /^0x0*$/i;

export async function findContractDeploymentBlock({ rpc, address, latestBlock }) {
  if (typeof rpc !== "function") throw new Error("RPC function is required");
  if (typeof address !== "string" || !ADDRESS.test(address)) throw new Error("Invalid contract address");
  if (!Number.isSafeInteger(latestBlock) || latestBlock < 0) throw new Error("Invalid latest block");

  const normalizedAddress = address.toLowerCase();
  const getCode = async block => {
    const result = await rpc("eth_getCode", [
      normalizedAddress,
      "0x" + block.toString(16)
    ]);
    if (typeof result !== "string" || !/^0x[0-9a-f]*$/i.test(result)) {
      throw new Error("Malformed eth_getCode result at block " + block);
    }
    return !EMPTY_CODE.test(result);
  };

  if (!(await getCode(latestBlock))) {
    throw new Error("No runtime code at market address at pinned latest block: " + normalizedAddress);
  }

  let low = 0;
  let high = latestBlock;
  while (low < high) {
    const mid = low + Math.floor((high - low) / 2);
    if (await getCode(mid)) high = mid;
    else low = mid + 1;
  }

  const codeAtDeployment = await getCode(low);
  if (!codeAtDeployment) throw new Error("Deployment boundary verification failed at block " + low);
  const codeAtPreviousBlock = low === 0 ? false : await getCode(low - 1);
  if (codeAtPreviousBlock) {
    throw new Error("Deployment boundary is not the first code-bearing block for " + normalizedAddress);
  }

  return {
    address: normalizedAddress,
    deploymentBlock: low,
    verificationBlock: latestBlock,
    codeAtDeployment: true,
    previousBlockHasCode: codeAtPreviousBlock,
    method: "binary-search eth_getCode at explicit block tags"
  };
}

export async function discoverMarketDeploymentBlocks({ rpc, markets, latestBlock, concurrency = 2 }) {
  if (!Array.isArray(markets) || markets.length === 0) throw new Error("A non-empty market list is required");
  if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 5) {
    throw new Error("Concurrency must be between 1 and 5");
  }
  const unique = [...new Map(markets.map(m => {
    if (!m || typeof m.address !== "string" || !ADDRESS.test(m.address)) {
      throw new Error("Market list contains an invalid address");
    }
    return [m.address.toLowerCase(), { ...m, address: m.address.toLowerCase() }];
  })).values()];
  const results = new Array(unique.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(concurrency, unique.length) }, async () => {
    while (next < unique.length) {
      const index = next++;
      const market = unique[index];
      const boundary = await findContractDeploymentBlock({
        rpc, address: market.address, latestBlock
      });
      results[index] = { ...market, ...boundary };
    }
  });
  await Promise.all(workers);
  return results;
}
